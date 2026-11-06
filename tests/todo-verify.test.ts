// WCCA W1 T22 (ADR-0085): the todo end in enforce mode. A todo end carrying a `verdict` is decided by
// `todoEndFor`; one without is today's rule (the rest of the todo suites cover that).
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, type TodoRow } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { DispatchDeps, TodoEnd } from "../src/engine/dispatch";
import type { RunResult } from "../src/engine/session-runner";
import { createTodoQueue } from "../src/engine/todo-queue";
import type { AcceptanceItem } from "../src/engine/acceptance";
import type { TodoVerdictEnd } from "../src/engine/verdict";

const HUMAN: AcceptanceItem = { id: "a1", text: "the login page looks right", kind: "required-human" };
const INFO: AcceptanceItem = { id: "i1", text: "mention in the changelog", kind: "info" };

function setup() {
  const root = mkdtempSync(join(tmpdir(), "neo-tverify-"));
  mkdirSync(join(root, "alpha"));
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const replies: string[] = [];
  const deps: DispatchDeps = {
    ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text),
    askApproval: async () => "deny",
    workRoot: root,
  };
  const runs: Array<(r: RunResult) => void> = [];
  const start = () => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push(finish);
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const doneTodos: number[] = [];
  const queue = createTodoQueue({
    ledger, registry, onFailure: () => "continue", retryBackoffMs: () => [60_000],
    uncommitted: () => undefined,
    onDone: (t) => void doneTodos.push(t.id),
    dispatchOpts: { start: start as never, now: () => 1_000 },
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const folder = join(root, "alpha");
  /** Submit a brief and return the (running) todo. */
  const add = async (brief: string, extra: { acceptance?: AcceptanceItem[] } = {}): Promise<TodoRow> => {
    await queue.submit({ project: "alpha", brief, workClass: "interactive", ...extra }, deps, 1);
    const all = ledger.listTodos({ folder, limit: 50 });
    return all.find((t) => t.brief === brief)!;
  };
  const end = async (t: TodoRow, v: Partial<TodoEnd> & { verdict?: TodoVerdictEnd }) => {
    const row = ledger.todoById(t.id)!;
    // dispatch removes the run's session before it reports the end
    const live = registry.findByFolder(row.folder);
    if (live) registry.remove(live.id);
    await queue._finishForTest({ orderId: row.orderId!, ok: true, summary: "worker summary", ...v });
    return ledger.todoById(t.id)!;
  };
  const items = (kind?: string) => ledger.attentionRows("alpha", "verify").filter((r) => !kind || r.kind === kind);
  return { ledger, registry, queue, folder, replies, add, end, items, doneTodos, runs };
}

const ready: TodoVerdictEnd = { verdict: "ready", reason: "3 checks passed at abc1234", claim: "ready" };

test("ready + acceptance complete -> done, onDone called (1.9.4: info never holds)", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [INFO] });
  const r = await s.end(t, { verdict: ready });
  expect(r.status).toBe("done");
  expect(s.doneTodos).toEqual([t.id]);
  expect(s.items()).toHaveLength(0);
});

test("ready + unmet required-human -> awaiting-acceptance + one acceptance item (1.9.3)", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN, INFO] });
  const r = await s.end(t, { verdict: ready });
  expect(r.status).toBe("awaiting-acceptance");
  expect(s.doneTodos).toEqual([]);
  const it = s.items("acceptance");
  expect(it).toHaveLength(1);
  expect(it[0]!.key).toBe(`todo:${t.id}`);
  expect(it[0]!.severity).toBe("high");
});

