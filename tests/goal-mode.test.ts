// Plan v2 T.4: goal mode. A todo with `goal` keeps going — a fresh continuation from the handoff note — until Neo's
// check passes, a budget ends (tokens over the whole chain, or rounds), or it needs the operator. The stop rule is a
// pure table over the verdict; with no verdict (verification not in enforce) it never loops on the worker's claim.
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
import type { Order } from "../src/types";
import { createTodoQueue } from "../src/engine/todo-queue";
import type { TodoVerdictEnd } from "../src/engine/verdict";
import { DEFAULT_GOAL_MODE_CFG, goalStep, readGoalModeCfg, goalBrief, type GoalFacts } from "../src/engine/goal-mode";
import { normalizeTodoSubmission } from "../src/engine/todo-admission";

const failed: TodoVerdictEnd = { verdict: "failed", reason: "2 of 3 checks failed at abc1234", claim: "ready" };
const ready: TodoVerdictEnd = { verdict: "ready", reason: "3 checks passed at abc1234", claim: "ready" };
const base: GoalFacts = { goal: true, verdict: failed, transient: false, handedOff: false, needsOperator: false, round: 1, tokens: 0 };
const cfg = DEFAULT_GOAL_MODE_CFG;

test("config: defaults and bad values", () => {
  expect(readGoalModeCfg(undefined)).toEqual(DEFAULT_GOAL_MODE_CFG);
  expect(readGoalModeCfg({ maxRounds: 3, maxTokens: 1000 })).toEqual({ maxRounds: 3, maxTokens: 1000 });
  expect(readGoalModeCfg({ maxRounds: 0, maxTokens: -5 })).toEqual(DEFAULT_GOAL_MODE_CFG);
});

test("the stop rule: only a failed (or stale) check continues; everything else is today's end", () => {
  expect(goalStep({ ...base, goal: false }, cfg)).toEqual({ kind: "today" });
  expect(goalStep(base, cfg)).toEqual({ kind: "continue", round: 2 });
  expect(goalStep({ ...base, verdict: { ...failed, verdict: "stale" } }, cfg)).toEqual({ kind: "continue", round: 2 });
  // Passed: done as today.
  expect(goalStep({ ...base, verdict: ready }, cfg)).toEqual({ kind: "today" });
  expect(goalStep({ ...base, verdict: { ...ready, verdict: "no_change_needed" } }, cfg)).toEqual({ kind: "today" });
  // No verdict (verification off/observe): never loop on the worker's own claim.
  const { verdict: _v, ...noVerdict } = base;
  expect(goalStep(noVerdict, cfg)).toEqual({ kind: "today" });
  // Needs the operator: blocked, handback, an open decision, operator acceptance, verification unavailable.
  for (const v of ["blocked", "handback", "dropped", "unreported"] as const) expect(goalStep({ ...base, verdict: { ...failed, verdict: v } }, cfg)).toEqual({ kind: "today" });
  expect(goalStep({ ...base, verdict: { ...failed, unavailable: true } }, cfg)).toEqual({ kind: "today" });
  expect(goalStep({ ...base, needsOperator: true }, cfg)).toEqual({ kind: "today" });
  // A transient failure uses the retry ladder; a handoff already continues.
  expect(goalStep({ ...base, transient: true }, cfg)).toEqual({ kind: "today" });
  expect(goalStep({ ...base, handedOff: true }, cfg)).toEqual({ kind: "today" });
});

test("the budget ends it: tokens over the chain, or the rounds cap — with the cause and the operator's action", () => {
  const tok = goalStep({ ...base, tokens: cfg.maxTokens }, cfg);
  expect(tok.kind).toBe("stop");
  expect(tok.kind === "stop" && tok.why).toContain("token budget");
  expect(tok.kind === "stop" && tok.why).toContain("goalMode.maxTokens");
  const rounds = goalStep({ ...base, round: cfg.maxRounds }, cfg);
  expect(rounds.kind === "stop" && rounds.why).toContain("goalMode.maxRounds");
});

test("goalBrief: the original brief, the round and the check's reason (engine text only)", () => {
  const b = goalBrief("fix the login", 2, 5, failed);
  expect(b).toContain("fix the login");
  expect(b).toContain("Goal mode, round ⁦2⁩ of ⁦5⁩");
  expect(b).toContain("2 of 3 checks failed at abc1234");
  // A continuation of a continuation keeps one copy of the original brief.
  expect(goalBrief(goalBrief("fix the login", 2, 5, failed), 3, 5, failed).match(/fix the login/g)?.length).toBe(1);
});

