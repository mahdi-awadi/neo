import { test, expect } from "bun:test";
import { neoNotePath } from "../src/engine/context-policy";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, readFileSync, statSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  decideContext,
  contextBand,
  sessionContext,
  encodeCwd,
  windowTokensFor,
  contextWindows,
  recordSessionContextLaunch,
  recordSessionWindow,
  runHandoff,
  handoffPrompt,
  FACTS_LINE,
  HANDOFF_SECTIONS,
  checkpointSteer,
  continuationBrief,
  missingSections,
  finalizeHandoffNote,
  noteStamp,
  handoffPreamble,
  trackHandoff,
  awaitHandoff,
  contextPolicyWarnings,
  idleStateNote,
  writeIdleStateNote,
  effectiveCacheTtlMs,
  transcriptLineCount,
  firstAssistantCacheReadAfter,
  contextLabel,
} from "../src/engine/context-policy";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import type { Order, SessionInfo } from "../src/types";
import type { ContextSignals } from "../src/engine/context-policy";
import { runOrder, runConfig, startOrder } from "../src/engine/session-runner";
import type { RunHandlers } from "../src/engine/session-runner";

const CFG = {
  sweetSpotPct: 0.4,
  checkpointPct: 0.6,
  emergencyPct: 0.9,
  handoffNoteMaxChars: 20_000,
  handoffOrientationMaxSteps: 70,
  maxTurns: 200,
  maxAgeMs: 604_800_000,
  handoffTimeoutMs: 180_000,
  staleResumePct: 0.35,
  cacheTtlFallbackMs: 3_600_000,
  cacheTtlMinObservations: 5,
};
const POLICY = CFG;

/** Writes a transcript in a test-owned projects directory. */
function writeFakeTranscript(): { folder: string; id: string; projectsDir: string; transcript: string } {
  const folder = "/p/cache-ttl-fixture";
  const id = "sess-idle";
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-idle-"));
  const dir = join(projectsDir, encodeCwd(folder));
  const transcript = join(dir, `${id}.jsonl`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }),
  );
  return { folder, id, projectsDir, transcript };
}

function sessionOn(folder: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "x",
    name: "acme",
    sdkSessionId: "sdk1",
    order: { id: "o", source: "neo", folder, task: "build the thing", chatId: 1, createdAt: 0 },
    status: "idle",
    startedAt: 0,
    lastActivityAt: 0,
    activity: { label: "Edit: server.ts", since: 0 },
    ...over,
  };
}

test("idleStateNote captures the folder, opening brief, last activity, and an idle-closed marker", () => {
  const note = idleStateNote(sessionOn("/home/acme"), Date.parse("2026-07-21T09:00:00Z"));
  expect(note).toContain("/home/acme");
  expect(note).toContain("build the thing");
  expect(note).toContain("Edit: server.ts");
  expect(note.toLowerCase()).toContain("idle-closed");
});

test("writeIdleStateNote writes Neo's note outside the project (ADR-0029)", () => {
  const writes: Array<{ path: string; content: string }> = [];
  writeIdleStateNote(sessionOn("/home/acme"), { now: () => 0, write: (path, content) => void writes.push({ path, content }) });
  expect(writes).toHaveLength(1);
  expect(writes[0].path).toBe(neoNotePath("/home/acme"));
  expect(writes[0].content.toLowerCase()).toContain("idle-closed");
});

test("writeIdleStateNote swallows write errors so idle-close never breaks", () => {
  expect(() =>
    writeIdleStateNote(sessionOn("/home/acme"), {
      write: () => {
        throw new Error("EACCES");
      },
    }),
  ).not.toThrow();
});

const sig = (occupancy: number, over: Partial<ContextSignals> = {}): ContextSignals => ({ occupancy, turns: 1, ageMs: 0, idleMs: 0, ...over });
const FAR = 1e12; // a cache TTL nothing is idle past

test("contextBand splits occupancy at the three knobs", () => {
  expect([0.1, 0.4, 0.6, 0.9].map((o) => contextBand(o, CFG))).toEqual(["healthy", "above", "heavy", "emergency"]);
});

test("resume and settled boundaries hand off above the sweet spot and keep inside it", () => {
  for (const boundary of ["resume", "settled"] as const) {
    expect(decideContext(sig(0.39), CFG, FAR, { boundary })).toEqual({ verdict: "keep", band: "healthy" });
    expect(decideContext(sig(0.41), CFG, FAR, { boundary })).toEqual({ verdict: "handoff", reason: "above-sweet-spot", band: "above" });
  }
});

test("the boundary defaults to a resume (the gate callers that predate boundaries)", () => {
  expect(decideContext(sig(0.92), CFG, FAR).verdict).toBe("clear");
});

test("a checkpoint hands off only in the heavy band, or when the plan projects past emergency", () => {
  expect(decideContext(sig(0.5), CFG, FAR, { boundary: "checkpoint" }).verdict).toBe("keep");
  expect(decideContext(sig(0.61), CFG, FAR, { boundary: "checkpoint" })).toEqual({ verdict: "handoff", reason: "heavy", band: "heavy" });
  expect(decideContext(sig(0.45), CFG, FAR, { boundary: "checkpoint", projected: 1.05 }).reason).toBe("projected-overflow");
  // inside the sweet spot a task is never interrupted, whatever the projection says
  expect(decideContext(sig(0.3), CFG, FAR, { boundary: "checkpoint", projected: 1.5 }).verdict).toBe("keep");
  // turns/age are boundary rules, never a reason to stop mid-task
  expect(decideContext(sig(0.1, { turns: 900 }), CFG, FAR, { boundary: "checkpoint" }).verdict).toBe("keep");
});

test("emergency: clear only at a resume on a known window; every other case hands off", () => {
  expect(decideContext(sig(0.92), CFG, FAR, { boundary: "resume" })).toEqual({ verdict: "clear", reason: "emergency", band: "emergency" });
  expect(decideContext(sig(0.92, { windowKnown: false }), CFG, FAR, { boundary: "resume" }).verdict).toBe("handoff");
  expect(decideContext(sig(0.92), CFG, FAR, { boundary: "settled" })).toEqual({ verdict: "handoff", reason: "emergency", band: "emergency" });
  expect(decideContext(sig(0.92), CFG, FAR, { boundary: "checkpoint" }).reason).toBe("emergency");
});