test("accept -> done with operator passes, onDone, item resolved, event (1.9.3)", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN] });
  await s.end(t, { verdict: ready });
  const text = await s.queue.acceptTodo(t.id, 5_000);
  const r = s.ledger.todoById(t.id)!;
  expect(text).toContain(`#${t.id}`);
  expect(r.status).toBe("done");
  expect(r.passes.a1).toEqual({ by: "operator", at: 5_000 });
  expect(s.doneTodos).toEqual([t.id]);
  expect(s.items("acceptance")[0]!.resolvedAt).toBeDefined();
  expect(s.ledger.listEvents({ kind: "acceptance_accepted" })).toHaveLength(1);
  // not awaiting any more: a second accept is refused
  expect(await s.queue.acceptTodo(t.id, 6_000)).toContain("not waiting");
  expect(s.doneTodos).toEqual([t.id]);
});

test("reject -> failed acceptance_rejected, item resolved, event, no onDone (1.9.3)", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN] });
  await s.end(t, { verdict: ready });
  await s.queue.rejectTodo(t.id, 5_000);
  const r = s.ledger.todoById(t.id)!;
  expect(r.status).toBe("failed");
  expect(r.failure).toBe("acceptance_rejected");
  expect(s.doneTodos).toEqual([]);
  expect(s.items("acceptance")[0]!.resolvedAt).toBeDefined();
  expect(s.ledger.listEvents({ kind: "acceptance_rejected" })).toHaveLength(1);
});

test("awaiting-acceptance is not busy: the next todo starts, and it is never pruned (1.9.6)", async () => {
  const s = setup();
  const t = await s.add("first", { acceptance: [HUMAN] });
  const t2 = await s.add("second");
  expect(s.ledger.todoById(t2.id)!.status).toBe("queued");
  await s.end(t, { verdict: ready });
  expect(s.ledger.todoById(t2.id)!.status).toBe("running");
  expect(s.ledger.todoById(t.id)!.status).toBe("awaiting-acceptance");
  // pruning (run on every done todo) keeps only done/cancelled rows, so the awaiting one stays
  const t3 = s.ledger.todoById(t2.id)!;
  await s.end(t3, {});
  expect(s.ledger.todoById(t.id)!.status).toBe("awaiting-acceptance");
});

test("no_change_needed -> done and the result says so", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { verdict: { verdict: "no_change_needed", reason: "the reviewer agrees no change was needed" }, summary: "nothing to do" });
  expect(r.status).toBe("done");
  expect(r.result).toContain("no change needed");
});

test("unreported -> failed verdict:unreported, no item (1.3.2)", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { verdict: { verdict: "unreported", reason: "no report" } });
  expect(r.status).toBe("failed");
  expect(r.failure).toBe("verdict:unreported");
  expect(s.items()).toHaveLength(0);
  expect(s.doneTodos).toEqual([]);
});

test("a failed claim -> failed verdict:failed", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { verdict: { verdict: "failed", reason: "tests fail" } });
  expect(r.failure).toBe("verdict:failed");
});

test("stall (transient) with a verdict keeps the failure and goes to retry (1.3.7)", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { ok: false, failure: "stall", verdict: { verdict: "unreported", reason: "the run ended early: stall" } });
  expect(r.status).toBe("retry");
  expect(r.failure).toBe("stall");
});

test("blocked + unavailable -> failed verify_unavailable + a verify_unavailable item (1.4.7)", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { verdict: { verdict: "blocked", reason: "worktree failed", unavailable: true } });
  expect(r.status).toBe("failed");
  expect(r.failure).toBe("verify_unavailable");
  expect(s.items("verify_unavailable")).toHaveLength(1);
  expect(s.items("verify_unavailable")[0]!.key).toBe(`todo:${t.id}`);
});

test("stale -> failed verdict:stale + a verdict_stale item", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { verdict: { verdict: "stale", reason: "HEAD moved" } });
  expect(r.failure).toBe("verdict:stale");
  expect(s.items("verdict_stale")).toHaveLength(1);
});

test("no verdict on the end: today's rule (off/observe)", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN] });
  const r = await s.end(t, {});
  expect(r.status).toBe("done");
  expect(s.items()).toHaveLength(0);
  const t2 = await s.add("again");
  const r2 = await s.end(t2, { ok: false, failure: "task_failed", summary: "bad" });
  expect(r2.status).toBe("failed");
  expect(r2.failure).toBe("task_failed");
});

