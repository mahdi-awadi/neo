// Plan v2 R.3 (2026-11-19): in one week four different stall causes held queues for hours, each found by the
// operator. Liveness is now a test: every reason a queued todo can wait is listed with what ends it, and every
// wait that is not the queue working as designed raises exactly one alert after the limit, which closes when
// the todo starts. A queued head todo with no recorded reason alerts too.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createCommitFinish, DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { createTodoQueue } from "../src/engine/todo-queue";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { noteTodoWait, WAIT_REASONS, waitAlertExempt } from "../src/engine/todo-wait";
import { applyAttentionAction, attentionActions } from "../src/engine/attention-actions";

const src = (p: string) => readFileSync(new URL(`../src/engine/${p}`, import.meta.url), "utf8");
const all = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]!);

/** Every wait reason the source can produce. */
function reasonsInSource(): string[] {
  const slots = src("main-slots.ts");
  const union = /export type MainPlacementReason =([\s\S]*?);/.exec(slots)?.[1] ?? "";
  const queue = src("todo-queue.ts");
  const hold = /function holdReason[\s\S]*?\n}/.exec(queue)?.[0] ?? "";
  return [...new Set([
    ...all(union, /"([^"]+)"/g),
    ...all(src("queue-main-workspace.ts"), /wait:'([a-z_]+)'/g),
    ...all(src("dispatch.ts"), /onRefused\?\.\("([^"]+)"\)/g),
    ...all(queue, /waits: "([^"]+)"/g),
    ...all(queue, /reason: "([a-z_]+)"/g),
    ...all(hold, /return "([^"]+)"/g),
  ])].sort();
}

test("every wait reason in the source says what ends it (a new reason without a guide fails here)", () => {
  const found = reasonsInSource();
  expect(found.length).toBeGreaterThan(40); // the scan itself still works
  expect(found.filter((r) => !WAIT_REASONS[r])).toEqual([]);
});

function rig(limitMs: number) {
  const ledger = openLedger(":memory:");
  const clock = { t: 1_000_000 };
  const registry = createRegistry();
  const queue = createTodoQueue({ ledger, registry, now: () => clock.t, waitAlertMs: () => limitMs, onFailure: () => "continue" });
  return { ledger, queue, clock, registry };
}
const openAlerts = (ledger: ReturnType<typeof openLedger>, id: number) =>
  ledger.attentionRows("p", "verify").filter((r) => r.kind === "todo_wait" && r.key === `todo:${id}` && r.resolvedAt === undefined);

test("every non-expected wait raises one alert after the limit, with what ends it and what you can do", async () => {
  for (const reason of Object.keys(WAIT_REASONS)) {
    const { ledger, queue, clock } = rig(60_000);
    const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "x", workClass: "interactive", createdBy: "operator" }, clock.t);
    noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
    await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0); // not before the limit
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    const rows = openAlerts(ledger, t.id);
    if (waitAlertExempt(reason)) { expect(rows).toHaveLength(0); continue; }
    expect(rows).toHaveLength(1); // once, not once per pass
    expect(rows[0]!.detail).toContain(WAIT_REASONS[reason]!.you);
  }
}, 60_000); // one ledger per reason

test("a queued todo with no recorded reason still alerts after the limit (the silent wait)", async () => {
  const { ledger, queue, clock } = rig(60_000);
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "x", workClass: "interactive", createdBy: "operator" }, clock.t);
  clock.t += 61_000;
  await queue.pump();
  const rows = openAlerts(ledger, t.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.facts).toMatchObject({ reason: "no_reason" });
});

// Plan v2 R.4: the card names what holds the folder and acts on the todo.
test("a stuck todo's card names a leftover holder, and its taps retry or cancel the todo", async () => {
  const { ledger, queue, clock } = rig(60_000);
  const ghost = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "cut short", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "ghost-order", folder: "/nonexistent/p", task: "cut short", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(ghost.id, { orderId: "ghost-order" });
  ledger.requireTodoFinalization({ todoId: ghost.id, orderId: "ghost-order" }, clock.t);
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump();
  const row = openAlerts(ledger, t.id)[0]!;
  expect(row.detail).toContain(`Held by: #${ghost.id}`);
  expect(row.detail).toContain("a leftover, waiting will not clear it");
  expect(attentionActions(row)).toEqual(["todo_retry", "todo_cancel", "snooze"]);
  const deps = { ledger, todo: queue, snoozeMs: 3_600_000 };
  const r = await applyAttentionAction(deps, row.id, "todo_cancel", clock.t, "operator");
  expect(r.ok).toBe(true);
  expect(ledger.todoById(t.id)?.status).toBe("cancelled");
  expect(ledger.attentionById(row.id)?.resolvedAt).toBeDefined(); // the card closes with the todo
});