test("a guessed window drives no band rule, only turns, age and staleness", () => {
  expect(decideContext(sig(0.7, { windowKnown: false }), CFG, FAR, { boundary: "settled" }).verdict).toBe("keep");
  expect(decideContext(sig(0.1, { windowKnown: false, turns: 200 }), CFG, FAR, { boundary: "settled" }).reason).toBe("max-turns");
  expect(decideContext(sig(0.1, { ageMs: 604_800_000 }), CFG, FAR, { boundary: "resume" }).reason).toBe("max-age");
});

test("effectiveCacheTtlMs: with too few observations, returns the fallback", () => {
  expect(effectiveCacheTtlMs([], POLICY)).toBe(POLICY.cacheTtlFallbackMs);
  expect(effectiveCacheTtlMs([{ gapMs: 60_000, hit: true }], POLICY)).toBe(POLICY.cacheTtlFallbackMs);
});

test("effectiveCacheTtlMs: learns the boundary between observed hits and misses", () => {
  const obs = [
    { gapMs: 10 * 60_000, hit: true }, { gapMs: 30 * 60_000, hit: true },
    { gapMs: 50 * 60_000, hit: true }, { gapMs: 70 * 60_000, hit: false },
    { gapMs: 90 * 60_000, hit: false },
  ];
  // deterministic midpoint between the longest observed hit and the shortest observed miss
  expect(effectiveCacheTtlMs(obs, POLICY)).toBe((50 * 60_000 + 70 * 60_000) / 2);
});

test("decideContext: a resume idle past the cache TTL on a fat transcript hands off; either alone keeps", () => {
  const ttl = 3_600_000;
  expect(decideContext(sig(0.36, { idleMs: 2 * ttl }), POLICY, ttl, { boundary: "resume" }).reason).toBe("stale-resume");
  expect(decideContext(sig(0.2, { idleMs: 2 * ttl }), POLICY, ttl, { boundary: "resume" }).verdict).toBe("keep");
  expect(decideContext(sig(0.36, { idleMs: 60_000 }), POLICY, ttl, { boundary: "resume" }).verdict).toBe("keep");
  // a settled session's cache is warm by definition — staleness is a resume-only rule
  expect(decideContext(sig(0.36, { idleMs: 2 * ttl }), POLICY, ttl, { boundary: "settled" }).verdict).toBe("keep");
});

test("sessionContext reports idleMs from the transcript mtime; 0 on any error (fail-open)", async () => {
  const { folder, id, projectsDir, transcript } = writeFakeTranscript();
  try {
    const idleMs = 123_456;
    const now = () => statSync(transcript).mtimeMs + idleMs;
    expect((await sessionContext(folder, id, { projectsDir, now })).idleMs).toBe(idleMs);
    expect((await sessionContext("/nope", "missing", { projectsDir, now })).idleMs).toBe(0);
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
});

test("firstAssistantCacheReadAfter returns the FIRST matching turn after afterLine, not a later one", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd("/p/cache-fixture"));
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: 999 } } }), // pre-resume, line 0
    JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: 0 } } }), // first post-resume, line 1
    JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: 500 } } }), // later turn, line 2
  ].join("\n");
  writeFileSync(join(dir, "sess-cache.jsonl"), lines);
  expect(firstAssistantCacheReadAfter("/p/cache-fixture", "sess-cache", 1, { projectsDir })).toBe(0);
  expect(firstAssistantCacheReadAfter("/p/cache-fixture", "sess-cache", 0, { projectsDir })).toBe(999);
});

test("firstAssistantCacheReadAfter / transcriptLineCount fail OPEN (undefined) on a missing transcript", () => {
  expect(firstAssistantCacheReadAfter("/nowhere", "nope", 0, { projectsDir: "/nonexistent" })).toBeUndefined();
  expect(transcriptLineCount("/nowhere", "nope", { projectsDir: "/nonexistent" })).toBeUndefined();
});

test("transcriptLineCount counts the transcript's lines", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd("/p/cache-lines"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sess-lines.jsonl"), "a\nb\nc");
  expect(transcriptLineCount("/p/cache-lines", "sess-lines", { projectsDir })).toBe(3);
});

test("transcriptLineCount / firstAssistantCacheReadAfter agree on a real, every-line-newline-terminated transcript (2026-07-23 review: a naive split() would count a phantom trailing line)", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd("/p/cache-realistic"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "sess-realistic.jsonl");
  const line = (n: number) => JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: n } } }) + "\n";
  // Real ~/.claude/projects/.../*.jsonl transcripts end every line, including the last, in "\n".
  writeFileSync(path, line(999)); // pre-resume — captured as the boundary
  const preLines = transcriptLineCount("/p/cache-realistic", "sess-realistic", { projectsDir });
  expect(preLines).toBe(1); // NOT 2 — no phantom trailing element from the file's own final "\n"
  appendFileSync(path, line(0) + line(500)); // two post-resume turns, each newline-terminated
  // afterLine = preLines must land on the FIRST appended turn (0), not the second (500).
  expect(firstAssistantCacheReadAfter("/p/cache-realistic", "sess-realistic", preLines!, { projectsDir })).toBe(0);
});

test("encodeCwd matches Claude Code's project-dir encoding", () => {
  expect(encodeCwd("/home/neo")).toBe("-home-neo");
  expect(encodeCwd("/home/neo/agent")).toBe("-home-neo-agent");
  expect(encodeCwd("/home/my.app")).toBe("-home-my-app"); // dots encode too
});

test("a null record cannot erase first activity or a later escaped usage observation", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-candidate-"));
  const folder = "/data/ctx-candidate";
  const project = join(projectsDir, encodeCwd(folder));
  const now = Date.parse("2026-12-20T08:00:00Z");
  try {
    mkdirSync(project);
    const first = JSON.stringify({ type: "user", timestamp: new Date(now - 8_000).toISOString() });
    const assistant = JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 27 } } });
    const escaped = assistant.replace('"usage"', '"\\u0075sage"');
    writeFileSync(join(project, "sample.jsonl"), ["null", first, "null", escaped].join("\n"));
    expect(sessionContext(folder, "sample", { projectsDir, now: () => now })).toMatchObject({
      turns: 1, contextTokens: 27, ageMs: 8_000,
    });
  } finally { rmSync(projectsDir, { recursive: true, force: true }); }
});

