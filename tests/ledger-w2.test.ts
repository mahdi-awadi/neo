import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, DEPLOY_SEEN, type Ledger, type SourceIssueRow, type NewCause } from "../src/engine/ledger";
import type { CauseInput } from "../src/engine/cause";

const mem = (): Ledger => openLedger(":memory:");
const order = (led: Ledger, id = "o1", folder = "/f", createdAt = 1) =>
  led.recordOrder({ id, source: "neo", folder, task: "t", chatId: -2, createdAt });
const todo = (led: Ledger, extra: Record<string, unknown> = {}) =>
  led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", ...extra });

const suspected: CauseInput = {
  status: "suspected", file: "src/a.ts", line: 4, condition: "c", firstWrongState: "s", whyUpstream: "w",
  observations: [], distinguishingExperiment: "e", rejected: [],
};
const noDefect: CauseInput = { noDefectFound: { summary: "none", observations: [] } };
const cause = (over: Partial<NewCause> = {}): NewCause => ({
  orderId: "o1", project: "p", folder: "/f", kind: "suspected", file: "src/a.ts", line: 4, body: suspected, ...over,
});
const issue = (over: Partial<SourceIssueRow> = {}): SourceIssueRow => ({
  fingerprint: "fp1", title: "boom", count: 3, firstSeen: 100, lastSeen: 200, project: "p", folder: "/f",
  source: "tracker", env: "dev", ...over,
});

// ---- F.2 causes ----
test("recordCause numbers revisions per todo, and per order when there is no todo", () => {
  const led = mem();
  const a = led.recordCause(cause({ todoId: 7 }), 10);
  const b = led.recordCause(cause({ todoId: 7, orderId: "o2" }), 11);
  const c = led.recordCause(cause({ orderId: "o9" }), 12);
  const d = led.recordCause(cause({ todoId: 8 }), 13);
  expect([a.revision, b.revision, c.revision, d.revision]).toEqual([1, 2, 1, 1]);
  expect(a).toMatchObject({ status: "suspected", kind: "suspected", file: "src/a.ts", line: 4, todoId: 7, recordedAt: 10 });
  expect(a.body).toEqual(suspected);
});

test("latestCause and causesFor go by todo when given, else by order", () => {
  const led = mem();
  led.recordCause(cause({ todoId: 7 }), 10);
  const second = led.recordCause(cause({ todoId: 7, orderId: "o2" }), 11);
  const other = led.recordCause(cause({ orderId: "o9" }), 12);
  expect(led.latestCause({ todoId: 7, orderId: "zzz" })?.id).toBe(second.id);
  expect(led.latestCause({ orderId: "o9" })?.id).toBe(other.id);
  expect(led.latestCause({ orderId: "none" })).toBeUndefined();
  expect(led.causesFor({ todoId: 7, orderId: "zzz" }).map((x) => x.revision)).toEqual([1, 2]);
  expect(led.causeById(second.id)?.revision).toBe(2);
  expect(led.causeById(999)).toBeUndefined();
});

test("hasSuspectedCause is false for a lone no_defect row; markCauseSupported true once", () => {
  const led = mem();
  const nd = led.recordCause(cause({ kind: "no_defect", body: noDefect, file: undefined, line: undefined }), 1);
  expect(nd.status).toBe("no_defect");
  expect(led.hasSuspectedCause({ orderId: "o1" })).toBe(false);
  expect(led.markCauseSupported(nd.id, 5, 2)).toBe(false);
  const s = led.recordCause(cause({ orderId: "o1" }), 3);
  expect(led.hasSuspectedCause({ orderId: "o1" })).toBe(true);
  expect(led.markCauseSupported(s.id, 5, 4)).toBe(true);
  expect(led.markCauseSupported(s.id, 5, 5)).toBe(false);
  expect(led.causeById(s.id)).toMatchObject({ status: "supported", supportedAt: 4, supportedBy: 5 });
  expect(led.hasSuspectedCause({ orderId: "o1" })).toBe(true);
});

