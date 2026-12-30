import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { commandTiming, timingArgs } from "../tools/command-timing";

let dir: string;
let path: string;
let ledger: Ledger;
const span = { since: 100, until: 1000 };
const folder = "/private/alpha";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "command-timing-"));
  path = join(dir, "ledger.db");
  ledger = openLedger(path);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function order(id: string, createdAt = 100, where = folder, source: "neo" | "customer" = "neo") {
  ledger.recordOrder({ id, source, folder: where, createdAt, task: "private task", chatId: 7 });
}
function event(orderId: string, kind: string, at: number, data: Record<string, unknown> = {}, where = folder) {
  ledger.recordEvent(kind, { orderId, folder: where, at, data });
}

test("the first launch separates preparation, SDK init, first text and tool without leaking ledger fields", () => {
  order("private-order");
  order("no-start", 999);
  order("excluded", 1000);
  order("other", 110, "/private/beta");
  order("customer", 100, folder, "customer");
  event("customer", "session_start", 113);
  event("private-order", "dispatch_start", 141, { preparationMs: 120, indexWaitMs: 15, contextGateMs: 0, contextPackMs: 24 });
  event("private-order", "session_start", 154, { provider: "codex", resume: true });
  event("private-order", "worker_startup", 167, { phase: "ready" });
  event("private-order", "worker_startup", 181, { phase: "tool", command: "private" });
  event("private-order", "worker_startup", 230, { phase: "text" });
  event("private-order", "worker_startup", 231, { phase: "tool" });
  const db = new Database(path);
  db.query("UPDATE orders SET todo_id=46 WHERE id=?").run("private-order");
  db.close();
  const report = commandTiming(path, { ...span, project: "alpha" });
  expect(report.orders).toEqual({ created: 2, withoutStart: 1, additionalStarts: 0 });
  expect(report.launches).toHaveLength(1);
  expect(report.launches[0]).toMatchObject({
    lane: "queued", sdk: "codex", mode: "resume", starts: 1,
    orderToSession: { count: 1, p50Ms: 54 }, dispatchToSession: { p50Ms: 13 },
    preparation: { p50Ms: 120 }, indexWait: { p50Ms: 15 }, contextGate: { p50Ms: 0 }, contextPack: { p50Ms: 24 },
    sessionToReady: { count: 1, p50Ms: 13 }, sessionToTool: { count: 1, p50Ms: 27 },
    sessionToText: { p50Ms: 76 }, sessionToActivity: { p50Ms: 27 }, sessionToContext: { count: 0 },
  });
  expect(JSON.stringify(report)).not.toMatch(/private|alpha|beta|customer/);
  expect(commandTiming(path, span).orders.created).toBe(3);
});

test("separate an old handoff wait and a required transition from the later context gate", () => {
  for (const id of ["waiting", "transfer", "legacy", "broken"]) {
    order(id);
    const data = id === "transfer" ? { transitionHandoffMs: 54_821 }
      : id === "waiting" ? { priorHandoffMs: 1_230 }
      : id === "broken" ? { priorHandoffMs: "123", transitionHandoffMs: -1 } : {};
    event(id, "dispatch_start", 111, { contextGateMs: 0, ...data });
    event(id, "session_start", 112);
  }
  expect(commandTiming(path, span).launches[0]).toMatchObject({
    starts: 4, priorHandoff: { count: 1, p50Ms: 1_230 },
    transitionHandoff: { count: 1, p50Ms: 54_821 }, contextGate: { count: 4, p50Ms: 0 },
  });
});

test("old data, a stale resume and timestamp ties never invent first activity or mix starts", () => {
  for (const [i, offset] of [1, 2, 4, 20].entries()) {
    order(String(i));
    event(String(i), "session_start", 100 + offset, { resume: false });
  }
  event("0", "worker_context_launch", 107, { sdkSessionId: "private" });
  event("1", "worker_startup", 102, { phase: "text" });
  event("2", "worker_startup", 103, { phase: "tool" });
  event("2", "worker_startup", 104, { phase: "private" });
  event("2", "session_start", 104, { resume: true });
  event("2", "worker_startup", 104, { phase: "tool" });
  event("3", "worker_startup", 1000, { phase: "tool" });
  const db = new Database(path);
  db.run("INSERT INTO events(kind,at,order_id,data) VALUES ('worker_startup',105,'2','broken')");
  db.close();
  const report = commandTiming(path, span);
  expect(report.orders).toEqual({ created: 4, withoutStart: 0, additionalStarts: 1 });
  expect(report.launches[0]).toMatchObject({
    lane: "direct", sdk: "claude", mode: "fresh", starts: 4,
    orderToSession: { count: 4, p50Ms: 2, p95Ms: 20, p99Ms: 20, maxMs: 20 },
    sessionToContext: { count: 1, p50Ms: 6 }, sessionToReady: { count: 0 },
    sessionToTool: { count: 0 }, sessionToActivity: { count: 1, p50Ms: 0 },
  });
});

test("queue timing distinguishes a tool approval from an unfinished background task", () => {
  for (const reason of ["tool_approval", "background_task", "private-message"]) {
    const { id } = ledger.addTodo({ folder, project: "alpha", brief: "private", workClass: "interactive", createdBy: "operator" }, 121);
    ledger.recordEvent("todo_wait", { at: 124, data: { id, reason, text: "private" } });
  }
  const report = commandTiming(path, span);
  expect(report.queue.firstWait).toEqual({ tool_approval: 1, background_task: 1, other: 1 });
  expect(JSON.stringify(report.queue)).not.toContain("private");
});

