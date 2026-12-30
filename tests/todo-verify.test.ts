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
import { SUB_CHAT, type DispatchDeps, type TodoEnd } from "../src/engine/dispatch";
import type { RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";
import { readQueueTimeline } from "../src/engine/queue-timing";
import { createTodoQueue } from "../src/engine/todo-queue";
import type { AcceptanceItem } from "../src/engine/acceptance";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { TodoVerdictEnd } from "../src/engine/verdict";

const HUMAN: AcceptanceItem = { id: "a1", text: "the login page looks right", kind: "required-human" };
const INFO: AcceptanceItem = { id: "i1", text: "mention in the changelog", kind: "info" };

function setup(summarize?: (t: TodoRow) => Promise<string | undefined>) {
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
  const launchWaiters: Array<(order: Order) => void> = [];
  const nextLaunch = () => new Promise<Order>((resolve) => launchWaiters.push(resolve));
  const start = (order: Order) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push(finish);
    launchWaiters.shift()?.(order);
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const doneTodos: number[] = [];
  const clock = { at: 1_000 };
  const queue = createTodoQueue({
    ledger, registry, summarize, onFailure: () => "continue", retryBackoffMs: () => [60_000],
    uncommitted: () => undefined,
    onDone: (t) => void doneTodos.push(t.id),
    dispatchOpts: { start: start as never, now: () => clock.at },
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
  // A boot keeps the SQLite rows and loses both the registry and the queue's in-process leases.
  const restart = () => createTodoQueue({ ledger, registry: createRegistry(), onFailure: () => "continue", retryBackoffMs: () => [60_000] })
    .recover({ now: 9_000, lastCommit: () => undefined });
  return { clock, ledger, registry, queue, folder, replies, add, end, items, doneTodos, runs, deps, nextLaunch, restart };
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
  expect(s.restart()).toBe(1);
  const r = s.ledger.todoById(t.id)!;
  expect(r.status).toBe("failed");
  expect(r.failure).toBe("verify_unavailable");
  expect(s.items("verify_unavailable")).toHaveLength(1);
});

test("boot: without verify_started, or in observe, or after dispatch_end, today's restart retry", async () => {
  const s = setup();
  const a = await s.add("a");
  expect(s.restart()).toBe(1);
  expect(s.ledger.todoById(a.id)!.status).toBe("retry");
  expect(s.ledger.todoById(a.id)!.failure).toBe("restart");
  const s2 = setup();
  const b = await s2.add("b");
  const rowB = s2.ledger.todoById(b.id)!;
  s2.ledger.setOrderStart(rowB.orderId!, { verifyMode: "observe" });
  s2.ledger.recordEvent("verify_started", { orderId: rowB.orderId!, folder: s2.folder, data: {} });
  expect(s2.restart()).toBe(1);
  expect(s2.ledger.todoById(b.id)!.status).toBe("retry");
  const s3 = setup();
  const c = await s3.add("c");
  const rowC = s3.ledger.todoById(c.id)!;
  s3.ledger.setOrderStart(rowC.orderId!, { verifyMode: "enforce" });
  s3.ledger.recordEvent("verify_started", { orderId: rowC.orderId!, folder: s3.folder, data: {} });
  s3.ledger.recordEvent("dispatch_end", { orderId: rowC.orderId!, folder: s3.folder, data: {} });
  expect(s3.restart()).toBe(1);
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

// ── WCCA W1 T24 (ADR-0085 §7.4): TodoQueue.reverify ──────────────────────────────────────────────────
import type { VerifyHub } from "../src/engine/verify-hub";
import type { Claim } from "../src/engine/verdict";

const okClaim: Claim = { status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] };
/** The hub is wired AFTER the todo ran: a launch with a hub that lacks freeze/verify would fail, and these tests are about the end. */
const wire = (s: { deps: unknown }, hub: VerifyHub): void => void ((s.deps as { verify?: VerifyHub }).verify = hub);
function fakeHub(over: Partial<VerifyHub> & { mode?: "off" | "observe" | "enforce" } = {}) {
  const calls: Array<{ orderId: string; by: string }> = [];
  const hub = {
    modeFor: () => over.mode ?? "enforce",
    reverify: over.reverify ?? (async (orderId: string, by: string) => { calls.push({ orderId, by }); return { ok: true as const, end: { verdict: "ready" as const, reason: "3 checks passed at abc1234", claim: "ready" as const }, text: "verified at abc1234: pass" }; }),
  } as unknown as VerifyHub;
  return { hub, calls };
}
async function failedUnavailable(s: ReturnType<typeof setup>, claim: Claim | null = okClaim) {
  const t = await s.add("do it");
  const row = s.ledger.todoById(t.id)!;
  if (claim) s.ledger.recordEvent("claim_recorded", { orderId: row.orderId!, folder: s.folder, data: claim as unknown as Record<string, unknown> });
  const r = await s.end(t, { verdict: { verdict: "blocked", reason: "docker down", claim: "ready", unavailable: true } });
  expect(r).toMatchObject({ status: "failed", failure: "verify_unavailable" });
  return r;
}

test("manual recheck separates the operator delay from time spent verifying", async () => {
  const s = setup();
  const t = await failedUnavailable(s);
  s.clock.at += 70;
  wire(s, fakeHub({ reverify: async () => {
    s.clock.at += 30;
    return { ok: true, end: ready, text: "passed" };
  } }).hub);
  await s.queue.reverify(t.id, "operator");
  expect(readQueueTimeline(s.ledger, t.id, 5000)).toMatchObject({
    phase: "verified", operatorMs: 70, verifyMs: 30, elapsedMs: 100,
  });
});

test("C.1 reverify of a failed verify_unavailable todo calls the hub with the order and moves the todo (enforce)", async () => {
  const s = setup();
  const f = fakeHub();
  const t = await failedUnavailable(s);
  wire(s, f.hub);
  const text = await s.queue.reverify(t.id, "operator");
  expect(f.calls).toEqual([{ orderId: t.orderId!, by: "operator" }]);
  expect(s.ledger.todoById(t.id)!.status).toBe("done");
  expect(text).toContain("verified at abc1234");
  expect(text).toContain("done");
});

test("C.1 reverify refuses a running todo, a done todo, and one whose last order has no success claim", async () => {
  const s = setup();
  const f = fakeHub();
  const running = await s.add("still going");
  wire(s, f.hub);
  expect(await s.queue.reverify(running.id, "operator")).toMatch(/running/);
  expect(await s.queue.reverify(99999, "operator")).toContain("No todo");
  const done = await s.end(running, { verdict: ready });
  expect(done.status).toBe("done");
  expect(await s.queue.reverify(done.id, "operator")).toMatch(/done/);

  const s2 = setup();
  const noClaim = await failedUnavailable(s2, null);
  wire(s2, f.hub);
  expect(await s2.queue.reverify(noClaim.id, "operator")).toMatch(/no success claim/);

  const s3 = setup();
  const bad = await s3.add("blocked claim");
  s3.ledger.recordEvent("claim_recorded", { orderId: s3.ledger.todoById(bad.id)!.orderId!, folder: s3.folder, data: { ...okClaim, status: "blocked" } as never });
  await s3.end(bad, { verdict: { verdict: "blocked", reason: "x", claim: "blocked" } });
  wire(s3, f.hub);
  expect(await s3.queue.reverify(bad.id, "operator")).toMatch(/claimed blocked/);
  expect(f.calls).toEqual([]);
});

test("C.1 reverify with no hub says verification is not wired; a hub refusal is returned and the todo is unchanged", async () => {
  const s = setup();
  const t = await failedUnavailable(s);
  expect(await s.queue.reverify(t.id, "operator")).toBe("verification is not wired");
  const f = fakeHub({ reverify: async () => ({ ok: false, text: "git cannot read HEAD" }) });
  wire(s, f.hub);
  expect(await s.queue.reverify(t.id, "operator")).toBe("git cannot read HEAD");
  expect(s.ledger.todoById(t.id)!.status).toBe("failed");
});

test("reverify in observe mode records only: the todo status is untouched", async () => {
  const s = setup();
  const f = fakeHub({ mode: "observe" });
  const t = await failedUnavailable(s);
  wire(s, f.hub);
  const text = await s.queue.reverify(t.id, "company");
  expect(f.calls).toHaveLength(1);
  expect(s.ledger.todoById(t.id)!.status).toBe("failed");
  expect(text).toContain("observe");
});

test("reverify of an awaiting-acceptance todo applies the new verdict (a fail -> failed verdict:failed)", async () => {
  const s = setup();
  const f = fakeHub({ reverify: async () => ({ ok: true, end: { verdict: "failed", reason: "unit failed", claim: "ready" }, text: "verified: fail" }) });
  const t = await s.add("do it", { acceptance: [HUMAN] });
  s.ledger.recordEvent("claim_recorded", { orderId: s.ledger.todoById(t.id)!.orderId!, folder: s.folder, data: okClaim as unknown as Record<string, unknown> });
  await s.end(t, { verdict: ready });
  wire(s, f.hub);
  expect(s.ledger.todoById(t.id)!.status).toBe("awaiting-acceptance");
  await s.queue.reverify(t.id, "operator");
  expect(s.ledger.todoById(t.id)).toMatchObject({ status: "failed", failure: "verdict:failed" });
});

// ---- final review findings (W1) ----

test("review finding 5: an owned continuation delivered into an open session stays done and records that Neo did not verify it (spec 5)", async () => {
  const s = setup();
  const hub = { ...fakeHub({ mode: "observe" }).hub, cfg: () => DEFAULT_VERIFY_CFG } as unknown as VerifyHub;
  wire(s, hub);

  const work = { project: "alpha", folder: s.folder, brief: "into the open one", workClass: "interactive", createdBy: "operator" } as const;
  const prior = s.ledger.addTodo(work, 1);
  const order = { id: "d1", source: "neo", folder: s.folder, task: work.brief, chatId: SUB_CHAT, createdAt: 2 } as const;
  s.ledger.recordOrder(order);
  s.ledger.setOrderStart(order.id, { todoId: prior.id });
  s.ledger.recordSession(order.id, "open-thread", "subscription");
  s.ledger.setMeta("worker-context-launch:open-thread", { provider: "subscription", claudeBilling: "subscription",
    model: "opus", orderSize: "ordinary", contextTokens: 200000 }, 2);
  s.ledger.updateTodo(prior.id, { status: "done", orderId: order.id });
  const continuation = s.ledger.continueTodo(prior.id, work, 3);

  const live = s.registry.add(order);
  s.registry.setSdkSessionId(live.id, "open-thread", "subscription");
  const delivered: string[] = [];
  s.registry.attachControl(live.id, { followUp: text => void delivered.push(text), queued: () => 0, active: () => false, interrupt: async () => {} });
  await s.queue.pump();
  const row = s.ledger.todoById(continuation.id)!;
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain(work.brief);
  expect(row.status).toBe("done");
  expect(row.result).toContain("not verified by Neo (your open session)");
  expect(s.ledger.orderFacts(row.orderId!).verdict).toBeUndefined();

  const out = await s.queue.submit({ project: "alpha", brief: "independent work", workClass: "interactive" }, s.deps, 1);
  const unrelated = s.ledger.listTodos({ folder: s.folder, statuses: ["queued"] })[0]!;
  expect(out).toContain(`queued as #${unrelated.id}`);
  expect(out).not.toContain("not verified by Neo (your open session)");
  expect(unrelated.brief).toBe("independent work");
  expect(delivered).toHaveLength(1);
});

test("review finding 4: reverify reads the claim from the outcome first (the events table is pruned)", async () => {
  const s = setup();
  const f = fakeHub();
  const t = await failedUnavailable(s, null);
  s.ledger.recordOutcome(t.orderId!, "done", "x", 2);
  s.ledger.setOrderEnd(t.orderId!, { claim: okClaim });
  wire(s, f.hub);
  await s.queue.reverify(t.id, "operator");
  expect(f.calls).toHaveLength(1);
});

test("review finding 3: enforce, ends with an open decision and no verdict -> waiting on that decision, never done", async () => {
  const s = setup();
  const t = await s.add("do it");
  const row = s.ledger.todoById(t.id)!;
  s.ledger.setOrderStart(row.orderId!, { todoId: t.id, verifyMode: "enforce" });
  const dec = s.ledger.openDecision({ kind: "decision", question: "Which one?", folder: s.folder, orderId: row.orderId! }, 1);
  const r = await s.end(t, {});
  expect(r).toMatchObject({ status: "waiting", waitingOn: dec });
  expect(s.doneTodos).toEqual([]);
  // The answer pumps the queue asynchronously; observe the actual resumed launch.
  const resumed = s.nextLaunch();
  s.queue.decisionAnswered(dec, "Which one?", "A");
  const resumedOrder = await resumed;
  expect(s.ledger.todoById(t.id)!.status).toBe("running"); // resumed with the answer
  expect(resumedOrder.task).toContain("Which one?");
  expect(resumedOrder.task).toContain("A");
});

test("review finding 3: off/observe keeps today's rule for the same end", async () => {
  const s = setup();
  const t = await s.add("do it");
  const row = s.ledger.todoById(t.id)!;
  s.ledger.openDecision({ kind: "decision", question: "Which one?", folder: s.folder, orderId: row.orderId! }, 1);
  expect((await s.end(t, {})).status).toBe("done");
});

test("review finding 2: a verdict never blocks the ADR-0072 re-queue as big (raw end decides)", async () => {
  const s = setup();
  const t = await s.add("do it");
  const r = await s.end(t, { size: { size: "big", requeue: true } as never, verdict: { verdict: "unreported", reason: "no report" } });
  expect(r.size).toBe("big");
  expect(s.ledger.listEvents({ kind: "todo_size_requeued" })).toHaveLength(1);
  expect(r.failure).toBeUndefined();
});

test('applyVerdict durable failure rolls back todo and attention before onDone or refresh', async () => {
 const s=setup();
 const t=await s.add('atomic canonical');
 await s.end(t,{ok:false,verdict:{verdict:'blocked',reason:'unavailable',unavailable:true}});
 const before=s.ledger.todoById(t.id),attention=s.items(),done=s.doneTodos.slice(),replies=s.replies.slice();
 const record=s.ledger.recordEvent.bind(s.ledger);
 s.ledger.recordEvent=(kind,opts)=>{if(kind==='verdict_applied') throw Error('injected verdict event');return record(kind,opts);};
 await expect(s.queue.applyVerdict(t.id,ready)).rejects.toThrow('injected verdict event');
 expect(s.ledger.todoById(t.id)).toEqual(before);
 expect(s.items()).toEqual(attention);
 expect(s.doneTodos).toEqual(done);
 expect(s.replies).toEqual(replies);
});
test('applyVerdict shared mapping preserves stale, unavailable, failed and acceptance messages', async()=>{
 const s=setup();
 const t=await s.add('canonical mappings',{acceptance:[HUMAN]});
 await s.end(t,{ok:false,verdict:{verdict:'failed',reason:'failed'}});
 expect(await s.queue.applyVerdict(t.id,{verdict:'stale',reason:'moved'})).toBe(`#${t.id}: failed (verdict:stale).`);
 expect(s.items().filter(i=>i.resolvedAt===undefined).map(i=>i.kind)).toEqual(['verdict_stale']);
 expect(await s.queue.applyVerdict(t.id,{verdict:'blocked',reason:'offline',unavailable:true})).toBe(`#${t.id}: failed (verify_unavailable).`);
 expect(s.items().filter(i=>i.resolvedAt===undefined).map(i=>i.kind)).toEqual(['verify_unavailable']);
 expect(await s.queue.applyVerdict(t.id,ready)).toBe(`#${t.id}: waiting for your check.`);
 expect(s.items().filter(i=>i.resolvedAt===undefined).map(i=>i.kind)).toEqual(['acceptance']);
 expect(await s.queue.applyVerdict(t.id,{verdict:'failed',reason:'bad'})).toBe(`#${t.id}: failed (verdict:failed).`);
 expect(s.items().filter(i=>i.resolvedAt===undefined)).toEqual([]);
 expect(s.doneTodos).toEqual([]);
});


test('applyVerdict held merge summarizes only after commit and never after rollback',async()=>{
 for(const fail of [false,true]) {
  const observed: Array<{status:string|undefined;event:boolean}>=[];
  const s=setup(async t=>{if(t.brief.includes("branch")) observed.push({status:s.ledger.todoById(held.id)?.status,event:s.ledger.listEvents({kind:"verdict_applied",orderId:"held-order"}).length===1});return undefined;});
  const held=s.ledger.addTodo({project:"alpha",folder:s.folder,brief:"held",workClass:"interactive",createdBy:"company",lane:"side",laneKind:"code"},1);
  s.ledger.updateTodo(held.id,{status:"failed",failure:"verdict:failed",orderId:"held-order"});
  s.ledger.recordEvent("todo_lane_merge_held",{orderId:"held-order",folder:s.folder,data:{branch:"branch/test",base:"main",commits:1}});
  if(fail) {
   const record=s.ledger.recordEvent.bind(s.ledger);
   s.ledger.recordEvent=(kind,opts)=>{if(kind==="verdict_applied") throw Error("fail held merge");return record(kind,opts);};
   await expect(s.queue.applyVerdict(held.id,ready)).rejects.toThrow("fail held merge");
   expect(observed).toEqual([]);
   expect(s.doneTodos).toEqual([]);
   expect(s.ledger.listEvents({kind:"todo_lane_merge",orderId:"held-order"})).toEqual([]);
   expect(s.ledger.listTodos({folder:s.folder,limit:10})).toHaveLength(1);
  } else {
   const line=await s.queue.applyVerdict(held.id,ready);
   expect(line).toContain("done (queued #");
   expect(observed).toEqual([{status:"done",event:true}]);
   expect(s.doneTodos).toEqual([held.id]);
  }
 }
});
