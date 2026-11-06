import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dashboardSnapshot, listRepos } from "../src/engine/dashboard";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import type { Order } from "../src/types";

function order(over: Partial<Order> = {}): Order {
  return {
    id: over.id ?? crypto.randomUUID(),
    source: "neo",
    folder: over.folder ?? "/p/app",
    task: over.task ?? "do the thing",
    chatId: over.chatId ?? 0,
    createdAt: 1,
  };
}

test("listRepos finds git repos under a root", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-repos-"));
  mkdirSync(join(root, "alpha", ".git"), { recursive: true });
  mkdirSync(join(root, "beta", ".git"), { recursive: true });
  mkdirSync(join(root, "not-a-repo"), { recursive: true });
  const repos = listRepos(root);
  expect(repos).toContain(join(root, "alpha"));
  expect(repos).toContain(join(root, "beta"));
  expect(repos).not.toContain(join(root, "not-a-repo"));
});

test("dashboardSnapshot returns structured projects/usage/loops/recent", () => {
  const registry = createRegistry();
  const a = registry.add(order({ folder: "/p/alpha", task: "build x" }), 1000);
  registry.add(order({ folder: "/p/beta", task: "fix y" }), 2000);
  registry.setFocus(0, a.id, "once");

  const ledger = openLedger(":memory:");
  ledger.recordOrder(order({ id: "o1", folder: "/p/gamma", task: "old job" }));
  ledger.recordOutcome("o1", "done", "did it");

  const usage = { snapshot: () => ({ perWindow: {}, rateLimits: [], weeklyResetAt: null, turnCount: 3, contextOccupancy: 0, computedAt: 0 }) };

  const s = dashboardSnapshot({ registry, ledger, usage: usage as any, chatId: 0, now: 5000, reposRoot: "/nonexistent" });

  expect(s.projects.map((p) => p.name)).toEqual(["alpha", "beta"]);
  const alpha = s.projects.find((p) => p.name === "alpha")!;
  expect(alpha.active).toBe(true);
  expect(alpha.folder).toBe("/p/alpha");
  expect(alpha.task).toBe("build x");
  expect(alpha.status).toBe("running");
  expect(alpha.ageMs).toBe(4000);
  expect(s.usage?.turnCount).toBe(3);
  expect(s.loops.find((l) => l.name === "green")).toBeTruthy();
  expect(s.recent[0]).toMatchObject({ folder: "/p/gamma", task: "old job", status: "done" });
});

test("dashboard rows expose activity + queued", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d1", folder: "/p", task: "t" }), 0);
  registry.setStatus(s.id, "running");
  registry.noteActivity(s.id, "Edit: web.ts", 5);
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 1 });
  const ledger = openLedger(":memory:");
  const rows = dashboardSnapshot({ registry, ledger, chatId: 0, now: 10_000 }).projects;
  expect(rows[0].activity).toEqual({ label: "Edit: web.ts", since: 5 });
  expect(rows[0].queued).toBe(1);
});

// 2026-07-23 review finding #4: the dashboard's ctxPct must be computed with the SAME
// windowTokensByModel override the keep/handoff/clear gates use — otherwise it can silently
// disagree with the gate's actual verdict.
test("dashboardSnapshot threads windowTokensByModel into the signals call, same as the gates", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d4", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-x");
  const ledger = openLedger(":memory:");
  let seenOpts: { windowTokensByModel?: Record<string, number> } | undefined;
  const rows = dashboardSnapshot({
    registry,
    ledger,
    chatId: 0,
    now: 10_000,
    windowTokensByModel: { "big-model": 1_000_000 },
    signals: (_folder, _id, opts) => {
      seenOpts = opts;
      return { occupancy: 0.42, turns: 3, ageMs: 0, idleMs: 0 };
    },
  }).projects;
  expect(rows.find((r) => r.id === "d4")!.ctxPct).toBe(42);
  expect(seenOpts?.windowTokensByModel).toEqual({ "big-model": 1_000_000 });
});