test("sessionContext reads occupancy/turns/age from the transcript JSONL", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd("/p/gold"));
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "assistant", timestamp: "2026-07-08T00:00:00.000Z", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 9_000, output_tokens: 500 } } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-07-08T01:00:00.000Z", message: { usage: { input_tokens: 2_000, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 8_000, output_tokens: 700 } } }),
  ].join("\n");
  writeFileSync(join(dir, "sess-1.jsonl"), lines);
  const now = Date.parse("2026-07-08T02:00:00.000Z");
  const sig = sessionContext("/p/gold", "sess-1", { projectsDir, now: () => now });
  expect(sig.turns).toBe(2);
  // No `message.model` in this fixture → the default fact (windowTokensFor(undefined)).
  expect(sig.occupancy).toBeCloseTo((2_000 + 120_000 + 8_000) / windowTokensFor(undefined), 5); // LAST turn's input-side tokens
  expect(sig.ageMs).toBe(2 * 3_600_000); // now - first line
});

test("window tokens derive from the session's model via the facts map, with config override winning", () => {
  expect(windowTokensFor(undefined)).toBe(200_000); // unknown model → conservative default fact
  expect(windowTokensFor("weird-model", { "weird-model": 500_000 })).toBe(500_000); // override map (config) wins
});

test("sessionContext divides occupancy by the model's window when the transcript reports one, not the default", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd("/p/model-window"));
  mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-07-08T00:00:00.000Z",
    message: { model: "weird-model", usage: { input_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });
  writeFileSync(join(dir, "sess-model.jsonl"), line);
  const sig = sessionContext("/p/model-window", "sess-model", { projectsDir, windowTokensByModel: { "weird-model": 500_000 } });
  expect(sig.occupancy).toBeCloseTo(100_000 / 500_000, 5);
  expect(sig).toMatchObject({ model: "weird-model", windowTokens: 500_000 }); // what it divided by (spec §8.5)
});

// The console polls this for every live session, and the transcripts grow to tens of MB. A call
// must parse only what was appended since the last call, never the whole file again.
function growing(name: string) {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-ctx-"));
  const dir = join(projectsDir, encodeCwd(`/p/${name}`));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "s.jsonl");
  const turn = (input: number) => JSON.stringify({ type: "assistant", timestamp: "2026-07-08T00:00:00.000Z", message: { usage: { input_tokens: input } } });
  const read = () => sessionContext(`/p/${name}`, "s", { projectsDir });
  return { file, turn, read, projectsDir };
}

test("sessionContext detects a changed boundary even when a rewritten transcript is longer", () => {
  const g = growing("grow");
  writeFileSync(g.file, g.turn(10) + "\n" + g.turn(20) + "\n");
  expect(g.read().turns).toBe(2);
  // This is a replacement, not an append. Keep no turns from the old prefix.
  const size = Bun.file(g.file).size;
  writeFileSync(g.file, " ".repeat(size - 1) + "\n");
  appendFileSync(g.file, g.turn(30) + "\n");
  const sig = g.read();
  expect(sig.turns).toBe(1);
  expect(sig.occupancy).toBeCloseTo(30 / windowTokensFor(undefined), 8);
});

test("the context and line readers ignore redirected project directories and session paths", () => {
  const g = growing("ordinary");
  try {
    const opts = { projectsDir: g.projectsDir };
    const turn = JSON.parse(g.turn(100));
    turn.message.usage.cache_read_input_tokens = 20;
    writeFileSync(g.file, JSON.stringify(turn) + "\n");
    const source = encodeCwd("/p/ordinary");
    symlinkSync(join(g.projectsDir, source), join(g.projectsDir, encodeCwd("/p/link")));
    symlinkSync(g.file, join(g.projectsDir, source, "file-link.jsonl"));
    for (const [folder, sid] of [["/p/link", "s"], ["/p/ordinary", "file-link"], ["/p/ordinary", "../" + source + "/s"]]) {
      expect(sessionContext(folder, sid, opts).turns).toBe(0);
      expect(transcriptLineCount(folder, sid, opts)).toBeUndefined();
      expect(firstAssistantCacheReadAfter(folder, sid, 0, opts)).toBeUndefined();
    }
  } finally { rmSync(g.projectsDir, { recursive: true, force: true }); }
});

test("a replacement of the same size, a rotated file and a link never retain stale context", () => {
  const g = growing("replaced");
  try {
    writeFileSync(g.file, g.turn(10) + "\n");
    expect(g.read().contextTokens).toBe(10);
    writeFileSync(g.file, g.turn(55) + "\n");
    expect(g.read().contextTokens).toBe(55);
    const next = g.file + ".next";
    writeFileSync(next, g.turn(40) + "\n" + g.turn(82) + "\n");
    renameSync(next, g.file);
    expect(g.read()).toMatchObject({ turns: 2, contextTokens: 82 });
    renameSync(g.file, next);
    symlinkSync(next, g.file);
    expect(g.read().turns).toBe(0);
    expect(g.read().contextTokens).toBeUndefined();
  } finally { rmSync(g.projectsDir, { recursive: true, force: true }); }
});

test("a partial multibyte record is counted once when completed across several chunks", () => {
  const g = growing("chunked");
  try {
    const text = JSON.stringify({ ...JSON.parse(g.turn(48)), text: "أ".repeat(280_000) });
    const buf = Buffer.from(text);
    const cut = buf.lastIndexOf(Buffer.from("أ")) + 1;
    writeFileSync(g.file, g.turn(45) + "\n");
    appendFileSync(g.file, buf.subarray(0, cut));
    expect(g.read()).toMatchObject({ turns: 1, contextTokens: 45 });
    appendFileSync(g.file, buf.subarray(cut));
    expect(g.read()).toMatchObject({ turns: 2, contextTokens: 48 });
    appendFileSync(g.file, "\n" + g.turn(51) + "\n");
    expect(g.read()).toMatchObject({ turns: 3, contextTokens: 51 });
  } finally { rmSync(g.projectsDir, { recursive: true, force: true }); }
});

test("sessionContext re-reads from the start when the transcript shrank (rewritten)", () => {
  const g = growing("shrink");
  writeFileSync(g.file, g.turn(10) + "\n" + g.turn(20) + "\n" + g.turn(30) + "\n");
  expect(g.read().turns).toBe(3);
  writeFileSync(g.file, g.turn(5) + "\n");
  expect(g.read().turns).toBe(1);
});

