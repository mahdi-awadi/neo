/** W4 T1 (K.4): with CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1 and /compact, does PreCompact run before the file changes? */
import { expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { liveSession, PROBE_TIMEOUT_MS, report, SKIP_LIVE, withTempDir } from "./probe-kit";

const lines = (p: string): number => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : -1);
const size = (p: string): number => (existsSync(p) ? statSync(p).size : -1);

test.skipIf(SKIP_LIVE)("K.4 transcript trimming and the PreCompact order", async () => {
  await withTempDir(async (dir) => {
    const marker = "MARKER-OLD-CONTENT-ZEBRA-7731";
    const hook: { path?: string; copyPath?: string; sizeAtHook?: number; linesAtHook?: number; sizeOfCopy?: number; trigger?: string; at?: number } = {};
    const preCompact = async (input: { transcript_path: string; trigger: string }) => {
      hook.path = input.transcript_path; hook.trigger = input.trigger; hook.at = Date.now();
      hook.sizeAtHook = size(input.transcript_path); hook.linesAtHook = lines(input.transcript_path);
      hook.copyPath = join(dir, "pre-compact-copy.jsonl");
      try { copyFileSync(input.transcript_path, hook.copyPath); hook.sizeOfCopy = size(hook.copyPath); } catch { hook.sizeOfCopy = -1; }
      return {};
    };
    const s = liveSession(dir, {
      env: { ...process.env, CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: "1" },
      hooks: { PreCompact: [{ hooks: [preCompact] }] },
    });
    try {
      s.send(`Remember this token: ${marker}. Reply with the word: noted`);
      await s.waitFor((c) => c.results.length >= 1, 90_000, "turn 1");
      s.send("Write a two-sentence summary of why the sky is blue. Then reply: done");
      await s.waitFor((c) => c.results.length >= 2, 90_000, "turn 2");
      const transcript = (s.collected.system.find((m) => m.subtype === "init")?.transcript_path as string | undefined) ?? undefined;
      // The transcript path is only known to the hook; look for it from the session id otherwise.
      const before = { path: transcript };
      s.send("/compact");
      await s.waitFor((c) => c.all.some((x) => x.msg.subtype === "compact_boundary") || c.results.length >= 3, 120_000, "compact");
      await new Promise((r) => setTimeout(r, 3000));
      const tp = hook.path;
      const after = tp ? { size: size(tp), lines: lines(tp), hasMarker: existsSync(tp) && readFileSync(tp, "utf8").includes(marker) } : undefined;
      const copyHasMarker = hook.copyPath && existsSync(hook.copyPath) ? readFileSync(hook.copyPath, "utf8").includes(marker) : undefined;
      report("K.4", {
        hookRan: !!hook.path, trigger: hook.trigger, transcriptPath: hook.path ? "(recorded)" : undefined, initTranscriptPath: before.path ? "(present)" : "(absent)",
        sizeAtHook: hook.sizeAtHook, linesAtHook: hook.linesAtHook, sizeOfCopy: hook.sizeOfCopy, copyHasMarker,
        afterCompact: after, copyEqualsHookTimeSize: hook.sizeOfCopy === hook.sizeAtHook,
        fileChangedAfterHook: after ? after.size !== hook.sizeAtHook || after.lines !== hook.linesAtHook : undefined,
        oldContentGoneAfter: after ? !after.hasMarker : undefined,
        systemSubtypes: [...new Set(s.collected.system.map((m) => m.subtype))],
      });
      expect(hook.path).toBeDefined();
    } finally { s.close(); }
  });
}, PROBE_TIMEOUT_MS);