test("a cause row with a body that does not parse is skipped by every reader", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-w2-"));
  const path = join(dir, "l.db");
  const led = openLedger(path);
  const good = led.recordCause(cause(), 1);
  const bad = led.recordCause(cause(), 2);
  const raw = new Database(path);
  raw.run(`UPDATE causes SET body = '{not json' WHERE id = ?`, [bad.id]);
  raw.close();
  expect(led.causeById(bad.id)).toBeUndefined();
  expect(led.latestCause({ orderId: "o1" })?.id).toBe(good.id);
  expect(led.causesFor({ orderId: "o1" }).map((c) => c.id)).toEqual([good.id]);
});

// ---- F.3 incidents ----
test("two upserts of one fingerprint give one row; counts refresh, first_seen is the minimum, state is kept", () => {
  const led = mem();
  const first = led.upsertIncidentFromSource(issue(), 1000);
  expect(first.created).toBe(true);
  expect(first.row).toMatchObject({ state: "open", openedAt: 1000, events: 3, firstSeen: 100, lastSeen: 200 });
  led.updateIncident(first.row.id, { state: "deployed", fixSha: "abc" }, 1500);
  const second = led.upsertIncidentFromSource(issue({ count: 9, title: "boom2", firstSeen: 150, lastSeen: 300, users: 4 }), 2000);
  expect(second.created).toBe(false);
  expect(second.row).toMatchObject({
    id: first.row.id, events: 9, title: "boom2", firstSeen: 100, lastSeen: 300, users: 4, state: "deployed", fixSha: "abc", updatedAt: 2000,
  });
  expect(led.listIncidents({ limit: 10 })).toHaveLength(1);
  const earlier = led.upsertIncidentFromSource(issue({ firstSeen: 50, lastSeen: 10 }), 2100);
  expect(earlier.row).toMatchObject({ firstSeen: 50, lastSeen: 300 });
});

test("incidentById, incidentByFingerprint, listIncidents filter and order", () => {
  const led = mem();
  const a = led.upsertIncidentFromSource(issue({ fingerprint: "a" }), 10).row;
  const b = led.upsertIncidentFromSource(issue({ fingerprint: "b", project: "q" }), 20).row;
  led.updateIncident(a.id, { state: "resolved" }, 30);
  expect(led.incidentById(a.id)?.fingerprint).toBe("a");
  expect(led.incidentByFingerprint("q", "b")?.id).toBe(b.id);
  expect(led.incidentByFingerprint("p", "b")).toBeUndefined();
  expect(led.listIncidents({ limit: 10 }).map((r) => r.fingerprint)).toEqual(["a", "b"]);
  expect(led.listIncidents({ states: ["open"], limit: 10 }).map((r) => r.fingerprint)).toEqual(["b"]);
  expect(led.listIncidents({ project: "p", limit: 10 }).map((r) => r.fingerprint)).toEqual(["a"]);
  expect(led.listIncidents({ limit: 1 })).toHaveLength(1);
});

// W7 (ledger v22) feeds incident changes of the why (fix, cause, reopen count, ...): one row per watched change.
test("updateIncident writes NULL for an undefined key; a watched change adds one history_feed row, an unwatched one none", () => {
  const led = mem();
  const r = led.upsertIncidentFromSource(issue({ url: "http://x", traceId: "t1" }), 10).row;
  led.updateIncident(r.id, { fixSha: "abc", causeId: 3 }, 20);
  const feedBefore = led.historyFeed(0, 1000).length;
  led.updateIncident(r.id, { fixSha: undefined, reopenedCount: 2 }, 30);
  const row = led.incidentById(r.id)!;
  expect(row.fixSha).toBeUndefined();
  expect(row.causeId).toBe(3);
  expect(row.reopenedCount).toBe(2);
  expect(row.updatedAt).toBe(30);
  expect(row.url).toBe("http://x");
  expect(led.historyFeed(0, 1000).length).toBe(feedBefore + 1);
  led.updateIncident(r.id, { sweepAttempts: 4 }, 40);
  expect(led.historyFeed(0, 1000).length).toBe(feedBefore + 1);
});