test("submission: execution goal is accepted for own work and refused for customer work", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-goal-adm-"));
  mkdirSync(join(root, "alpha"));
  const deps = { workRoot: root } as never;
  expect(normalizeTodoSubmission({ project: "alpha", workClass: "interactive", execution: "goal" }, deps).verifyFields).toMatchObject({ goal: true });
  expect(normalizeTodoSubmission({ project: "alpha", workClass: "interactive", execution: "goal" }, deps).verifyFields.execution).toBeUndefined();
  expect(normalizeTodoSubmission({ project: "alpha", workClass: "interactive", execution: "goal" }, deps, true).verifyFields).not.toHaveProperty("goal");
});

function setup(goalMode = DEFAULT_GOAL_MODE_CFG) {
  const root = mkdtempSync(join(tmpdir(), "neo-goal-"));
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
  const start = (_order: Order) => {
    const done = new Promise<RunResult>(() => {});
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const doneTodos: number[] = [];
  const queue = createTodoQueue({
    ledger, registry, onFailure: () => "continue", retryBackoffMs: () => [60_000],
    uncommitted: () => undefined,
    onDone: (t) => void doneTodos.push(t.id),
    goalMode: () => goalMode,
    dispatchOpts: { start: start as never, now: () => 1_000 },
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const folder = join(root, "alpha");
  const end = async (id: number, v: Partial<TodoEnd>) => {
    const row = ledger.todoById(id)!;
    const live = registry.findByFolder(row.folder);
    if (live) registry.remove(live.id);
    await queue._finishForTest({ orderId: row.orderId!, ok: true, summary: "worker summary", ...v });
    return ledger.todoById(id)!;
  };
  return { ledger, queue, folder, replies, end, doneTodos, deps };
}

const waitFor = async (f: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("goal todo: a failed check continues as a fresh todo at the head; a pass ends it done", async () => {
  const s = setup();
  await s.queue.submit({ project: "alpha", brief: "make the tests pass", workClass: "interactive", execution: "goal" }, s.deps, 1);
  const t1 = s.ledger.listTodos({ folder: s.folder, limit: 10 })[0]!;
  expect(t1.goal).toBe(true);
  await waitFor(() => !!s.ledger.todoById(t1.id)!.orderId);
  const r1 = await s.end(t1.id, { verdict: failed });
  expect(r1.status).toBe("done");
  expect(r1.result).toContain("goal round");
  const t2 = s.ledger.listTodos({ folder: s.folder, limit: 10 }).find((t) => t.continuationOf === t1.id)!;
  expect(t2).toBeDefined();
  expect(t2.goal).toBe(true);
  expect(t2.brief).toContain("Goal mode, round ⁦2⁩");
  expect(s.doneTodos).toEqual([]); // not finished: onDone waits for the pass
  await waitFor(() => !!s.ledger.todoById(t2.id)!.orderId);
  const r2 = await s.end(t2.id, { verdict: ready });
  expect(r2.status).toBe("done");
  expect(s.doneTodos).toEqual([t2.id]);
});

test("goal todo: the rounds cap ends the chain failed, naming the cause", async () => {
  const s = setup({ ...DEFAULT_GOAL_MODE_CFG, maxRounds: 2 });
  await s.queue.submit({ project: "alpha", brief: "make the tests pass", workClass: "interactive", execution: "goal" }, s.deps, 1);
  const t1 = s.ledger.listTodos({ folder: s.folder, limit: 10 })[0]!;
  await waitFor(() => !!s.ledger.todoById(t1.id)!.orderId);
  await s.end(t1.id, { verdict: failed });
  const t2 = s.ledger.listTodos({ folder: s.folder, limit: 10 }).find((t) => t.continuationOf === t1.id)!;
  await waitFor(() => !!s.ledger.todoById(t2.id)!.orderId);
  const r2 = await s.end(t2.id, { verdict: failed });
  expect(r2.status).toBe("failed");
  expect(r2.result).toContain("goal stopped");
  expect(s.ledger.listTodos({ folder: s.folder, limit: 10 }).some((t) => t.continuationOf === t2.id)).toBe(false);
});

test("a todo without goal ends failed on a failed check, as today", async () => {
  const s = setup();
  await s.queue.submit({ project: "alpha", brief: "plain", workClass: "interactive" }, s.deps, 1);
  const t1 = s.ledger.listTodos({ folder: s.folder, limit: 10 })[0]!;
  expect(t1.goal).toBeUndefined();
  await waitFor(() => !!s.ledger.todoById(t1.id)!.orderId);
  expect((await s.end(t1.id, { verdict: failed })).status).toBe("failed");
});
