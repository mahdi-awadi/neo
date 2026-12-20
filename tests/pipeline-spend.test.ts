// WCCA W4 T20 (project half): a project session's labels, the context meter, the live measure at a settle, the
// cache observation from the stream, the archive hooks, and no per-site meter note (spec §4.5, §6.2, §6.3, §6.4).
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, type NeoConfig } from "../src/config";
import { handleMessage, type PipelineDeps } from "../src/engine/pipeline";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { runHandoff } from "../src/engine/context-policy";
import { TRANSCRIPTS_DEFAULTS } from "../src/engine/efficiency-cfg";
import type { ArchiveDeps } from "../src/engine/transcript-archive";
import type { RunDeps, RunHandlers, RunResult, SessionRun } from "../src/engine/session-runner";
import type { LiveContext } from "../src/engine/context-meter";
import type { Order } from "../src/types";

const scratch = () => mkdtempSync(join(tmpdir(), "neo-pspend-"));
const tick = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
function gitScratch(): string {
  const d = scratch();
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", d, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q");
  writeFileSync(join(d, "a.txt"), "1");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  return d;
}

interface FakeRun { h: RunHandlers; d: RunDeps; closed: boolean; finish: (r: RunResult) => void; liveCalls: number }
function liveFake(live?: () => Promise<LiveContext | undefined>) {
  const runs: FakeRun[] = [];
  const start = (_o: Order, h: RunHandlers, d: RunDeps = {}): SessionRun => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    const run: FakeRun = { h, d, closed: false, finish, liveCalls: 0 };
    runs.push(run);
    return {
      followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false,
      close: () => void (run.closed = true), closed: () => run.closed, done,
      ...(live ? { contextUsage: async () => (run.liveCalls++, live()) } : {}),
    } as unknown as SessionRun;
  };
  return { runs, start };
}

const baseCfg = (over: Partial<NeoConfig> = {}): NeoConfig => {
  const c = loadConfig(scratch());
  return { ...c, providers: { ownWork: "subscription", customerWork: "gemini" }, trustNewProjects: false, ...over };
};

function harness(start: ReturnType<typeof liveFake>["start"], cfg: NeoConfig = baseCfg(), extra: Partial<PipelineDeps> = {}) {
  const replies: string[] = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const meter = createMeter({ windowBudgetUsd: 100, reservePct: 0.2 });
  const notes: unknown[] = [];
  const realNote = meter.note.bind(meter);
  meter.note = (u, n) => (notes.push(u), realNote(u, n));
  const base: PipelineDeps = {
    cfg, ledger, registry, meter, trust: openTrustStore(":memory:"),
    reply: (_c: number, t: string) => void replies.push(t),
    askApproval: async () => "allow" as const,
    start,
    ...extra,
  };
  return { replies, ledger, registry, meter, notes, base };
}
const ok = (sessionId: string, extra: Partial<RunResult> = {}): RunResult => ({ ok: true, sessionId, summary: "done", costUsd: 0.5, ...extra });
const live = (totalTokens: number): LiveContext => ({ totalTokens, maxTokens: 1000, percentage: totalTokens / 10, model: "claude-x", categories: { messages: totalTokens } });

test("A.12 a project session is booked as project / interactive with its folder, project and order", async () => {
  const dir = gitScratch();
  const f = liveFake();
  const h = harness(f.start);
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  const labels = f.runs[0]!.d.spend?.labels;
  expect(labels).toMatchObject({ source: "project", workClass: "interactive", folder: dir });
  expect(labels?.orderId).toBe(h.ledger.listRecent()[0]!.id);
  expect(labels?.project).toBe(h.registry.list()[0]!.name);
  f.runs[0]!.finish(ok("s1"));
  await run!.done;
});

test("A.9 the pipeline no longer notes a run's cost on the meter", async () => {
  const dir = gitScratch();
  const f = liveFake();
  const h = harness(f.start);
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  f.runs[0]!.finish(ok("s1", { costUsd: 3 }));
  await run!.done;
  await tick();
  expect(h.notes).toEqual([]);
});

test("C.3 with context.live the settle decision uses the live reading and one context_usage event records it", async () => {
  const dir = gitScratch();
  const f = liveFake(async () => live(900)); // 0.9 of the window; the transcript says 0.1
  const cfg = baseCfg({ context: { live: true, compactFacts: false } });
  const h = harness(f.start, cfg, { signals: () => ({ occupancy: 0.1, turns: 3, ageMs: 5, idleMs: 5 }) });
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  f.runs[0]!.h.onTurnComplete?.(ok("s1"));
  f.runs[0]!.h.onSettled?.();
  await tick(10);
  expect(f.runs[0]!.closed).toBe(true); // 0.9 is over the sweet spot
  const ev = h.ledger.listEvents({ kind: "context_usage" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ totalTokens: 900, maxTokens: 1000, model: "claude-x", categories: { messages: 900 } });
  f.runs[0]!.finish(ok("s1"));
  await run!.done;
});

