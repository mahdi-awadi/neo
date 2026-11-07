/**
 * W3 T6 probe (ADR-0097, spec §5.4): can a session started in a project folder be forked (`resume` +
 * `forkSession: true`) from a LINKED WORKTREE of the same repo? The result decides only whether the rollout may set
 * `pr.reactions.forkOwner: true`; no code depends on it.
 *
 * Calls the real CLI twice (a few cents), in a scratch repo under a fresh temp dir; removes everything it made.
 * Skipped unless NEO_SDK_LIVE=1. Run: `NEO_SDK_LIVE=1 PROBE_MODEL=haiku bun tests/sdk-live/fork-worktree.probe.ts`
 * (not a `*.test.ts` file, so `bun test` never runs it).
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../../src/config";
import { WORKER_SETTINGS } from "../../src/engine/session-runner";
import { pinnedModel } from "../../src/engine/worker-profile";

interface Msg { type: string; session_id?: string; subtype?: string; is_error?: boolean; result?: string; errors?: string[] }

async function turn(cwd: string, prompt: string, model: string | undefined, extra: Record<string, unknown> = {}): Promise<{ sessionId?: string; text: string; error?: string }> {
  let sessionId: string | undefined;
  let text = "";
  let error: string | undefined;
  try {
    const q = query({
      prompt,
      options: { cwd, settingSources: [], permissionMode: "default", ...(model ? { model } : {}), maxTurns: 4,
        settings: WORKER_SETTINGS, canUseTool: async (_t: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }), ...extra } as never,
    });
    for await (const m of q as AsyncIterable<Msg>) {
      if (m.session_id) sessionId = m.session_id;
      if (m.type === "result") {
        text = m.result ?? "";
        if (m.is_error || (m.subtype && m.subtype !== "success")) error = (m.errors ?? [m.subtype ?? "error"]).join("; ");
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return { ...(sessionId ? { sessionId } : {}), text, ...(error ? { error } : {}) };
}

async function main(): Promise<void> {
  if (process.env.NEO_SDK_LIVE !== "1") { console.log("skipped: set NEO_SDK_LIVE=1 to run this live probe"); return; }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fork-worktree-probe-")));
  if (!root.startsWith(realpathSync(tmpdir()))) throw new Error("refusing: scratch folder is not under the temp dir");
  const main = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(main);
  const g = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=p@p", "-c", "user.name=p", ...a]);
  g(main, "init", "-q", "-b", "main");
  const code = `K-${randomBytes(3).toString("hex")}`;
  writeFileSync(join(main, "secret.txt"), `The code is ${code}\n`);
  g(main, "add", "."); g(main, "commit", "-q", "-m", "init");
  g(main, "worktree", "add", "-q", "-b", "side", wt);
  const model = pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku");
  try {
    const first = await turn(main, "Read secret.txt with the Read tool and reply with only the code after 'The code is'.", model);
    const base = { sdk: "0.3.316", code, firstSession: first.sessionId, firstText: first.text.slice(0, 80), firstError: first.error };
    if (!first.sessionId) { console.log(JSON.stringify({ ...base, result: "no session id" }, null, 2)); return; }
    const ask = "What code did you read earlier? Reply with only the code, no tools.";
    const control = await turn(main, ask, model, { resume: first.sessionId, forkSession: true });
    const fromWt = await turn(wt, ask, model, { resume: first.sessionId, forkSession: true });
    const verdict = (r: { text: string; error?: string }) => (r.error ? `error: ${r.error.slice(0, 160)}` : r.text.includes(code) ? "works" : `no recall: ${r.text.slice(0, 80)}`);
    console.log(JSON.stringify({ ...base, control_main_folder: verdict(control), fork_from_worktree: verdict(fromWt) }, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
await main();