test("todos carry incidentId; todosForIncident lists them", () => {
  const led = mem();
  const inc = led.upsertIncidentFromSource(issue(), 10).row;
  const t1 = todo(led, { incidentId: inc.id });
  const t2 = todo(led);
  expect(t1.incidentId).toBe(inc.id);
  expect(t2.incidentId).toBeUndefined();
  expect(led.todoById(t1.id)?.incidentId).toBe(inc.id);
  expect(led.todosForIncident(inc.id).map((t) => t.id)).toEqual([t1.id]);
  expect(led.incidentTodosMadeSince("p", 0)).toBe(1);
  expect(led.incidentTodosMadeSince("p", t1.createdAt + 1)).toBe(0);
  expect(led.incidentTodosMadeSince("other", 0)).toBe(0);
});

test("incidentFixFacts picks the newest ready order across two todos and reads test path and cause id", () => {
  const led = mem();
  const inc = led.upsertIncidentFromSource(issue(), 10).row;
  const t1 = todo(led, { incidentId: inc.id });
  const t2 = todo(led, { incidentId: inc.id });
  expect(led.incidentFixFacts(inc.id)).toBeUndefined();
  const mk = (id: string, todoId: number, at: number, verdict: "ready" | "failed", sha: string, vid?: number) => {
    order(led, id, "/f", at);
    led.setOrderStart(id, { todoId });
    led.recordOutcome(id, "done", "s", at);
    led.setOrderEnd(id, { verdict, headSha: sha, ...(vid ? { verificationId: vid } : {}) });
  };
  const vid = led.recordVerification({
    orderId: "o1", folder: "/f", project: "p", trigger: "settle", workKind: "bug", required: [], headSha: "h1", envId: "e",
    result: "pass", reason: "ok", findings: [], startedAt: 1, endedAt: 2,
    evidence: [
      { kind: "reproduction", name: "reproduced", source: "engine", ok: true, ref: "tests/a.test.ts,tests/b.test.ts" },
      { kind: "cause", name: "cause", source: "engine", ok: true, ref: "cause:42" },
    ],
  });
  mk("o1", t1.id, 100, "ready", "h1", vid);
  mk("o2", t2.id, 300, "failed", "h2");
  mk("o3", t2.id, 200, "ready", "h3");
  expect(led.incidentFixFacts(inc.id)).toEqual({ orderId: "o3", headSha: "h3", at: 200 });
  mk("o4", t1.id, 250, "ready", "h4", vid);
  expect(led.incidentFixFacts(inc.id)).toEqual({
    orderId: "o4", headSha: "h4", at: 250, verificationId: vid, testPath: "tests/a.test.ts", causeId: 42,
  });
});

test("incidentsOpenedInWindow respects since, until and project", () => {
  const led = mem();
  led.upsertIncidentFromSource(issue({ fingerprint: "a" }), 10);
  led.upsertIncidentFromSource(issue({ fingerprint: "b" }), 20);
  led.upsertIncidentFromSource(issue({ fingerprint: "c" }), 30);
  led.upsertIncidentFromSource(issue({ fingerprint: "d", project: "q" }), 25);
  expect(led.incidentsOpenedInWindow("p", 15, 30)).toBe(1);
  expect(led.incidentsOpenedInWindow("p", 0, 100)).toBe(3);
});

// ---- F.4 loop runs, state ----
const run = (over = {}) => ({ loop: "l", folder: "/f", how: "manual" as const, mode: "worker" as const, observe: false, startedAt: 1000, gate: "none" as const, ...over });