test("queue counts only the first start of in-window todos and shows pending and repeated claims", () => {
  const todo = (project: string, at: number) => ledger.addTodo({
    folder: "/private/" + project, project, brief: "private", workClass: "interactive", createdBy: "operator",
  }, at).id;
  const one = todo("alpha", 115);
  const two = todo("alpha", 161);
  const before = todo("alpha", 99);
  const other = todo("beta", 161);
  const phase = (todoId: number, phase: string, at: number) =>
    ledger.recordEvent("queue_timing", { at, data: { v: 1, todoId, phase } });
  phase(one, "claimed", 118);
  phase(one, "claimed", 138);
  ledger.recordEvent("todo_wait", { at: 124, data: { id: one, reason: "exclusive_run" } });
  ledger.recordEvent("todo_wait", { at: 135, data: { id: one, reason: "host_capacity" } });
  phase(one, "started", 156);
  phase(one, "claimed", 160);
  phase(one, "started", 163);
  phase(two, "claimed", 165);
  ledger.recordEvent("todo_wait", { at: 167, data: { id: two, reason: "private" } });
  phase(two, "started", 1000);
  phase(before, "started", 189);
  phase(other, "started", 191);
  const report = commandTiming(path, { ...span, project: "alpha" });
  expect(report.queue).toMatchObject({
    created: 2, withoutStart: 1, additionalStarts: 1, claimsBeforeStart: 3, repeatedClaimsBeforeStart: 1,
    queuedToStart: { count: 1, p50Ms: 41 }, queuedToClaim: { count: 2, p50Ms: 3 }, claimToStart: { count: 1, p50Ms: 38 },
    firstWait: { exclusive_run: 1, other: 1 },
  });
  expect(report.queue.firstWait).not.toHaveProperty("host_capacity");
  expect(JSON.stringify(report.queue)).not.toContain("private");
  expect(commandTiming(path, span).queue.queuedToStart.count).toBe(2);
});

test("forward acceptance and follow-up wait have distinct clocks, with fixed labels and missing samples", () => {
  event("old", "project_message", 101, { outcome: "steered", deliveryMs: 2, midTurn: true, held: "approval" });
  event("old", "project_message", 101, { outcome: "steered", deliveryMs: 3, midTurn: false });
  event("old", "project_message", 101, { outcome: "resumed" });
  event("old", "project_message", 101, { outcome: "joined", deliveryMs: 10 });
  event("old", "project_message", 101, { outcome: "private", deliveryMs: 4 });
  event("old", "worker_followup", 101, { provider: "claude", priority: "next", waitMs: 5 });
  event("old", "worker_followup", 101, { provider: "codex", priority: "turn", waitMs: 200 });
  event("old", "worker_followup", 101, { provider: "codex", priority: "turn", waitMs: -10 });
  event("old", "worker_followup", 101, { provider: "codex", priority: "turn", waitMs: 900 }, "/private/malalpha");
  const report = commandTiming(path, { ...span, project: "alpha" });
  expect(report.forwarding).toMatchObject({
    accepted: 4, heldForApproval: 1, missingTiming: 1, midTurn: { p50Ms: 2 }, afterTurn: { p50Ms: 3 },
    resumed: { count: 0 }, joined: { count: 1, p50Ms: 10 },
  });
  expect(report.followups).toMatchObject({ claudeNext: { count: 1, p50Ms: 5 }, claudeLater: { count: 0 }, codexTurn: { count: 1, p50Ms: 200 } });
  expect(JSON.stringify(report)).not.toContain("private");
});

test("approval timeouts use their own clock and never assign the wait to a forwarded message", () => {
  event("older", "approval_timeout", 99, { waitedMs: 99 });
  event("older", "project_message", 100, { outcome: "steered", deliveryMs: 20, midTurn: true });
  event("older", "approval_timeout", 101, { waitedMs: 7_200_004, reason: "private command" });
  event("other", "approval_timeout", 102, { waitedMs: 82 }, "/private/malalpha");
  event("older", "approval_timeout", 103, { waitedMs: "123" });
  event("older", "approval_timeout", 104, { waitedMs: -1 });
  event("older", "approval_timeout", 105);
  event("older", "approval_timeout", 106, { waitedMs: true });
  event("older", "approval_timeout", 1000, { waitedMs: 30 });
  const report = commandTiming(path, { ...span, project: "alpha" });
  expect(report.approvalTimeouts).toMatchObject({
    recorded: 5, missingTiming: 4, waited: { count: 1, p50Ms: 7_200_004, maxMs: 7_200_004 },
  });
  expect(report.forwarding).toMatchObject({ accepted: 1, heldForApproval: 0, midTurn: { p50Ms: 20 } });
  expect(JSON.stringify(report)).not.toContain("private");
  expect(commandTiming(path, span).approvalTimeouts.recorded).toBe(6);
});

test("read only even for missing and older files, with explicit UTC window and project validation", () => {
  const missing = join(dir, "missing");
  expect(() => commandTiming(missing, span)).toThrow();
  expect(existsSync(missing)).toBe(false);
  const old = join(dir, "old");
  const db = new Database(old, { create: true });
  db.run("PRAGMA user_version=1");
  db.close();
  const original = readFileSync(old);
  expect(() => commandTiming(old, span)).toThrow();
  expect(readFileSync(old)).toEqual(original);
  expect(timingArgs(["--since", "2026-12-01", "--until", "2026-12-02T03:00:00Z", "--project", "test-1"])).toMatchObject({
    since: Date.parse("2026-12-01T00:00:00Z"), until: Date.parse("2026-12-02T03:00:00Z"), project: "test-1",
  });
  for (const args of [["--since", "bad"], ["--until", "2026-11-31"], ["--project", "../other"], ["--oops"], ["--since", "2026-01-02", "--until", "2026-01-01"]]) {
    expect(() => timingArgs(args)).toThrow();
  }
});