test("dashboard rows expose ctxPct via the default sessionContext (no signals injected)", () => {
  const registry = createRegistry();
  const withId = registry.add(order({ id: "d2", folder: "/p/no-transcript", task: "t" }), 0);
  registry.setSdkSessionId(withId.id, "sess-does-not-exist");
  const noId = registry.add(order({ id: "d3", folder: "/p/other", task: "t" }), 0);
  const ledger = openLedger(":memory:");
  const rows = dashboardSnapshot({ registry, ledger, chatId: 0, now: 10_000 }).projects;
  expect(rows.find((r) => r.id === "d2")!.ctxPct).toBe(0);
  expect(rows.find((r) => r.id === "d3")!.ctxPct).toBeUndefined();
});

// The console has to speak the same vocabulary as /list and `sessions` — a project shown as
// "running" while it sits between turns is the same lie on a third surface.
test("dashboardSnapshot carries the derived state and the one-line status per project", () => {
  const registry = createRegistry();
  const a = registry.add(order({ folder: "/p/alpha", task: "build x" }), 0);
  registry.attachControl(a.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => true });
  registry.noteActivity(a.id, "Bash: bun test", 0);
  const b = registry.add(order({ folder: "/p/beta", task: "fix y" }), 0);
  registry.attachControl(b.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false });

  const snap = dashboardSnapshot({ registry, ledger: openLedger(":memory:"), chatId: 0, now: 10_000, reposRoot: "/tmp" });
  const alpha = snap.projects.find((p) => p.name === "alpha")!;
  const beta = snap.projects.find((p) => p.name === "beta")!;
  expect(alpha.state).toBe("working");
  expect(alpha.line).toContain("Bash: bun test");
  expect(beta.state).toBe("idle");
  expect(beta.line).toContain("nothing in flight");
});

// ADR-0013: the console's ctx% must use the SDK-reported window the ledger holds, merged under the
// operator's override — the 235–306% the console showed was a 1M Opus session divided by 200k.
test("dashboardSnapshot measures with the SDK-reported windows from the ledger, override on top", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d5", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-y");
  const ledger = openLedger(":memory:");
  ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  let seen: Record<string, number> | undefined;
  dashboardSnapshot({
    registry,
    ledger,
    chatId: 0,
    now: 10_000,
    windowTokensByModel: { "big-model": 2_000_000 },
    signals: (_f, _id, opts) => {
      seen = opts?.windowTokensByModel;
      return { occupancy: 0.5, turns: 1, ageMs: 0, idleMs: 0 };
    },
  });
  expect(seen).toEqual({ "claude-opus-5-5": 1_000_000, "big-model": 2_000_000 });
});

test("dashboardSnapshot shows no ctx% while the window is only a guess (never a fake 274%)", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d6", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-z");
  const rows = dashboardSnapshot({
    registry,
    ledger: openLedger(":memory:"),
    chatId: 0,
    now: 10_000,
    signals: () => ({ occupancy: 2.74, turns: 1, ageMs: 0, idleMs: 0, windowKnown: false }),
  }).projects;
  expect(rows.find((r) => r.id === "d6")!.ctxPct).toBeUndefined();
});

// ADR-0021: the console shows each project's band and last reset, and a timeline of resets.
test("dashboard rows carry the context band and the last reset; the snapshot lists recent resets", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "c1", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-c");
  const ledger = openLedger(":memory:");
  ledger.recordContextEvent("/p/gold", "handoff", 0.52, 100, { reason: "above-sweet-spot", boundary: "settled" });
  const r = ledger.recordContextEvent("/p/gold", "resumed", 0, 200, { detail: { handoffId: 1 } });
  ledger.updateContextEventDetail(r, { productive: true, steps: 12, success: true });
  ledger.recordContextEvent("/p/waselni", "clear", 0.95, 300, { reason: "emergency", boundary: "resume" });
  const snap = dashboardSnapshot({
    registry,
    ledger,
    chatId: 0,
    now: 10_000,
    contextPolicy: { sweetSpotPct: 0.4, checkpointPct: 0.6, emergencyPct: 0.9 },
    signals: () => ({ occupancy: 0.63, turns: 3, ageMs: 0, idleMs: 0 }),
  });
  const row = snap.projects.find((p) => p.id === "c1")!;
  expect(row.ctxBand).toBe("heavy");
  expect(row.lastReset).toEqual({ verdict: "handoff", reason: "above-sweet-spot", at: 100 });
  expect(snap.contextEvents.map((e) => [e.project, e.verdict])).toEqual([["waselni", "clear"], ["gold", "resumed"], ["gold", "handoff"]]);
  expect(snap.contextEvents[1]).toMatchObject({ steps: 12, success: true });
});