test("applyVerdict moves a failed todo to done / awaiting and resolves its old item", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN] });
  await s.end(t, { verdict: { verdict: "blocked", reason: "x", unavailable: true } });
  expect(s.items("verify_unavailable")[0]!.resolvedAt).toBeUndefined();
  await s.queue.applyVerdict(t.id, ready);
  const r = s.ledger.todoById(t.id)!;
  expect(r.status).toBe("awaiting-acceptance");
  expect(s.items("verify_unavailable")[0]!.resolvedAt).toBeDefined();
  expect(s.items("acceptance")).toHaveLength(1);
  // a todo that is not failed / awaiting is refused
  const t2 = await s.add("other");
  expect(await s.queue.applyVerdict(t2.id, ready)).toContain("not");
});

test("boot: verify_started with no dispatch_end, enforce -> failed verify_unavailable + item, not retry (1.4.10)", async () => {
  const s = setup();
  const t = await s.add("do it");
  const row = s.ledger.todoById(t.id)!;
  s.ledger.setOrderStart(row.orderId!, { verifyMode: "enforce" });
  s.ledger.recordEvent("verify_started", { orderId: row.orderId!, folder: s.folder, data: { headSha: "abc" } });
  s.queue.recover({ now: 9_000, lastCommit: () => undefined });
  const r = s.ledger.todoById(t.id)!;
  expect(r.status).toBe("failed");
  expect(r.failure).toBe("verify_unavailable");
  expect(s.items("verify_unavailable")).toHaveLength(1);
});

test("boot: without verify_started, or in observe, or after dispatch_end, today's restart retry", async () => {
  const s = setup();
  const a = await s.add("a");
  const rowA = s.ledger.todoById(a.id)!;
  s.queue.recover({ now: 9_000, lastCommit: () => undefined });
  expect(s.ledger.todoById(a.id)!.status).toBe("retry");
  expect(s.ledger.todoById(a.id)!.failure).toBe("restart");
  void rowA;
  const s2 = setup();
  const b = await s2.add("b");
  const rowB = s2.ledger.todoById(b.id)!;
  s2.ledger.setOrderStart(rowB.orderId!, { verifyMode: "observe" });
  s2.ledger.recordEvent("verify_started", { orderId: rowB.orderId!, folder: s2.folder, data: {} });
  s2.queue.recover({ now: 9_000, lastCommit: () => undefined });
  expect(s2.ledger.todoById(b.id)!.status).toBe("retry");
  const s3 = setup();
  const c = await s3.add("c");
  const rowC = s3.ledger.todoById(c.id)!;
  s3.ledger.setOrderStart(rowC.orderId!, { verifyMode: "enforce" });
  s3.ledger.recordEvent("verify_started", { orderId: rowC.orderId!, folder: s3.folder, data: {} });
  s3.ledger.recordEvent("dispatch_end", { orderId: rowC.orderId!, folder: s3.folder, data: {} });
  s3.queue.recover({ now: 9_000, lastCommit: () => undefined });
  expect(s3.ledger.todoById(c.id)!.status).toBe("retry");
});

// ── WCCA W1 T23: the Telegram /todo list shows a todo that waits for your check ─────────────────────
test("/todo list shows '✋ waiting for your check' for an awaiting todo, in the all-projects list too", async () => {
  const s = setup();
  const t = await s.add("do it", { acceptance: [HUMAN] });
  await s.end(t, { verdict: ready });
  expect(s.queue.list()).toContain(`✋ #${t.id}`);
  expect(s.queue.list()).toContain("waiting for your check");
  expect(s.queue.list("alpha")).toContain(`✋ #${t.id}`);
  await s.queue.acceptTodo(t.id, 5_000);
  expect(s.queue.list("alpha")).not.toContain("✋");
});