test("C.3 a missing live answer falls back to the journal or transcript, and the reason is recorded", async () => {
  const dir = gitScratch();
  const f = liveFake(async () => undefined);
  const cfg = baseCfg({ context: { live: true, compactFacts: false } });
  const h = harness(f.start, cfg, { signals: () => ({ occupancy: 0.1, turns: 3, ageMs: 5, idleMs: 5 }) });
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  f.runs[0]!.h.onTurnComplete?.(ok("s1"));
  f.runs[0]!.h.onSettled?.();
  await tick(10);
  expect(f.runs[0]!.closed).toBe(false); // 0.1: inside the sweet spot
  expect(h.ledger.listEvents({ kind: "context_usage" })).toEqual([]);
  expect(h.ledger.listEvents({ kind: "context_usage_unavailable" })[0]?.data).toMatchObject({ reason: "empty" });
  f.runs[0]!.finish(ok("s1"));
  await run!.done;
});

test("C.3 with context.live off the live call is never made and the settle stays synchronous", async () => {
  const dir = gitScratch();
  const f = liveFake(async () => live(900));
  const h = harness(f.start, baseCfg(), { signals: () => ({ occupancy: 0.8, turns: 3, ageMs: 5, idleMs: 5 }) });
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  f.runs[0]!.h.onTurnComplete?.(ok("s1"));
  f.runs[0]!.h.onSettled?.();
  expect(f.runs[0]!.closed).toBe(true);
  expect(f.runs[0]!.liveCalls).toBe(0);
  f.runs[0]!.finish(ok("s1"));
  await run!.done;
});

test("SDK launch and window facts become visible with their matching events", async () => {
  const file = join(scratch(), "ledger.db");
  const ledger = openLedger(file);
  const reader = openLedger(file, { readonly: true });
  const fake = liveFake();
  const h = harness(fake.start, baseCfg(), { ledger });
  const opened = await handleMessage(`/open ${gitScratch()} start`, 5, h.base);
  const run = fake.runs[0]!;
  const record = ledger.recordEvent;
  const before: boolean[] = [];
  ledger.recordEvent = (kind, input) => {
    if (kind === "worker_context_launch") before.push(!!reader.getMeta("worker-context-launch:s"));
    if (kind === "worker_context_window") before.push(!!reader.getMeta("sdk-context-window:s"));
    record(kind, input);
  };
  run.h.onEvent?.("worker_context_launch", { sdkSessionId: "s", provider: run.d.provider, model: "main" });
  expect(before).toEqual([false]);
  expect(reader.getMeta("worker-context-launch:s")?.value).toMatchObject({ model: "main" });
  expect(reader.listEvents({ kind: "worker_context_launch" })).toHaveLength(1);
  run.h.withWindowBatch!(() => {
    for (const model of ["main", "alias"]) {
      run.h.onContextWindow?.(model, 200000, "s");
      run.h.onEvent?.("worker_context_window", { sdkSessionId: "s", model, tokens: 200000 });
    }
  });
  expect(before).toEqual([false, false, false]);
  expect(reader.getMeta("sdk-context-window:s")?.value).toEqual({ main: 200000, alias: 200000 });
  expect(reader.listEvents({ kind: "worker_context_window" })).toHaveLength(2);
  run.finish(ok("s"));
  await opened!.done;
});

test("C.5 a resumed project session records (gap, hit) from the stream's first call, without scanning the transcript", async () => {
  for (const [cacheRead, hit] of [[500, true], [0, false]] as const) {
    const dir = gitScratch();
    const f = liveFake();
    const h = harness(f.start);
    const opened = await handleMessage(`/open ${dir} start`, 5, h.base);
    // The fake SDK emits the real launch provenance before the finished session is resumed.
    f.runs[0]!.h.onEvent?.("worker_context_launch", { sdkSessionId: "sdk-1", provider: f.runs[0]!.d.provider, model: f.runs[0]!.d.model, effort: f.runs[0]!.d.effort, orderSize: f.runs[0]!.d.orderSize, contextTokens: f.runs[0]!.d.contextTokens });
    f.runs[0]!.finish(ok("sdk-1"));
    await opened!.done;
    await tick();
    h.registry.setFocus(5, h.registry.list()[0]!.id, "once");
    const resumed = await handleMessage("continue", 5, {
      ...h.base,
      signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 77 }),
      captureCache: () => () => { throw new Error("must not scan the transcript"); },
    });
    f.runs[1]!.finish(ok("sdk-1", { firstCall: { input: 10, cacheRead, cacheWrite: 0 } }));
    await resumed!.done;
    await tick();
    expect(h.ledger.listCacheObservations(10)).toHaveLength(1);
    expect(h.ledger.listCacheObservations(10)[0]).toMatchObject({ gapMs: 77, hit });
  }
});