// AC4.7 (spec §8.5): ctx% over 100 is impossible — the dashboard shows "?" (ctxSuspect), never the number.
test("an occupancy over 1 is no percentage: ctxSuspect instead of ctxPct", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d5", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-x");
  const rows = dashboardSnapshot({
    registry,
    ledger: openLedger(":memory:"),
    chatId: 0,
    now: 10_000,
    signals: () => ({ occupancy: 2.35, turns: 3, ageMs: 0, idleMs: 0 }),
  }).projects;
  const row = rows.find((r) => r.id === "d5")!;
  expect(row.ctxPct).toBeUndefined();
  expect(row.ctxSuspect).toBe(true);
});

test("dashboardSnapshot: a shorter API backoff carries apiResumesAt; an ended wait shows nothing (ADR-0060)", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const a = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "overloaded", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(a.id, { status: "running", orderId: "o-api", startedAt: 0 });
  const b = ledger.addTodo({ project: "beta", folder: "/p/beta", brief: "woken", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(b.id, { status: "running", orderId: "o-woken", startedAt: 0 });
  ledger.recordEvent("api_retry", { orderId: "o-api", at: 1_000, data: { kind: "overloaded", delayMs: 60_000 } });
  ledger.recordEvent("api_retry", { orderId: "o-woken", at: 1_000, data: { kind: "rate_limit", delayMs: 60_000 } });
  ledger.recordEvent("api_wait_ended", { orderId: "o-woken", at: 2_000, data: { reason: "retry" } });
  const s = dashboardSnapshot({ registry, ledger, chatId: 0, now: 5_000, reposRoot: "/nonexistent" });
  const ta = s.todos.find((t) => t.id === a.id)!;
  expect(ta).toMatchObject({ apiResumesAt: 61_000 });
  expect(ta.limitResumesAt).toBeUndefined();
  const tb = s.todos.find((t) => t.id === b.id)!;
  expect(tb.limitResumesAt).toBeUndefined();
  expect(tb.apiResumesAt).toBeUndefined();
});

test("dashboardSnapshot: a running todo in a limit wait carries limitResumesAt; others do not (ADR-0047)", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const a = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "wait it out", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(a.id, { status: "running", orderId: "o-wait", startedAt: 0 });
  const b = ledger.addTodo({ project: "beta", folder: "/p/beta", brief: "working", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(b.id, { status: "running", orderId: "o-work", startedAt: 0 });
  ledger.recordEvent("api_retry", { orderId: "o-wait", at: 1_000, data: { kind: "rate_limit", delayMs: 60_000 } });
  const s = dashboardSnapshot({ registry, ledger, chatId: 0, now: 5_000, reposRoot: "/nonexistent" });
  expect(s.todos.find((t) => t.id === a.id)).toMatchObject({ status: "running", limitResumesAt: 61_000 });
  expect(s.todos.find((t) => t.id === b.id)?.limitResumesAt).toBeUndefined();
});

test('SDK state exposes sessions still draining on the previous provider', () => {
  const registry = createRegistry();
  const session = registry.add(order({ id: 'switch', folder: '/p/switch' }), 0);
  registry.attachControl(session.id, { followUp() {}, interrupt: async () => {}, closed: () => true, tools: { provider: 'claude', running: () => [], background: async () => ({ ok: false }), stop: async () => ({ ok: false }) } });
  const snapshot = dashboardSnapshot({ registry, ledger: openLedger(':memory:'), chatId: 0, reposRoot: '/nonexistent', sdkProvider: 'codex' });
  expect((snapshot.sdk as any).switching).toEqual([{ name: session.name, provider: 'subscription', blocked: false }]);
});

// ── WCCA W2 T27 (ADR-0086 §8.3): the project view's incident line and the todo detail's cause + incident ──
import { todoDetail, incidentCounts, incidentLine } from "../src/engine/dashboard";

function incSeed() {
  const ledger = openLedger(":memory:");
  const up = (fp: string, project = "alpha") => ledger.upsertIncidentFromSource({ project, folder: `/p/${project}`, source: "engine-faults", env: "dev", fingerprint: fp, title: fp, count: 1, firstSeen: 1, lastSeen: 2 }, 2).row;
  return { ledger, up };
}

test("T27 incidentCounts and incidentLine: counts by state, open and reopened, resolved left out", () => {
  const { ledger, up } = incSeed();
  const a = up("a"), b = up("b"), c = up("c"), d = up("d"), other = up("o", "beta");
  ledger.updateIncident(b.id, { state: "fix_verified" }, 3);
  ledger.updateIncident(c.id, { reopenedCount: 1 }, 3);
  ledger.updateIncident(d.id, { state: "resolved", resolvedAt: 3 }, 3);
  const k = incidentCounts(ledger, "alpha");
  expect(k).toEqual({ open: 2, reopened: 1, byState: { open: 2, fix_verified: 1 } });
  expect(incidentCounts(ledger, "beta")?.open).toBe(1);
  expect(incidentCounts(ledger, "none")).toBeUndefined();
  expect(incidentLine(k!)).toBe("2 open · 1 reopened");
  void a; void other;
});

test("T27 dashboardSnapshot: a project row carries its incident counts only when there are some", () => {
  const { ledger, up } = incSeed();
  up("a", "app");
  const registry = createRegistry();
  const s = registry.add(order({ folder: "/p/app" }), 1);
  const s2 = registry.add(order({ folder: "/p/clean" }), 1);
  const snap = dashboardSnapshot({ registry, ledger, chatId: 0 });
  expect(snap.projects.find((p) => p.id === s.id)!.incidents).toEqual({ open: 1, reopened: 0, byState: { open: 1 } });
  expect(snap.projects.find((p) => p.id === s2.id)!.incidents).toBeUndefined();
});

test("T27 todoDetail carries the latest cause and the incident; none when the todo has neither", () => {
  const { ledger, up } = incSeed();
  const inc = up("a");
  const t = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "fix", workClass: "interactive", createdBy: "operator", incidentId: inc.id }, 1);
  const plain = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "other", workClass: "interactive", createdBy: "operator" }, 1);
  expect(todoDetail(ledger, plain.id)!.cause).toBeUndefined();
  expect(todoDetail(ledger, plain.id)!.incident).toBeUndefined();
  const body = (n: string) => ({ status: "suspected" as const, file: "src/a.ts", line: 41, condition: n, firstWrongState: "x", whyUpstream: "y", observations: [{ kind: "log" as const, ref: "r", excerpt: "e" }], distinguishingExperiment: "z", rejected: [] });
  ledger.recordCause({ orderId: "o1", todoId: t.id, project: "alpha", folder: "/p/alpha", kind: "suspected", file: "src/a.ts", line: 41, body: body("first") }, 5);
  ledger.recordCause({ orderId: "o1", todoId: t.id, project: "alpha", folder: "/p/alpha", kind: "suspected", file: "src/b.ts", line: 7, causeProject: "beta", body: { ...body("second"), file: "src/b.ts", line: 7 } }, 6);
  const d = todoDetail(ledger, t.id)!;
  expect(d.cause).toEqual({ status: "suspected", revision: 2, file: "src/b.ts", line: 7, condition: "second", causeProject: "beta" });
  expect(d.incident).toEqual({ id: inc.id, state: "open" });
});
