// W4 T17: dispatch and ingress book to the spend journal (labels), the meter has no `note`, the hold names
// its window, and the context gate reads journal facts first (ADR-0090).
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { runCompanyBrief } from "../src/engine/ingress";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createLedgerMeter, type LedgerMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { registerDefaultProject } from "../src/engine/default-project";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import type { ContextPolicyCfg } from "../src/engine/context-policy";
import { recordSessionContextLaunch, handoffContextDeps } from "../src/engine/context-policy";

const POLICY: ContextPolicyCfg = {
  sweetSpotPct: 0.65, checkpointPct: 0.8, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70,
  emergencyPct: 0.85, maxTurns: 200, maxAgeMs: 7 * 24 * 3600 * 1000, handoffTimeoutMs: 180_000,
  staleResumePct: 0.35, cacheTtlFallbackMs: 3_600_000, cacheTtlMinObservations: 5,
};

/** A journal meter that never held, with no `note` (compiles as a LedgerMeter). */
function journalMeter(o: { usd?: number; limits?: Parameters<typeof createLedgerMeter>[0]["limits"]; guard?: "off" | "observe" | "enforce" } = {}): LedgerMeter {
  return createLedgerMeter({
    costUsdIn: () => o.usd ?? 0, windowBudgetUsd: 100, reservePct: 0.2, windowMs: 3_600_000,
    guard: () => o.guard ?? "off", limits: o.limits ?? (() => []), now: () => 0,
  });
}

function makeDeps(meter: LedgerMeter = journalMeter()) {
  const replies: string[] = [];
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter, trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text), askApproval: async () => "deny",
  };
  return { d, replies };
}

const never = () => ({ followUp: () => {}, queued: () => 0, interrupt: async () => {}, done: new Promise<RunResult>(() => {}) });

function project() {
  const root = mkdtempSync(join(tmpdir(), "neo-spend-"));
  mkdirSync(join(root, "p1"));
  return { root, folder: join(root, "p1") };
}

test("a dispatch run carries its spend labels (source, class, folder, project, order, todo)", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  let seen: RunDeps | undefined;
  const start = (_o: Order, _h: RunHandlers, dd?: RunDeps) => { seen = dd; return never(); };
  await dispatchToProject("p1", "task", d, 1, { start: start as never, now: () => 0, root, workClass: "background", todoId: 7 });
  await new Promise((r) => setTimeout(r, 0));
  const labels = seen?.spend?.labels;
  expect(labels).toMatchObject({ source: "dispatch", workClass: "background", folder, project: "p1", todoId: 7 });
  expect(typeof labels?.orderId).toBe("string");
});

test("an interactive dispatch is labelled interactive", async () => {
  const { root } = project();
  const { d } = makeDeps();
  let seen: RunDeps | undefined;
  const start = (_o: Order, _h: RunHandlers, dd?: RunDeps) => { seen = dd; return never(); };
  await dispatchToProject("p1", "task", d, 1, { start: start as never, now: () => 0, root, workClass: "interactive" });
  await new Promise((r) => setTimeout(r, 0));
  expect(seen?.spend?.labels).toMatchObject({ source: "dispatch", workClass: "interactive" });
});

test("a finished dispatch calls no meter.note (the meter has none) and still ends", async () => {
  const { root } = project();
  const { d } = makeDeps();
  expect((d.meter as { note?: unknown }).note).toBeUndefined();
  const ends: unknown[] = [];
  const start = () => ({ ...never(), done: Promise.resolve({ ok: true, sessionId: "s-1", summary: "ok", costUsd: 0.5 } as RunResult) });
  await dispatchToProject("p1", "task", d, 1, { start: start as never, now: () => 0, root, hooks: { onEnd: (e) => void ends.push(e) } });
  for (let i = 0; i < 100 && !ends.length; i++) await new Promise((r) => setTimeout(r, 10));
  expect(ends).toHaveLength(1);
});

test("a held background dispatch gets the window hold text", async () => {
  const { root } = project();
  const resetsAt = 4_000_000_000;
  const meter = journalMeter({ guard: "enforce", limits: () => [{ rateLimitType: "five_hour", utilization: 0.95, resetsAt } as never] });
  const { d } = makeDeps(meter);
  let started = false;
  const out = await dispatchToProject("p1", "task", d, 1, { start: (() => { started = true; return never(); }) as never, now: () => 0, root, workClass: "background" });
  expect(started).toBe(false);
  expect(out).toContain("five_hour limit window");
  expect(out).toContain("95%");
});

test("a held background dispatch over budget gets the budget hold text; interactive still runs", async () => {
  const { root } = project();
  const { d } = makeDeps(journalMeter({ usd: 500 }));
  expect((await dispatchToProject("p1", "task", d, 1, { start: never as never, now: () => 0, root, workClass: "background" })).toLowerCase()).toContain("allowance");
  let started = false;
  await dispatchToProject("p1", "task", d, 1, { start: (() => { started = true; return never(); }) as never, now: () => 0, root, workClass: "interactive" });
  await new Promise((r) => setTimeout(r, 0));
  expect(started).toBe(true);
});