test("sessionContext counts a last line with no newline once, also after it is completed", () => {
  const g = growing("partial");
  writeFileSync(g.file, g.turn(10) + "\n" + g.turn(20));
  expect(g.read().turns).toBe(2);
  appendFileSync(g.file, "\n" + g.turn(30) + "\n");
  expect(g.read().turns).toBe(3);
});

test("sessionContext fails OPEN on a missing transcript", () => {
  expect(sessionContext("/nowhere", "nope", { projectsDir: "/nonexistent" })).toEqual({ occupancy: 0, turns: 0, ageMs: 0, idleMs: 0 });
});

test("runHandoff runs the handoff turn against the persisted session, then clears it", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h1", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-session");
  const order = { id: "h1", source: "neo" as const, folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 };
  ledger.recordOrder(order);
  ledger.recordSession("h1", "fat-session");
  let sawResume: string | undefined;
  let sawTask: string | undefined;
  const fakeRun = async (o: Order, _h: RunHandlers, d?: { resume?: string }) => {
    sawResume = d?.resume;
    sawTask = o.task;
    return { ok: true, sessionId: "fat-session", summary: "written", costUsd: 0 };
  };
  await runHandoff(s, { ...CFG }, { registry, ledger, run: fakeRun as never, now: () => 9 });
  expect(sawResume).toBe("fat-session");
  expect(sawTask).toContain(neoNotePath("/p/gold"));
  expect(registry.get(s.id)?.sdkSessionId).toBe(""); // cleared
  expect(ledger.lastSessionFor("/p/gold", 1)).toBeUndefined(); // cleared
  expect(ledger.listContextEvents()[0]?.verdict).toBe("handoff");
});