function archiveDeps(enabled: boolean, rows: unknown[]): ArchiveDeps {
  const tcfg = { archive: { enabled, dir: scratch(), keepDays: 0 }, localGc: enabled, factsDirtySample: TRANSCRIPTS_DEFAULTS.factsDirtySample, factsMaxChars: 0 };
  return {
    ledger: { insertArchive: (a: unknown) => (rows.push(a), rows.length), updateArchive: () => {}, archivesBefore: () => [], recordEvent: () => {} } as never,
    cfg: () => tcfg, now: () => 1000,
    facts: () => ({ dirty: 0, dirtySample: [], openDecisions: 0 }),
    compress: async () => ({ bytes: 1, sha256: "x" }),
  };
}

test("C.7 with the archive on a project session gets the PreCompact hook, the GC flag and a row for its project", async () => {
  const dir = gitScratch();
  const rows: Array<Record<string, unknown>> = [];
  const f = liveFake();
  const h = harness(f.start, baseCfg(), { archive: archiveDeps(true, rows) });
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  const r = f.runs[0]!;
  expect(r.d.transcriptGc).toBe(true);
  expect(r.h.onPreCompact).toBeDefined();
  expect(r.h.onCompacted).toBeDefined();
  expect(r.h.onSessionStartCompact).toBeUndefined(); // context.compactFacts is off
  const transcript = join(scratch(), "t.jsonl");
  writeFileSync(transcript, "{}\n");
  await r.h.onPreCompact!({ sessionId: "sdk-9", transcriptPath: transcript, trigger: "auto" });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ sdkSessionId: "sdk-9", folder: dir, source: "project", trigger: "auto", orderId: h.ledger.listRecent()[0]!.id });
  r.finish(ok("sdk-9"));
  await run!.done;
});

test("C.7 compactFacts adds the SessionStart text; the archive off adds nothing", async () => {
  const dir = gitScratch();
  const f = liveFake();
  const cfg = baseCfg({ context: { live: false, compactFacts: true } });
  const h = harness(f.start, cfg, { archive: archiveDeps(true, []) });
  const run = await handleMessage(`/open ${dir} work`, 9, h.base);
  expect(f.runs[0]!.h.onSessionStartCompact?.("sdk-9")).toContain("open decisions: 0");
  f.runs[0]!.finish(ok("sdk-9"));
  await run!.done;

  const f2 = liveFake();
  const h2 = harness(f2.start, baseCfg(), { archive: archiveDeps(false, []) });
  const run2 = await handleMessage(`/open ${gitScratch()} work`, 9, h2.base);
  expect(f2.runs[0]!.h.onPreCompact).toBeUndefined();
  expect(f2.runs[0]!.d.transcriptGc).toBeUndefined();
  f2.runs[0]!.finish(ok("s"));
  await run2!.done;

  const f3 = liveFake();
  const h3 = harness(f3.start);
  const run3 = await handleMessage(`/open ${gitScratch()} work`, 9, h3.base);
  expect(f3.runs[0]!.h.onPreCompact).toBeUndefined();
  f3.runs[0]!.finish(ok("s"));
  await run3!.done;
});

test("A.12 a context handoff run is booked as handoff with the session's class", async () => {
  const dir = gitScratch();
  const seen: RunDeps[] = [];
  const start = ((_o: Order, _h: RunHandlers, d: RunDeps = {}) => {
    seen.push(d);
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done: Promise.resolve(ok("s")) } as unknown as SessionRun;
  }) as never;
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const cfg = baseCfg();
  const info = registry.add({ id: "ord-1", source: "neo", folder: dir, task: "t", chatId: 1, createdAt: 0 }, 0);
  await runHandoff({ ...info, sdkSessionId: "sdk-1" }, cfg.contextPolicy, { registry, ledger, start, workClass: "interactive" });
  expect(seen[0]!.spend?.labels).toMatchObject({ source: "handoff", workClass: "interactive", folder: dir, orderId: "ord-1" });
});

test("W4 review 10: compactFacts works with the archive off (its own switch)", async () => {
  const f = liveFake();
  const cfg = baseCfg({ context: { live: false, compactFacts: true } });
  const h = harness(f.start, cfg, { archive: archiveDeps(false, []) });
  const run = await handleMessage(`/open ${gitScratch()} work`, 9, h.base);
  expect(f.runs[0]!.h.onPreCompact).toBeUndefined();
  expect(f.runs[0]!.h.onSessionStartCompact?.("sdk-9")).toContain("open decisions: 0");
  f.runs[0]!.finish(ok("sdk-9"));
  await run!.done;
});

test("C.6 a compact boundary with no archive configured still records context_compacted", async () => {
  const f = liveFake();
  const h = harness(f.start);
  const run = await handleMessage(`/open ${gitScratch()} work`, 9, h.base);
  const r = f.runs[0]!;
  expect(r.h.onPreCompact).toBeUndefined();
  r.h.onCompacted!({ sessionId: "sdk-noarchive", trigger: "auto", preTokens: 900, postTokens: 100 });
  const ev = h.ledger.listEvents({ kind: "context_compacted" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ trigger: "auto", pre: 900, post: 100, archived: false });
  r.finish(ok("sdk-9"));
  await run!.done;
});
