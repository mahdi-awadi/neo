// W6 review finding 2: a checkpoint continuation (and an Approve & build) keeps the change-set leg link.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { DispatchDeps } from "../src/engine/dispatch";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { neoNotePath } from "../src/engine/context-policy";
import { createTodoQueue, type TodoQueue } from "../src/engine/todo-queue";
import { applyPlanAction, notePlanWritten, onRunEndPlans, DEFAULT_PLANS_CFG, type PlanDeps } from "../src/engine/plans";
import type { ChangesetPlan } from "../src/engine/changeset-types";

const settle = () => new Promise((r) => setTimeout(r, 40));
const plan: ChangesetPlan = { v: 1, title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], legs: [], catalog: {}, policies: {} };

test("a checkpoint continuation of a leg todo carries the leg link, and the leg finds it as its open todo", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-cont-"));
  const folder = join(root, "shop");
  mkdirSync(folder);
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q");
  writeFileSync(join(folder, "a.txt"), "1");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  const ledger = openLedger(":memory:");
  ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  const ins = ledger.insertChangeset(
    { title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], plan, planHash: "h", proposedBy: "company" },
    [{ key: "provider", seq: 1, project: "shop", folder, role: "provider", after: [] }], 1,
  );
  const legId = ledger.legsOf("id" in ins ? ins.id : ins.existing)[0]!.id;
  const registry = createRegistry();
  const deps: DispatchDeps = {
    ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", workRoot: root,
    contextPolicy: { sweetSpotPct: 0.4, checkpointPct: 0.6, emergencyPct: 0.9, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70, maxTurns: 200, maxAgeMs: 1e12, handoffTimeoutMs: 1_000, staleResumePct: 0.35, cacheTtlFallbackMs: 3_600_000, cacheTtlMinObservations: 5 },
  };
  const runs: Array<{ finish: (r: RunResult) => void }> = [];
  const start = (_order: { task: string }, h: RunHandlers) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push({ finish });
    if (runs.length === 1) {
      h.onUsage?.("claude-opus-5-5", { input_tokens: 700_000 });
      h.onToolUse?.("c1", "Bash", { command: "git commit -m 'phase 2'" });
      h.onToolResult?.("c1", false);
    }
    return { followUp: () => {}, queued: () => 0, active: () => false, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, now: () => 1_000, signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 0 }) } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  await queue.submit({ project: "shop", brief: "the leg brief", workClass: "background", changesetLegId: legId, engineSize: "standard", workKind: "contract" }, deps, 1);
  await settle();
  const first = ledger.openTodoForLeg(legId)!;
  mkdirSync(join(neoNotePath(folder), ".."), { recursive: true });
  writeFileSync(neoNotePath(folder), "# note\nphase 3 is left\n");
  runs[0]!.finish({ ok: true, sessionId: "s1", summary: "stopped", costUsd: 0 });
  await settle(); await settle(); await settle();
  const cont = ledger.listTodos({ statuses: ["queued", "running", "retry", "waiting"] }).find((t) => t.id !== first.id);
  expect(cont).toBeDefined();
  expect(cont!.changesetLegId).toBe(legId);
  expect(ledger.openTodoForLeg(legId)?.id).toBe(cont!.id);
  expect(ledger.legByTodo(cont!.id)?.id).toBe(legId);
});

test("moveLegLink moves the link to the new todo and leaves the old one without it", () => {
  const ledger = openLedger(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "neo-cont-"));
  const ins = ledger.insertChangeset(
    { title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], plan, planHash: "h", proposedBy: "company" },
    [{ key: "provider", seq: 1, project: "shop", folder, role: "provider", after: [] }], 1,
  );
  const legId = ledger.legsOf("id" in ins ? ins.id : ins.existing)[0]!.id;
  const rec = { project: "shop", folder, brief: "b", workClass: "background" as const, createdBy: "operator" as const };
  const a = ledger.addTodo({ ...rec, changesetLegId: legId } as never, 1);
  const b = ledger.addTodo(rec as never, 2);
  ledger.moveLegLink(a.id, b.id);
  expect(ledger.todoById(a.id)!.changesetLegId).toBeUndefined();
  expect(ledger.todoById(b.id)!.changesetLegId).toBe(legId);
  expect(ledger.openTodoForLeg(legId)!.id).toBe(b.id);
});

test("Approve & build of a leg worker's plan: the build todo carries the leg", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-cont-plan-"));
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q", "-b", "dev");
  mkdirSync(join(dir, "docs/superpowers/plans"), { recursive: true });
  const PLAN = "docs/superpowers/plans/2026-11-08-leg.md";
  writeFileSync(join(dir, "README.md"), "x");
  g("add", ".");
  g("commit", "-qm", "init");
  const content = "# Leg plan\n\n- [ ] one\n- [ ] two\n";
  writeFileSync(join(dir, PLAN), content);
  const ledger = openLedger(":memory:");
  const ins = ledger.insertChangeset(
    { title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], plan, planHash: "h", proposedBy: "company" },
    [{ key: "provider", seq: 1, project: "shop", folder: dir, role: "provider", after: [] }], 1,
  );
  const legId = ledger.legsOf("id" in ins ? ins.id : ins.existing)[0]!.id;
  const planner = ledger.addTodo({ project: "shop", folder: dir, brief: "leg brief", workClass: "background", createdBy: "company", changesetLegId: legId } as never, 1);
  ledger.updateTodo(planner.id, { orderId: "o-plan", status: "waiting" });
  const todo = {
    submit: async (p: Parameters<TodoQueue["submit"]>[0]) => {
      const t = ledger.transaction(() => {
        const plan = ledger.planById(p.planId!)!;
        const added = ledger.addTodo({ project: plan.project, folder: p.project, brief: p.brief, workClass: p.workClass,
          createdBy: "operator", planId: plan.id });
        ledger.upsertPlan({ ...plan, status: "executing", todoId: added.id });
        return added;
      });
      p.onMainAccepted?.(t.id);
      return `dispatching (todo #${t.id})`;
    },
    launcher: () => ({ deps: {} as never, replyChat: 42 }),
  } as unknown as TodoQueue;
  const deps: PlanDeps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: -100, messageId: 1 }), todo, registry: createRegistry() };
  const run = { project: "shop", folder: dir, chatId: 42, orderId: "o-plan" };
  await notePlanWritten(deps, run, PLAN, { writtenContent: content, previousContent: null, stream: false })?.sent;
  await onRunEndPlans(deps, run);
  const row = ledger.planByPath(dir, PLAN)!;
  const r = await applyPlanAction(deps, row.id, "execute", row.version);
  expect(r.ok).toBe(true);
  const build = ledger.todoForPlan(row.id)!;
  expect(ledger.openTodoForLeg(legId)?.id).toBe(build.id);
  expect(ledger.todoById(planner.id)!.changesetLegId).toBeUndefined();
});