test("loopDaySpend counts a manual fire, skips gated and yesterday; sums tokens", () => {
  const led = mem();
  const tok = { input: 10, output: 5, cacheRead: 1, cacheCreation: 2 };
  const a = led.startLoopRun(run({ startedAt: 1000 }));
  led.endLoopRun(a, { endedAt: 1100, outcome: "goal-met", tokens: tok, iterations: 2, costUsd: 0.5 });
  const g = led.startLoopRun(run({ startedAt: 1200, how: "scheduled", gate: "skip" }));
  led.endLoopRun(g, { endedAt: 1201, outcome: "gated", gate: "skip", gateDetail: "no" });
  const y = led.startLoopRun(run({ startedAt: 10 }));
  led.endLoopRun(y, { endedAt: 20, outcome: "done", tokens: tok });
  const c = led.startLoopRun(run({ startedAt: 1300 })); // still running, no outcome yet
  expect(c).toBeGreaterThan(0);
  expect(led.loopDaySpend("l", 500)).toEqual({ fires: 2, tokens: 18 });
  expect(led.loopDaySpend("other", 500)).toEqual({ fires: 0, tokens: 0 });
  const last = led.lastLoopRun("l")!;
  expect(last.id).toBe(c);
  expect(led.lastLoopRun("none")).toBeUndefined();
  expect(led.loopRunsInWindow("/f", 1000, 1250, 10).map((r) => r.id)).toEqual([a, g]);
  const done = led.loopRunsInWindow("/f", 0, 5000, 10).find((r) => r.id === a)!;
  expect(done).toMatchObject({ outcome: "goal-met", iterations: 2, totalTokens: 18, costUsd: 0.5, tokens: tok, how: "manual", observe: false });
});

test("capped and gate-error rows are not fires", () => {
  const led = mem();
  for (const [i, o] of (["capped", "gate-error", "error"] as const).entries()) {
    const id = led.startLoopRun(run({ startedAt: 1000 + i }));
    led.endLoopRun(id, { endedAt: 1100, outcome: o });
  }
  expect(led.loopDaySpend("l", 0).fires).toBe(1);
});

test("pruneLoopRuns deletes only older rows", () => {
  const led = mem();
  led.startLoopRun(run({ startedAt: 10 }));
  led.startLoopRun(run({ startedAt: 20 }));
  led.startLoopRun(run({ startedAt: 30 }));
  expect(led.pruneLoopRuns(25)).toBe(2);
  expect(led.loopRunsInWindow("/f", 0, 100, 10)).toHaveLength(1);
});

test("deleting a custom loop def keeps its runs", () => {
  const led = mem();
  led.saveLoopDef("l", "{}");
  led.startLoopRun(run());
  led.setObserve("l", true);
  led.deleteLoopDef("l");
  expect(led.loopRunsInWindow("/f", 0, 5000, 10)).toHaveLength(1);
});

test("loop state round-trips", () => {
  const led = mem();
  expect(led.getObserve("l")).toBeUndefined();
  expect(led.quietRuns("l")).toBe(0);
  expect(led.noticeDay("l", "cap")).toBeUndefined();
  led.setObserve("l", true);
  led.setQuietRuns("l", 3);
  led.setNoticeDay("l", "cap", "2026-11-06");
  led.setNoticeDay("l", "gate", "2026-11-05");
  expect([led.getObserve("l"), led.quietRuns("l"), led.noticeDay("l", "cap"), led.noticeDay("l", "gate")]).toEqual([
    true, 3, "2026-11-06", "2026-11-05",
  ]);
  led.setObserve("l", false);
  expect(led.getObserve("l")).toBe(false);
  led.setEnabled("l", true);
  expect(led.quietRuns("l")).toBe(3);
});

// ---- F.5 deploys and windows ----
test("deployHistory is newest first and filters by project", () => {
  const led = mem();
  led.recordDeploySeen("p", "/f", undefined, "s1", 10, "main");
  led.recordDeploySeen("q", "/g", "x", "y", 15);
  led.recordDeploySeen("p", "/f", "s1", "s2", 20);
  expect(DEPLOY_SEEN).toBe("deploy_seen");
  expect(led.deployHistory("p", 10)).toEqual([{ from: "s1", to: "s2", at: 20 }, { to: "s1", at: 10 }]);
  expect(led.deployHistory("p", 1)).toHaveLength(1);
});

