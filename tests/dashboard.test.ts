import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dashboardSnapshot, listRepos } from "../src/engine/dashboard";
import { createRegistry } from "../src/engine/registry";
import { recordSessionWindow } from "../src/engine/context-policy";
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

test("dashboard shows Claude billing switches while old sessions drain", () => {
  const registry = createRegistry();
  const s = registry.add(order());
  registry.setSdkSessionId(s.id, "sdk-auth-test", "subscription");
  registry.attachControl(s.id, { claudeBilling: "subscription", followUp() {}, interrupt: async () => {}, closed: () => true });
  const r = dashboardSnapshot({ registry, ledger: openLedger(":memory:"), chatId: 0, claudeBilling: "api", reposRoot: "/nonexistent" });
  expect(r.sdk.choice).toBe("claude-api");
  expect(r.sdk.switching).toMatchObject([{ name: s.name, provider: "subscription", blocked: false }]);
});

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

test("dashboard hides missing context while preserving a measured zero", () => {
  const registry = createRegistry();
  const withId = registry.add(order({ id: "d2", folder: "/p/no-transcript", task: "t" }), 0);
  registry.setSdkSessionId(withId.id, "sess-does-not-exist");
  const noId = registry.add(order({ id: "d3", folder: "/p/other", task: "t" }), 0);
  const ledger = openLedger(":memory:");
  const rows = dashboardSnapshot({ registry, ledger, chatId: 0, now: 10_000 }).projects;
  expect(rows.find((r) => r.id === "d2")!.ctxPct).toBeUndefined();
  expect(rows.find((r) => r.id === "d3")!.ctxPct).toBeUndefined();
  recordSessionWindow(ledger, "sess-does-not-exist", "measured-model", 200_000);
  ledger.sessionFacts = () => ({ contextTokens: 0, model: "measured-model", apiCalls: 1, firstAt: 1, lastAt: 2 });
  const measured = dashboardSnapshot({ registry, ledger, chatId: 0, now: 10_000 }).projects;
  expect(measured.find(r => r.id === "d2")!.ctxPct).toBe(0);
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
test("dashboardSnapshot measures with this session's SDK windows and operator overrides", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "d5", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-y");
  const ledger = openLedger(":memory:");
  ledger.recordModelWindow("claude-opus-5-5", 200_000);
  recordSessionWindow(ledger, "sess-y", "claude-opus-5-5", 1_000_000);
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

test("dashboard reads journal context before transcripts and never borrows another session's window", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const model = "claude-opus-5-5";
  ledger.recordModelWindow(model, 1_000_000);
  const tokens = { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
  for (const id of ["small", "large", "unknown"]) {
    registry.add(order({ id, folder: "/p/" + id }), 0);
    registry.setSdkSessionId(id, id);
    ledger.bookSpend({
      at: 1, sdkSessionId: id, runKey: id, seq: 1, provider: "claude", source: "dispatch", workClass: "background",
      rule: "fresh", booked: tokens, spent: tokens, streamed: false, apiCalls: 1, subagentCalls: 0,
      model, contextTokens: 100_000,
    });
  }
  recordSessionWindow(ledger, "small", model, 200_000);
  recordSessionWindow(ledger, "large", model, 1_000_000);
  const read = (windowTokensByModel?: Record<string, number>) =>
    Object.fromEntries(dashboardSnapshot({ registry, ledger, chatId: 0, now: 2, windowTokensByModel }).projects.map(p => [p.id, p.ctxPct]));
  expect(read()).toEqual({ small: 50, large: 10, unknown: undefined });
  expect(read({ [model]: 400_000 })).toEqual({ small: 25, large: 25, unknown: 25 });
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

test("the dashboard reset survives more than one page of unrelated context events", () => {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  registry.add(order({ id: "reader", folder: "/p/alpha" }));
  ledger.recordContextEvent("/p/alpha", "clear", 0.9, 20);
  ledger.recordContextEvent("/p/alpha", "fresh", 0, 20, { reason: "new" });
  for (let i = 0; i < 32; i++) ledger.recordContextEvent("/p/alpha", i % 2 ? "resumed" : "deferred", 0.5, 21 + i);
  ledger.recordContextEvent("/p/beta", "handoff", 0.7, 100);
  const snap = dashboardSnapshot({ ledger, registry, chatId: 0, now: 200 });
  expect(snap.projects[0]?.lastReset).toEqual({ verdict: "fresh", reason: "new", at: 20 });
  expect(snap.contextEvents).toHaveLength(20);
  expect(snap.contextEvents[0]).toMatchObject({ project: "beta", verdict: "handoff" });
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

// ── WCCA W3 T20 (ADR-0097, spec 10.3; S.3) ──────────────────────────────────────────────────────────
import { prLinksOf, depGroupsOf } from "../src/engine/dashboard";

const linkBase = { repo: "o/mirshad", number: 12, project: "mirshad", folder: "/home/mirshad", origin: "agent" as const, title: "Fix cart", url: "https://github.com/o/mirshad/pull/12", headBranch: "fix/cart", baseBranch: "main" };

test("S.3: the todo detail names the PR link and round of a round todo, and the link of the origin todo", () => {
  const led = openLedger(":memory:");
  const link = led.upsertPrLink(linkBase, 1);
  const origin = led.addTodo({ project: "mirshad", folder: "/home/mirshad", brief: "fix the cart", workClass: "interactive", createdBy: "operator" }, 2);
  led.updatePrLink(link.id, { rounds: 2 }, 3);
  const round = led.addTodo({ project: "mirshad", folder: "/home/mirshad", brief: "round 2", workClass: "background", createdBy: "operator", prLinkId: link.id, prRound: 2 }, 4);
  expect(todoDetail(led, round.id, 5)?.pr).toEqual({ id: link.id, repo: "o/mirshad", number: 12, project: "mirshad", url: linkBase.url, state: "open", round: 2 });
  led.upsertPrLink({ ...linkBase, number: 20, todoId: origin.id }, 6);
  expect(todoDetail(led, origin.id, 7)?.pr).toMatchObject({ number: 20, state: "open" });
  expect(todoDetail(led, origin.id, 7)?.pr?.round).toBeUndefined();
  const plain = led.addTodo({ project: "mirshad", folder: "/home/mirshad", brief: "other", workClass: "interactive", createdBy: "operator" }, 8);
  expect(todoDetail(led, plain.id, 9)?.pr).toBeUndefined();
});

test("S.3: prLinksOf lists a project's open and paused links with rounds and the last event", () => {
  const led = openLedger(":memory:");
  const a = led.upsertPrLink(linkBase, 1);
  led.updatePrLink(a.id, { rounds: 2 }, 2);
  led.insertPrEvents(a.id, [{ key: "ci:abc1234:1", kind: "ci", headSha: "abc1234", state: "new" }], 3);
  const b = led.upsertPrLink({ ...linkBase, number: 13 }, 4);
  led.updatePrLink(b.id, { state: "paused", pausedReason: "max_rounds" }, 5);
  led.updatePrLink(led.upsertPrLink({ ...linkBase, number: 14 }, 6).id, { state: "merged", mergedAt: 7 }, 7);
  led.upsertPrLink({ ...linkBase, number: 5, project: "shop", repo: "o/shop" }, 8);
  const got = prLinksOf(led, "mirshad");
  expect(got.map((l) => [l.number, l.state, l.rounds])).toEqual([[12, "open", 2], [13, "paused", 0]]);
  expect(got[0]!.last).toEqual({ kind: "ci", count: 1, sha: "abc1234" });
  expect(got[1]!.last).toBeUndefined();
});

test("S.3: depGroupsOf counts a project's dependency PRs by jump and checks and lists them with from → to", () => {
  const led = openLedger(":memory:");
  const pr = (n: number, f: Record<string, string | number>) =>
    led.insertAttention({ project: "mirshad", folder: "/home/mirshad", source: "github", kind: "pr_open", key: String(n), title: `PR #${n}`, severity: "low", url: `https://x/${n}`, facts: { pr: n, bot: 1, base: "main", grouped: 1, ci: "success", ...f } }, 1);
  pr(1, { dep: "react", from: "18.0.0", to: "19.0.0", jump: "major", ci: "failure" });
  pr(2, { dep: "lodash", from: "4.17.20", to: "4.17.21", jump: "patch" });
  pr(3, { group: "npm", count: 4, jump: "unknown" });
  pr(4, { dep: "x", from: "1.0.0", to: "1.1.0", jump: "minor", base: "dev" });
  led.insertAttention({ project: "other", folder: "/home/other", source: "github", kind: "pr_open", key: "9", title: "PR #9", severity: "low", facts: { pr: 9, bot: 1, base: "main", grouped: 1, jump: "minor" } }, 1);
  const g = depGroupsOf(led, "mirshad", 100);
  expect(g.map((x) => [x.base, x.count, x.major, x.minor, x.patch, x.unknown, x.failing])).toEqual([["dev", 1, 0, 1, 0, 0, 0], ["main", 3, 1, 0, 1, 1, 1]]);
  expect(g[1]!.prs[0]).toMatchObject({ number: 1, dep: "react", from: "18.0.0", to: "19.0.0", jump: "major", ci: "failure", url: "https://x/1" });
  expect(g[1]!.prs[2]).toMatchObject({ number: 3, group: "npm", jump: "unknown" });
});

// ── WCCA W4 T23 (spec 11.2): the snapshot's `spend` ─────────────────────────────────────────────────
test("U.2 dashboardSnapshot carries spend built from the seeded limits, and none without a book", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const win = { total: 100, entries: 2, byClass: { interactive: 25, background: 75 }, bySource: { loop: 20, dispatch: 80 }, cacheRead: 90, inputSide: 100, freshStarts: 2, freshCacheRead: 50, freshInputSide: 100 };
  const seen: Array<[string, number]> = [];
  const book = { inLimitWindow: (t: string, r: number) => (seen.push([t, r]), t === "five_hour" ? win : { ...win, entries: 0 }), window: () => win };
  const usage = { snapshot: () => ({ perWindow: {}, rateLimits: [{ status: "allowed", rateLimitType: "five_hour", resetsAt: 9_999_999 }], weeklyResetAt: null, turnCount: 0, contextOccupancy: 0, computedAt: 0 }) };
  const s = dashboardSnapshot({ registry, ledger, usage: usage as any, spendBook: book, windowGuard: "observe", chatId: 0, now: 5000, reposRoot: "/nonexistent" });
  expect(seen[0]).toEqual(["five_hour", 9_999_999]);
  expect(s.spend?.windows).toEqual([{ type: "five_hour", total: 100, interactive: 25, background: 75, sources: [{ source: "dispatch", total: 80 }, { source: "loop", total: 20 }], resetsAt: 9_999_999 }]);
  expect(s.spend?.cache).toEqual({ readShare: 0.9, freshShare: 0.5, freshStarts: 2, days: 7 });
  expect(s.spend?.guard).toEqual({ mode: "observe", holds: 0, days: 7 });
  const bare = dashboardSnapshot({ registry, ledger, usage: usage as any, chatId: 0, now: 5000, reposRoot: "/nonexistent" });
  expect("spend" in bare).toBe(false);
});

test("U.2 the span is cfg.spend.viewDays and the fresh-start share is split per carrier (review 4, 22)", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const win = { total: 100, entries: 2, byClass: { interactive: 25, background: 75 }, bySource: { loop: 20, dispatch: 80 }, cacheRead: 90, inputSide: 100, freshStarts: 3, freshCacheRead: 50, freshInputSide: 100 };
  const spans: Array<[number, number]> = [];
  const book = {
    inLimitWindow: () => ({ ...win, entries: 0 }),
    window: (q: { since: number; until: number }) => (spans.push([q.since, q.until]), win),
    freshByCarrier: () => [
      { carrier: "brief", source: "dispatch", starts: 1, cacheRead: 10, inputSide: 100 },
      { carrier: "system", source: "dispatch", starts: 1, cacheRead: 90, inputSide: 100 },
      { carrier: "system", source: "loop", starts: 1, cacheRead: 70, inputSide: 100 },
    ],
  };
  const now = 20 * 86_400_000;
  const s = dashboardSnapshot({ registry, ledger, spendBook: book as any, spendViewDays: 14, chatId: 0, now, reposRoot: "/nonexistent" });
  expect(spans).toEqual([[now - 14 * 86_400_000, now]]);
  expect(s.spend?.cache?.days).toBe(14);
  expect(s.spend?.cache?.freshByCarrier).toEqual([
    { carrier: "system", share: 160 / 200, starts: 2 },
    { carrier: "brief", share: 0.1, starts: 1 },
  ]);
});

test("a project row names what its stop control stops (ADR-0167)", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const running = registry.add(order({ id: "r1", folder: "/p/alpha" }), 1000);
  ledger.recordOrder(order({ id: "r1", folder: "/p/alpha" }));
  const todo = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "b", workClass: "interactive", createdBy: "company" });
  ledger.updateTodo(todo.id, { status: "running", orderId: "r1" });
  const plain = registry.add(order({ id: "r2", folder: "/p/beta" }), 2000);
  const done = registry.add(order({ id: "r3", folder: "/p/gamma" }), 3000);
  ledger.recordOrder(order({ id: "r3", folder: "/p/gamma" }));
  const old = ledger.addTodo({ project: "gamma", folder: "/p/gamma", brief: "b", workClass: "interactive", createdBy: "company" });
  ledger.updateTodo(old.id, { status: "done", orderId: "r3" });
  const rows = dashboardSnapshot({ registry, ledger, chatId: 0, reposRoot: "/nonexistent" }).projects;
  const stopOf = (id: string) => rows.find((p) => p.id === id)!.stop;
  expect(stopOf(running.id)).toEqual({ kind: "task", target: `${running.id}:r1`, todoId: todo.id });
  expect(stopOf(plain.id)).toEqual({ kind: "session", target: `${plain.id}:r2` });
  expect(stopOf(done.id)).toEqual({ kind: "session", target: `${done.id}:r3` });
});