test("a handoff closes its live input only after the SDK settles, without a timeout interrupt", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "neo-handoff-stream-"));
  const s = registry.add({ id: "stream", source: "neo", folder, task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "handoff-stream");
  const seen: string[] = [];
  const query = ({ prompt }: { prompt: AsyncIterable<unknown> }) => (async function* () {
    for await (const _ of prompt) {
      seen.push("input");
      yield { type: "system", subtype: "session_state_changed", state: "running" };
      yield { type: "result", subtype: "success", result: "background work in progress", total_cost_usd: 0 };
      seen.push("background complete");
      yield { type: "result", subtype: "success", result: "written", total_cost_usd: 0 };
      seen.push("idle");
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    seen.push("end");
  })();
  try {
    await runHandoff(s, { ...CFG, handoffTimeoutMs: 2000 }, {
      registry, ledger,
      start: (order, handlers, deps) => {
        const run = startOrder(order, handlers, { ...deps, query: query as never });
        return { ...run, close: () => { seen.push("close"); run.close(); },
          interrupt: async () => { seen.push("interrupt"); await run.interrupt(); } };
      },
    });
    expect(seen).toEqual(["input", "background complete", "idle", "close", "end"]);
    expect(ledger.listContextEvents()[0]?.verdict).toBe("handoff");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("a handoff handles synchronous settlement once and waits for cleanup before retiring the session", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "neo-handoff-sync-"));
  const s = registry.add({ id: "fast", source: "neo", folder, task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fast-session");
  const seen: string[] = [];
  try {
    await runHandoff(s, { ...CFG, handoffTimeoutMs: 100 }, {
      registry, ledger,
      start: (_order, h) => {
        h.onSettled?.();
        h.onSettled?.();
        return {
          followUp: () => {}, queued: () => 0, active: () => false, closed: () => false,
          close: () => { seen.push("close"); },
          interrupt: async () => { seen.push("interrupt"); },
          done: Promise.resolve().then(() => {
            seen.push(registry.get(s.id)?.sdkSessionId ?? "missing");
            return { ok: true, sessionId: "fast-session", summary: "written", costUsd: 0 };
          }),
        };
      },
    });
    expect(seen).toEqual(["close", "fast-session"]);
    expect(registry.get(s.id)?.sdkSessionId).toBe("");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("a Codex handoff saves the settled reply when the worker cannot write the note", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "neo-handoff-codex-"));
  const s = registry.add({ id: "codex", source: "neo", folder, task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "old-thread");
  const resumed: string[] = [];
  const thread = {
    id: "old-thread",
    async runStreamed() {
      return { events: (async function* () {
        yield { type: "item.completed", item: { id: "note", type: "agent_message", text: NOTE } };
        yield { type: "turn.completed" };
      })() };
    },
  };
  try {
    await runHandoff(s, { ...CFG, handoffTimeoutMs: 2000 }, {
      registry, ledger, requireContinuity: true,
      runDeps: { provider: "codex", codexFactory: async () => ({
        startThread: () => { throw new Error("unexpected cold start"); },
        resumeThread: (id: string) => { resumed.push(id); return thread; },
      } as never) },
    });
    expect(resumed).toEqual(["old-thread"]);
    expect(ledger.listContextEvents()[0]?.verdict).toBe("handoff");
    expect(readFileSync(neoNotePath(folder), "utf8")).toContain(NOTE);
    expect(registry.get(s.id)?.sdkSessionId).toBe("");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("runHandoff clears even when the handoff turn times out, AND interrupts the abandoned run", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h2", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-2");
  let interrupted = false;
  const fakeStart = () => ({
    followUp: () => {},
    queued: () => 0,
    interrupt: async () => {
      interrupted = true;
    },
    done: new Promise<never>(() => {}), // never resolves — must be raced against the timeout
  });
  await runHandoff(s, { ...CFG, handoffTimeoutMs: 5 }, { registry, ledger, start: fakeStart as never });
  expect(registry.get(s.id)?.sdkSessionId).toBe("");
  expect(interrupted).toBe(true); // the timed-out worker is interrupted, not abandoned
});

test("runHandoff puts the facts line before the handoff prompt (ADR-0100)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h5", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-5");
  let sawTask: string | undefined;
  const fakeRun = async (o: Order, _h: RunHandlers, _d?: { resume?: string }) => {
    sawTask = o.task;
    return { ok: true, sessionId: "fat-5", summary: "written", costUsd: 0 };
  };
  await runHandoff(s, { ...CFG }, { registry, ledger, run: fakeRun as never });
  expect(sawTask).toBe(`${FACTS_LINE}\n\n${handoffPrompt("/p/gold")}`);
});

test("repeated SDK context windows retain the last change without rewriting every result", () => {
  const ledger = openLedger(":memory:");
  const put = ledger.setMeta;
  let writes = 0;
  ledger.setMeta = (...args) => { writes++; return put(...args); };
  for (let i = 0; i < 50; i++) recordSessionWindow(ledger, "first", "model", 200000);
  recordSessionWindow(ledger, "first", "other", 400000);
  recordSessionWindow(ledger, "second", "model", 200000);
  recordSessionWindow(ledger, "first", "model", 1000000);
  recordSessionWindow(ledger, "first", "model", 1000000);
  expect(writes).toBe(4);
  expect(contextWindows(ledger, {}, "first")).toMatchObject({ model: 1000000, other: 400000 });
  expect(contextWindows(ledger, {}, "second")).toMatchObject({ model: 200000 });
});

// ADR-0013 — the live bug: transcripts report `claude-opus-5-5` (the SDK strips `[1m]`), the code
// table only knew `default: 200_000`, so a 547k-token Opus turn read as 274% and tripped `clear`.
test("contextWindows: operator override beats the SDK-reported window, which beats the default", () => {
  const ledger = openLedger(":memory:");
  ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  ledger.recordModelWindow("claude-sonnet-5-5", 200_000);
  const w = contextWindows(ledger, { "claude-sonnet-5-5": 1_000_000 });
  expect(windowTokensFor("claude-opus-5-5", w)).toBe(1_000_000); // SDK-reported
  expect(windowTokensFor("claude-sonnet-5-5", w)).toBe(1_000_000); // operator override wins
  expect(windowTokensFor("never-seen", w)).toBe(200_000); // default fact
  expect(contextWindows(ledger)).toEqual({ "claude-opus-5-5": 1_000_000, "claude-sonnet-5-5": 200_000 });
});

test("sessionContext measures an Opus 5.5 transcript against the SDK-reported 1M window", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-ctxwin-"));
  try {
    const folder = "/p/waselni";
    mkdirSync(join(dir, encodeCwd(folder)), { recursive: true });
    const turn = { type: "assistant", message: { model: "claude-opus-5-5", usage: { input_tokens: 2, cache_read_input_tokens: 546_145, cache_creation_input_tokens: 1_572 } } };
    writeFileSync(join(dir, encodeCwd(folder), "s-opus.jsonl"), `${JSON.stringify(turn)}\n`);
    const ledger = openLedger(":memory:");
    ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
    const sig = sessionContext(folder, "s-opus", { projectsDir: dir, windowTokensByModel: contextWindows(ledger) });
    expect(sig.occupancy).toBeCloseTo(0.547719, 6); // was 2.738595 against the 200k default
    expect(sig.occupancy).toBeLessThan(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ADR-0013 review: right after a restart no model has reported its window yet, and the resume gate
// runs BEFORE the first turn. A guessed window must never destroy a session — at most a handoff.
test("decideContext: over the emergency line on a GUESSED window hands off, never clears", () => {
  const s = { occupancy: 2.74, turns: 10, ageMs: 0, idleMs: 0 };
  expect(decideContext({ ...s, windowKnown: false }, CFG, 3_600_000).verdict).toBe("handoff");
  expect(decideContext({ ...s, windowKnown: true }, CFG, 3_600_000).verdict).toBe("clear");
  expect(decideContext(s, CFG, 3_600_000).verdict).toBe("clear"); // unset = known (hand-built signals)
});

test("sessionContext says whether the window was reported or guessed", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-ctxknown-"));
  try {
    const folder = "/p/gold";
    mkdirSync(join(dir, encodeCwd(folder)), { recursive: true });
    const turn = { type: "assistant", message: { model: "claude-opus-5-5", usage: { input_tokens: 470_000 } } };
    writeFileSync(join(dir, encodeCwd(folder), "s.jsonl"), `${JSON.stringify(turn)}\n`);
    expect(sessionContext(folder, "s", { projectsDir: dir }).windowKnown).toBe(false);
    expect(sessionContext(folder, "s", { projectsDir: dir, windowTokensByModel: { "claude-opus-5-5": 1_000_000 } }).windowKnown).toBeUndefined(); // known
    expect(sessionContext(folder, "missing", { projectsDir: dir }).windowKnown).toBeUndefined(); // nothing measured
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- ADR-0021: the handoff note, its engine facts, the continuation, one handoff per folder ----

const NOTE = HANDOFF_SECTIONS.map((h) => `## ${h}\nx`).join("\n\n");
const again0 = (dir: string) => readFileSync(neoNotePath(dir), "utf8") + "\nmore";

test("the handoff prompt and the checkpoint steer both ask for every required section", () => {
  for (const h of HANDOFF_SECTIONS) {
    expect(handoffPrompt("/p/gold")).toContain(`## ${h}`);
    expect(checkpointSteer(0.63, "/p/gold")).toContain(`## ${h}`);
  }
  expect(checkpointSteer(0.63, "/p/gold")).toContain("63%");
});

test("missingSections names the required sections a note lacks", () => {
  expect(missingSections("## Goal\nship\n## Done\n- a")).toEqual(["Next steps", "Branch / commit", "Open decisions", "Gotchas"]);
  expect(missingSections(NOTE)).toEqual([]);
});

test("continuationBrief carries the original brief once, however often a task is continued", () => {
  const once = continuationBrief("build the cart");
  expect(once).toContain("build the cart");
  expect(continuationBrief(once)).toBe(once);
  expect(continuationBrief()).not.toContain("Original brief");
});

test("finalizeHandoffNote appends git facts to a fresh note and reports missing sections", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-note-"));
  writeFileSync(neoNotePath(dir), "## Goal\nship it\n");
  const r = finalizeHandoffNote(dir, { branch: "feat/x", head: "abc1234 add cart", uncommitted: [], occupancy: 0.52, at: 0, boundary: "settled", reason: "above-sweet-spot" }, { before: undefined, fallback: () => "unused" });
  expect(r).toMatchObject({ written: true, missing: ["Done", "Next steps", "Branch / commit", "Open decisions", "Gotchas"] });
  const note = readFileSync(neoNotePath(dir), "utf8");
  expect(note.startsWith("## Goal\nship it")).toBe(true);
  expect(note).toContain("## Engine facts");
  expect(note).toContain("feat/x");
  expect(note).toContain("abc1234 add cart");
  expect(note).toContain("52%");
  // run twice (a second handoff on the same note): ONE facts block, the newest
  const stamp = noteStamp(dir);
  writeFileSync(neoNotePath(dir), again0(dir)); // the second handoff's worker rewrites the note
  expect(noteStamp(dir)).not.toBe(stamp);
  finalizeHandoffNote(dir, { branch: "feat/y", occupancy: 0.6, at: 0, boundary: "settled" }, { before: stamp, fallback: () => "unused" });
  const again = readFileSync(neoNotePath(dir), "utf8");
  expect(again.split("## Engine facts").length).toBe(2);
  expect(again).toContain("feat/y");
});

test("finalizeHandoffNote writes the fallback when the turn left no fresh note", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-note-"));
  const r = finalizeHandoffNote(dir, { occupancy: 0.5, at: 0, boundary: "settled" }, { before: undefined, fallback: () => "# fallback" });
  expect(r.written).toBe(false);
  expect(readFileSync(neoNotePath(dir), "utf8")).toStartWith("# fallback");
  writeFileSync(neoNotePath(dir), "old note");
  // the note the turn found and did not touch is stale, however recent its mtime
  expect(finalizeHandoffNote(dir, { occupancy: 0.5, at: 0, boundary: "settled" }, { before: noteStamp(dir), fallback: () => "# fallback" }).written).toBe(false);
});

test("noteStamp is undefined without a note and changes when the note is rewritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-stamp-"));
  expect(noteStamp(dir)).toBeUndefined();
  writeFileSync(neoNotePath(dir), "a");
  const a = noteStamp(dir);
  writeFileSync(neoNotePath(dir), "bb");
  expect(noteStamp(dir)).not.toBe(a);
});

test("handoffPreamble inlines a pending handoff's note once, capped, and records the resume", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pre-"));
  const ledger = openLedger(":memory:");
  expect(handoffPreamble(dir, ledger, CFG, 5)).toBeUndefined(); // nothing pending
  writeFileSync(neoNotePath(dir), "N".repeat(30_000));
  const h = ledger.recordContextEvent(dir, "handoff", 0.52, 1, { reason: "above-sweet-spot", boundary: "settled" });
  const pre = handoffPreamble(dir, ledger, CFG, 5)!;
  expect(pre.text).toContain("N".repeat(20_000));
  expect(pre.text).not.toContain("N".repeat(20_001));
  expect(pre.text).toContain("truncated");
  expect(ledger.listContextEvents()[0]).toMatchObject({ id: pre.eventId, verdict: "resumed", detail: { handoffId: h } });
  expect(handoffPreamble(dir, ledger, CFG, 6)).toBeUndefined(); // consumed
});

test("awaitHandoff waits for a tracked handoff of the same folder only, and never throws", async () => {
  let release!: () => void;
  const order: string[] = [];
  trackHandoff("/p/a", new Promise<void>((r) => (release = r)).then(() => void order.push("handoff")), 60_000);
  trackHandoff("/p/b", Promise.reject(new Error("boom")), 60_000);
  await awaitHandoff("/p/b"); // a failed handoff still releases its waiters
  await awaitHandoff("/p/none");
  const waiting = awaitHandoff("/p/a").then(() => void order.push("next"));
  await Promise.resolve();
  expect(order).toEqual([]);
  release();
  await waiting;
  expect(order).toEqual(["handoff", "next"]);
});

test("runHandoff records reason and boundary, appends facts, and tells the operator", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-rh-"));
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h9", source: "neo", folder: dir, task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-9");
  const notes: Array<[string, string | undefined]> = [];
  const fakeRun = async () => {
    writeFileSync(neoNotePath(dir), NOTE);
    return { ok: true, sessionId: "fat-9", summary: "written", costUsd: 0 };
  };
  await runHandoff(s, { ...CFG }, {
    registry,
    ledger,
    run: fakeRun as never,
    decision: { verdict: "handoff", reason: "above-sweet-spot", band: "above" },
    boundary: "settled",
    notify: (text, priority) => void notes.push([text, priority]),
  });
  const ev = ledger.listContextEvents()[0];
  expect(ev).toMatchObject({ verdict: "handoff", reason: "above-sweet-spot", boundary: "settled", sessionId: "fat-9" });
  expect(ev.detail).toMatchObject({ written: true, missing: [] });
  expect(readFileSync(neoNotePath(dir), "utf8")).toContain("## Engine facts");
  expect(notes).toHaveLength(1);
  expect(notes[0][1]).toBeUndefined(); // an ordinary handoff is a muted progress line
  expect(notes[0][0]).toContain("sweet spot");
});