// A wait behind a healthy running todo in the same folder is the strict FIFO lane working, not a stall.
const HOLDER_REASONS = ["exclusive_run", "exclusive_drain", "canonical_session", "canonical_pool_active", "project_capacity"];
function waitBehindRunning(reason: string, runOrder: "unset" | "dead") {
  const { ledger, queue, clock } = rig(60_000);
  const run = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
  if (runOrder === "dead") {
    ledger.recordOrder({ id: "dead-order", folder: "/nonexistent/p", task: "running", source: "neo", chatId: 1, createdAt: clock.t });
    ledger.updateTodo(run.id, { orderId: "dead-order" });
  }
  ledger.updateTodo(run.id, { status: "running", startedAt: clock.t });
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
  return { ledger, queue, clock, t };
}

test("a wait behind a live running todo never alerts, for each holder-type reason", async () => {
  for (const reason of HOLDER_REASONS) {
    const { ledger, queue, clock, t } = waitBehindRunning(reason, "unset");
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  }
});

test("a holder-type wait whose running todo has no live session is a leftover and alerts once", async () => {
  for (const reason of HOLDER_REASONS) {
    const { ledger, queue, clock, t } = waitBehindRunning(reason, "dead");
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(1);
  }
});

test("a non-holder wait still alerts while a todo runs in the folder", async () => {
  const { ledger, queue, clock, t } = waitBehindRunning("host_capacity", "unset");
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(1);
});

// ADR-0128: the folder's session was created by an earlier order (A); a later todo (order B) reuses it. The
// registry has no entry for B, so the old lookup by B's order missed and a live run looked dead.
test("a wait behind a live run whose session belongs to an earlier order never alerts (exclusive_run and a commit wait)", async () => {
  for (const reason of ["exclusive_run", "finishing a commit"]) {
    const { ledger, queue, clock, registry } = rig(60_000);
    const folder = "/nonexistent/p";
    const s = registry.add({ id: "order-a", source: "neo", folder, task: "first", chatId: 1, createdAt: clock.t }, clock.t);
    registry.setStatus(s.id, "running");
    const run = ledger.addTodo({ project: "p", folder, brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
    ledger.recordOrder({ id: "order-b", folder, task: "running", source: "neo", chatId: 1, createdAt: clock.t });
    ledger.updateTodo(run.id, { orderId: "order-b", status: "running", startedAt: clock.t });
    const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
    noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  }
});

test("a commit wait with no live holder still alerts once", async () => {
  const { ledger, queue, clock, t } = waitBehindRunning("finishing a commit", "dead");
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(1);
});

// ADR-0128 defect 2: a commit finish holds every folder of its repo, so a todo in ANOTHER folder of the repo
// waiting on it is not stuck while the commit finish is in flight.
test("a commit wait in another folder of the repo stays quiet while the commit finish is in flight", async () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
  const repo = mkdtempSync(join(tmpdir(), "neo-ql-"));
  sh(repo, "init", "-q", "-b", "main"); sh(repo, "config", "user.email", "t@t"); sh(repo, "config", "user.name", "t");
  mkdirSync(join(repo, "a")); mkdirSync(join(repo, "b"));
  writeFileSync(join(repo, "a", "x.ts"), "x\n"); sh(repo, "add", "."); sh(repo, "commit", "-qm", "init");
  const { ledger, queue, clock } = rig(60_000);
  const t = ledger.addTodo({ project: "p", folder: join(repo, "b"), brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "finishing a commit", "Waiting: finishing a commit.", clock.t);
  const cf = createCommitFinish(join(repo, "a"), DEFAULT_COMMIT_FINISH_CFG);
  writeFileSync(join(repo, "a", "y.ts"), "y\n");
  cf.atSettle();
  try {
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  } finally { cf.end(); }
});

// ADR-0128 defect 3: the card line and the alert share one liveness decision.
test("a holder order running in the registry without a running todo: the card never says running now and the alert fires", async () => {
  const { ledger, queue, clock, registry } = rig(60_000);
  const folder = "/nonexistent/p";
  const ghost = ledger.addTodo({ project: "p", folder, brief: "cut short", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "ghost-order", folder, task: "cut short", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(ghost.id, { orderId: "ghost-order" });
  ledger.requireTodoFinalization({ todoId: ghost.id, orderId: "ghost-order" }, clock.t);
  registry.setStatus(registry.add({ id: "ghost-order", source: "neo", folder, task: "cut short", chatId: 1, createdAt: clock.t }, clock.t).id, "running");
  const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  const rows = openAlerts(ledger, t.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).not.toContain("running now");
});

// ADR-0128 defect 4: findByFolder returns only the newest open session; an older running one must still count.
test("an older running session hidden by a newer idle session in the same folder keeps the wait quiet", async () => {
  const { ledger, queue, clock, registry } = rig(60_000);
  const folder = "/nonexistent/p";
  registry.setStatus(registry.add({ id: "old", source: "neo", folder, task: "old", chatId: 1, createdAt: clock.t }, clock.t).id, "running");
  const idle = registry.add({ id: "new", source: "neo", folder, task: "new", chatId: 1, createdAt: clock.t + 10 }, clock.t + 10);
  registry.setStatus(idle.id, "idle");
  expect(registry.findByFolder(folder)?.id).toBe("new"); // the newer idle one hides the running one
  const run = ledger.addTodo({ project: "p", folder, brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "order-c", folder, task: "running", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(run.id, { orderId: "order-c", status: "running", startedAt: clock.t });
  const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(0);
});