test("the context gate reads journal facts when the book has them", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  d.ledger.recordOrder({ id: "prev", source: "neo", folder, task: "x", chatId: SUB_CHAT, createdAt: 0 });
  d.ledger.recordSession("prev", "fat-session");
  const asked: string[] = [];
  const deps: DispatchDeps = {
    ...d, contextPolicy: POLICY,
    spendBook: { sessionFacts: (sid: string) => { asked.push(sid); return { contextTokens: 190_000, model: "claude-opus-4-1", responses: 5, firstAt: 0, lastAt: 0 }; } },
  };
  // a 200k window for the model so 190k is over the emergency line
  deps.contextPolicy = { ...POLICY, windowTokensByModel: { "claude-opus-4-1": 200_000 } } as ContextPolicyCfg;
  let seenResume: string | undefined = "unset";
  const start = (_o: Order, _h: RunHandlers, dd?: RunDeps) => { seenResume = dd?.resume; return never(); };
  await dispatchToProject("p1", "task", deps, 1, { start: start as never, now: () => 0, root });
  await new Promise((r) => setTimeout(r, 0));
  expect(asked).toContain("fat-session");
  expect(seenResume).toBeUndefined(); // 95% occupancy: cleared
});

test("the ingress run is labelled ingress/background and calls no meter.note", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunDeps | undefined;
  const run = async (_o: Order, _h: RunHandlers, dd?: RunDeps): Promise<RunResult> => { seen = dd; return { ok: true, sessionId: "c-1", summary: "hi", costUsd: 0.01 }; };
  const meter = journalMeter();
  const out = await runCompanyBrief("hello", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry, meter, trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", customerSandboxCheck: () => undefined, run: run as never, now: () => 2,
  });
  expect(out).toBe("hi");
  expect(seen?.spend?.labels).toMatchObject({ source: "ingress", workClass: "background" });
  const tainted = await runCompanyBrief("draft", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry, meter, trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", run: run as never, now: () => 2,
  }, { tainted: true });
  expect(tainted).toBe("hi");
  expect(seen?.spend?.labels).toMatchObject({ source: "ingress", workClass: "background" });
});

test("a handoff run launched from the gate is labelled handoff with the session's class", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  d.ledger.recordOrder({ id: "prev", source: "neo", folder, task: "x", chatId: SUB_CHAT, createdAt: 0 });
  d.ledger.recordSession("prev", "fat-session");
  // A clean work tree: the transition gate never hands off over uncommitted work.
  for (const args of [["init", "-q"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) Bun.spawnSync(["git", ...args], { cwd: folder });
  // A session this build launched (1M big): legacy sessions without this record are held, not handed off.
  recordSessionContextLaunch(d.ledger, { sdkSessionId: "fat-session", orderSize: "big", contextTokens: 1000000, provider: "subscription", model: "claude-opus-5-5" });
  let handoffDeps: RunDeps | undefined;
  const handoff = async (_t: unknown, _p: unknown, hd: { runDeps?: RunDeps }) => { handoffDeps = hd.runDeps; };
  await dispatchToProject("p1", "task", { ...d, contextPolicy: POLICY }, 1, {
    start: never as never, now: () => 0, root, workClass: "interactive", handoff: handoff as never,
    // A measured context: an unmeasured legacy session is held, never handed off blind (1697c9a).
    signals: () => ({ occupancy: 0.7, contextTokens: 250_000, turns: 5, ageMs: 0, idleMs: 0 }),
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(handoffDeps?.spend?.labels).toMatchObject({ source: "handoff", workClass: "interactive", folder, project: "p1" });
});

test("an old-build session above 200k is handed off at its 1M launch size, not held forever", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  d.ledger.recordOrder({ id: "prev", source: "neo", folder, task: "x", chatId: SUB_CHAT, createdAt: 0 });
  d.ledger.recordSession("prev", "legacy-session"); // no launch record: started by the old build
  for (const args of [["init", "-q"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) Bun.spawnSync(["git", ...args], { cwd: folder });
  let called = false;
  const handoff = async () => { called = true; };
  await dispatchToProject("p1", "task", { ...d, contextPolicy: POLICY }, 1, {
    start: never as never, now: () => 0, root, workClass: "interactive", handoff: handoff as never,
    signals: () => ({ occupancy: 0.7, contextTokens: 250_000, turns: 5, ageMs: 0, idleMs: 0 }),
  });
  expect(called).toBe(true);
  expect(handoffContextDeps(d.ledger, "legacy-session")).toMatchObject({ orderSize: "big", contextTokens: 1000000 });
});