test("runHandoff alerts the operator for an emergency handoff", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h10", source: "neo", folder: mkdtempSync(join(tmpdir(), "neo-rh-")), task: "t", chatId: 1, createdAt: 0 }, 0);
  const notes: Array<string | undefined> = [];
  await runHandoff(s, { ...CFG }, {
    registry,
    ledger,
    run: (async () => ({ ok: true, sessionId: "", summary: "", costUsd: 0 })) as never,
    decision: { verdict: "handoff", reason: "emergency", band: "emergency" },
    boundary: "settled",
    notify: (_t, p) => void notes.push(p),
  });
  expect(notes).toEqual(["alert"]);
});

// ---- code review 2026-10-06 ----

test("a tracked handoff that never settles holds its folder only up to its bound", async () => {
  trackHandoff("/p/wedged", new Promise<void>(() => {}), 20);
  const t0 = Date.now();
  await awaitHandoff("/p/wedged");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
  expect(Date.now() - t0).toBeLessThan(2_000);
});

test("handoffPreamble records the resumed row with the handoff's reason and the resume boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pre-"));
  const ledger = openLedger(":memory:");
  writeFileSync(neoNotePath(dir), "## Goal\nx");
  ledger.recordContextEvent(dir, "handoff", 0.52, 1, { reason: "above-sweet-spot", boundary: "settled" });
  handoffPreamble(dir, ledger, CFG, 5);
  expect(ledger.listContextEvents()[0]).toMatchObject({ verdict: "resumed", reason: "above-sweet-spot", boundary: "resume" });
});