test("eventsInWindow respects kinds, folder, project, since, until, limit", () => {
  const led = mem();
  led.recordEvent("a", { folder: "/f", at: 10, data: { project: "p" } });
  led.recordEvent("b", { folder: "/f", at: 20, data: { project: "p" } });
  led.recordEvent("c", { folder: "/f", at: 30 });
  led.recordEvent("a", { folder: "/g", at: 40, data: { project: "q" } });
  const kinds = ["a", "b"];
  expect(led.eventsInWindow({ kinds, since: 0, until: 100, limit: 10 }).map((e) => e.at)).toEqual([10, 20, 40]);
  expect(led.eventsInWindow({ kinds, since: 15, until: 40, limit: 10 }).map((e) => e.at)).toEqual([20]);
  expect(led.eventsInWindow({ kinds, folder: "/f", since: 0, until: 100, limit: 10 })).toHaveLength(2);
  expect(led.eventsInWindow({ kinds, project: "q", since: 0, until: 100, limit: 10 })).toHaveLength(1);
  expect(led.eventsInWindow({ kinds, since: 0, until: 100, limit: 2 })).toHaveLength(2);
  expect(led.eventsInWindow({ kinds: [], since: 0, until: 100, limit: 2 })).toEqual([]);
});

test("toolActionsInWindow, ordersInWindow, autoApprovalsInWindow respect since, until, limit", () => {
  const led = mem();
  for (const [i, id] of ["o1", "o2", "o3"].entries()) {
    order(led, id, "/f", 10 * (i + 1));
    led.recordToolAction({ orderId: id, folder: "/f", tool: "Bash", label: "ls", verdict: i === 2 ? "deny" : "allow", at: 10 * (i + 1) });
  }
  order(led, "o4", "/g", 15);
  led.recordToolAction({ orderId: "o4", folder: "/g", tool: "Bash", label: "x", verdict: "allow", at: 15 });
  led.recordOutcome("o1", "done", "s", 11);
  led.setOrderEnd("o1", { verdict: "ready", headSha: "h" });
  expect(led.toolActionsInWindow("/f", 0, 100, ["allow"], 10).map((a) => a.orderId)).toEqual(["o1", "o2"]);
  expect(led.toolActionsInWindow("/f", 15, 30, ["allow", "deny"], 10).map((a) => a.orderId)).toEqual(["o2"]);
  expect(led.toolActionsInWindow("/f", 0, 100, ["allow", "deny"], 2)).toHaveLength(2);
  expect(led.toolActionsInWindow("/f", 0, 100, [], 10)).toEqual([]);
  expect(led.ordersInWindow("/f", 0, 100, 10).map((o) => o.id)).toEqual(["o1", "o2", "o3"]);
  expect(led.ordersInWindow("/f", 0, 100, 10)[0]).toEqual({ id: "o1", createdAt: 10, verdict: "ready", headSha: "h" });
  expect(led.ordersInWindow("/f", 15, 30, 10).map((o) => o.id)).toEqual(["o2"]);
  expect(led.ordersInWindow("/f", 0, 100, 1)).toHaveLength(1);
  led.recordAutoApproval("o1", "r1");
  led.recordAutoApproval("o4", "r4");
  expect(led.autoApprovalsInWindow("/f", 0, 1e15, 10).map((a) => a.orderId)).toEqual(["o1"]);
  expect(led.autoApprovalsInWindow("/f", 0, 1e15, 10)[0]).toMatchObject({ reason: "r1" });
  expect(led.autoApprovalsInWindow("/f", 0, 1, 10)).toEqual([]);
});

test("eventsInWindow newestFirst keeps the newest rows under the limit", () => {
  const led = openLedger(":memory:");
  for (let i = 1; i <= 5; i++) led.recordEvent("engine_fault", { at: i * 10, data: { component: "c", message: String(i) } });
  const oldest = led.eventsInWindow({ kinds: ["engine_fault"], since: 0, until: 1000, limit: 2 });
  expect(oldest.map((e) => e.at)).toEqual([10, 20]);
  const newest = led.eventsInWindow({ kinds: ["engine_fault"], since: 0, until: 1000, limit: 2, newestFirst: true });
  expect(newest.map((e) => e.at)).toEqual([50, 40]);
});