test("contextPolicyWarnings flags lines out of order, and is quiet for the defaults or a disabled checkpoint", () => {
  expect(contextPolicyWarnings(CFG)).toEqual([]);
  expect(contextPolicyWarnings({ ...CFG, checkpointPct: 1 })).toEqual([]); // mid-task handoffs off
  expect(contextPolicyWarnings({ ...CFG, sweetSpotPct: 0.65 })[0]).toContain("sweetSpotPct 0.65 ≥ checkpointPct 0.6");
  expect(contextPolicyWarnings({ ...CFG, checkpointPct: 0.95 })[0]).toContain("checkpointPct 0.95 ≥ emergencyPct 0.9");
});

test("awaitHandoff says when its wait ended on the bound rather than on the handoff", async () => {
  expect(await awaitHandoff("/p/quiet")).toBe("clear");
  trackHandoff("/p/done", Promise.resolve(), 1_000);
  expect(await awaitHandoff("/p/done")).toBe("clear");
  trackHandoff("/p/hung", new Promise<void>(() => {}), 10);
  expect(await awaitHandoff("/p/hung")).toBe("timed-out");
});

test("contextLabel: an occupancy over 1 reads `ctx ?%` (impossible — spec §8.5), never a number", () => {
  expect(contextLabel(2.35)).toBe("ctx ?%");
  expect(contextLabel(0.42)).toBe("ctx 42%");
});

// --- ADR-0054 D3: "done" means live ----------------------------------------------------------------
test("ADR-0054 D3: the engine facts say when finished work on the Neo repo is not running", async () => {
  const { engineFactsBlock, setDeployFacts, deployFactFor } = await import("../src/engine/context-policy");
  const base = { branch: "dev", head: "6b8c06a docs", uncommitted: [], occupancy: 0.4, at: 0, boundary: "resume" as const };
  expect(engineFactsBlock(base)).not.toContain("Not live");
  const gap = { running: "4452b94", branch: "master", integration: "dev", commits: 87, days: 11, high: true, adrs: [] };
  setDeployFacts({ neoFolder: "/home/neo", gap: () => gap });
  expect(deployFactFor("/home/neo")).toBe("87 commits on dev are not running (oldest 11 days); the running build is 4452b94 on master");
  expect(deployFactFor("/home/eticket-v3")).toBeUndefined(); // only the engine's own repo
  expect(engineFactsBlock({ ...base, notRunning: deployFactFor("/home/neo") })).toContain(
    "- Not live: 87 commits on dev are not running (oldest 11 days); the running build is 4452b94 on master",
  );
  setDeployFacts({ neoFolder: "/home/neo", gap: () => undefined });
  expect(deployFactFor("/home/neo")).toBeUndefined();
});

// ADR-0094 final review, items 17 and 9: a guarded handoff does not ask for a memory write; its check result is kept.
test("a handoff turn that runs under an instruction guard does not ask to save memory (item 17)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h17", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-17");
  const tasks: string[] = [];
  const fakeRun = async (o: Order) => {
    tasks.push(o.task);
    return { ok: true, sessionId: "fat-17", summary: "written", costUsd: 0 };
  };
  const guard = { mode: "deny" as const, cfg: (await import("../src/engine/instruction-files")).DEFAULT_INSTRUCTION_FILES_CFG };
  await runHandoff(s, { ...CFG }, { registry, ledger, run: fakeRun as never, runDeps: { instructionFiles: guard } });
  expect(tasks[0]).toBe(handoffPrompt("/p/gold"));
  // An operator session's handoff has no guard: the memory write is allowed and asked for.
  registry.setSdkSessionId(s.id, "fat-17b");
  await runHandoff(s, { ...CFG }, { registry, ledger, run: fakeRun as never, runDeps: { instructionFiles: null } });
  expect(tasks[1]?.startsWith(FACTS_LINE)).toBe(true);
});

test("a handoff turn records the instruction check's event in the ledger (item 9)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h9", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-9");
  const fakeRun = async (_o: Order, h: RunHandlers) => {
    h.onEvent?.("instruction_files_changed", { paths: ["/p/gold/CLAUDE.md"], count: 1 });
    h.onEvent?.("something_else", { x: 1 });
    return { ok: true, sessionId: "fat-9", summary: "written", costUsd: 0 };
  };
  await runHandoff(s, { ...CFG }, { registry, ledger, run: fakeRun as never });
  const events = ledger.listEvents({ kind: "instruction_files_changed", limit: 10 });
  expect(events.length).toBe(1);
  expect(ledger.listEvents({ kind: "something_else", limit: 10 }).length).toBe(0);
});


test("handoff preserves restricted network provenance after minting a Neo source order", async () => {
  for (const provenance of ["source", "session", "lane", "inherited"] as const) {
    const registry = createRegistry();
    const ledger = openLedger(":memory:");
    const folder = mkdtempSync(join(tmpdir(), "neo-network-handoff-"));
    const session = registry.add({ id: `network-${provenance}`, source: provenance === "source" ? "customer" : "neo", folder, task: "t", chatId: 1, createdAt: 0 }, 0,
      provenance === "lane" ? { lane: { kind: "read-only", customer: true, projectFolder: folder } } : undefined);
    if (provenance === "session") session.customerDriven = true;
    let captured: import("../src/engine/session-runner").RunDeps | undefined;
    await runHandoff(session, { ...CFG }, { registry, ledger,
      runDeps: { restrictedWorkerNetwork: provenance === "inherited" },
      run: (async (_o: Order, _h: unknown, d: import("../src/engine/session-runner").RunDeps) => { captured = d; return { ok: true, sessionId: "s", summary: "done", costUsd: 0 }; }) as never,
    });
    expect(captured?.restrictedWorkerNetwork).toBe(true);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("warm handoff preserves only the same session's authorized 1M launch, including after reopening", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "neo-handoff-capability-")), "ledger.db");
  const original = openLedger(dbPath);
  recordSessionContextLaunch(original, { sdkSessionId: "authorized-big", orderSize: "big", contextTokens: 1000000 });
  // A measured large window alone is not launch authorization.
  recordSessionWindow(original, "unknown-big-window", "claude-opus-5-5", 1000000);
  const ledger = openLedger(dbPath);
  const reading = { input: 300000, output: 1, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
  for (const sdkSessionId of ["authorized-big", "unknown-big-window"]) {
    ledger.bookSpend({ at: Date.now(), provider: "claude", sdkSessionId, runKey: sdkSessionId, seq: 1, rule: "turn", source: "dispatch", workClass: "background", streamed: false, apiCalls: 1, subagentCalls: 0, spent: reading, booked: reading, contextTokens: 300000, model: "claude-opus-5-5" });
  }
  expect(ledger.sessionFacts("authorized-big")?.contextTokens).toBe(300000);
  for (const boundary of ["settled", "resume"] as const) {
    for (const sdkId of ["authorized-big", "unknown-big-window"] as const) {
      const registry = createRegistry();
      const folder = mkdtempSync(join(tmpdir(), "neo-handoff-parent-"));
      const s = registry.add({ id: `${sdkId}-${boundary}`, source: "neo", folder, task: "unfinished big work", chatId: 1, createdAt: 0 }, 0);
      registry.setSdkSessionId(s.id, sdkId);
      let env: Record<string, string> = {};
      await runHandoff(s, CFG, { registry, ledger, boundary, runDeps: { contextTokens: 200000 }, run: (async (o, handlers, deps) => runOrder(o, handlers, { ...deps, query: ((args: { options: { env: Record<string, string> } }) => {
        env = args.options.env;
        return (async function* () { yield { type: "result", subtype: "success", result: "note saved", session_id: sdkId, total_cost_usd: 0 }; })();
      }) as never })) as typeof runOrder });
      expect(env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe(sdkId === "authorized-big" ? "0" : "1");
      expect((runConfig({}).env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
    }
  }
});

for (const body of ["", "not json\n", '{"type":"user","message":{"content":"hi"}}\n', '{"type":"assistant","message":{"usage":{}}}\n', '{"type":"assistant","message":{"usage":{"input_tokens":-1}}}\n']) test(`unmeasured transcript does not invent zero context (${body.slice(0, 24)})`, () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-no-context-evidence-"));
  const folder = "/fixture-no-context-evidence";
  const path = join(projectsDir, encodeCwd(folder));
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "sdk.jsonl"), body);
  expect(sessionContext(folder, "sdk", { projectsDir }).contextTokens).toBeUndefined();
});

for (const boundary of ["resume", "settled", "checkpoint"] as const) test(`absolute checkpoint exact measured boundary at ${boundary}`, () => {
  const cfg = { ...CFG, checkpointTokens: 200000 };
  for (const count of [199999, 200000, 250000]) {
    const got = decideContext({ occupancy: count / 1000000, contextTokens: count, windowKnown: true, turns: 1, ageMs: 0, idleMs: 0 }, cfg, Infinity, { boundary });
    expect(got.verdict).toBe(count >= 200000 ? "handoff" : "keep");
    if (count >= 200000) expect(got.reason).toBe("absolute-checkpoint");
  }
});

test("absolute checkpoints use count independently of capacity and preserve earlier ratio decisions", () => {
  const cfg = { ...CFG, sweetSpotPct: .4, checkpointPct: .6, emergencyPct: .9, checkpointTokens: 200000 };
  const sig = { occupancy: .2, contextTokens: 200000, windowKnown: false, turns: 1, ageMs: 0, idleMs: 0 };
  expect(decideContext(sig, cfg, Infinity, { boundary: "checkpoint" }).reason).toBe("absolute-checkpoint");
  expect(decideContext({ ...sig, occupancy: .6, contextTokens: 120000, windowKnown: true }, cfg, Infinity, { boundary: "checkpoint" }).reason).toBe("heavy");
  expect(decideContext({ ...sig, occupancy: .9, windowKnown: true }, cfg, Infinity, { boundary: "resume" }).verdict).toBe("clear");
  expect(decideContext({ ...sig, occupancy: .4, idleMs: 500, windowKnown: true }, cfg, 100, { boundary: "resume" }).reason).toBe("stale-resume");
  expect(decideContext(sig, { ...cfg, checkpointTokens: 0 }, Infinity).verdict).toBe("keep");
  for (const contextTokens of [undefined, NaN, -1, Infinity]) expect(decideContext({ ...sig, contextTokens }, cfg, Infinity).verdict).toBe("keep");
});

test("absolute safety fails closed on missing or failed git reads while historical ratio safety remains unchanged", async () => {
  const { handoffDeferred } = await import("../src/engine/context-policy");
  const ledger = openLedger(":memory:");
  for (const uncommitted of [() => undefined, () => { throw new Error("git unavailable"); }]) {
    expect(handoffDeferred("/fixture-unavailable", { verdict: "handoff", band: "healthy", reason: "absolute-checkpoint" }, { ledger, boundary: "settled", occupancy: .2, uncommitted })).toBe(true);
    expect(handoffDeferred("/fixture-unavailable", { verdict: "handoff", band: "healthy", reason: "above-sweet-spot" }, { ledger, boundary: "settled", occupancy: .7, uncommitted })).toBe(false);
  }
});

test("the absolute-checkpoint hold: an ignored folder in a repo lets through; unreadable and dirty hold (ADR-0128)", async () => {
  const { handoffDeferred, absoluteHeld } = await import("../src/engine/context-policy");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const repo = mkdtempSync(join(tmpdir(), "neo-hold-"));
  spawnSync("git", ["-C", repo, "init", "-q"]);
  writeFileSync(join(repo, ".gitignore"), "/desk/\n");
  const desk = join(repo, "desk");
  mkdirSync(desk);
  const ledger = openLedger(":memory:");
  const decision = { verdict: "handoff", band: "healthy", reason: "absolute-checkpoint" } as const;
  const ctx = { ledger, boundary: "settled", occupancy: .2 } as const;
  expect(handoffDeferred(desk, decision, ctx)).toBe(false);
  expect(handoffDeferred(join(repo, "gone"), decision, ctx)).toBe(true);
  expect(handoffDeferred(mkdtempSync(join(tmpdir(), "neo-nogit-")), decision, ctx)).toBe(true);
  writeFileSync(join(repo, "w.ts"), "x");
  expect(handoffDeferred(repo, decision, ctx)).toBe(true);
  const deps = { allowUncommitted: true } as never;
  expect(absoluteHeld(desk, deps, 0, undefined)).toBe(false);
  expect(absoluteHeld(join(repo, "gone"), deps, 0, undefined)).toBe(true);
  expect(absoluteHeld(repo, deps, 0, undefined)).toBe(false);
});
