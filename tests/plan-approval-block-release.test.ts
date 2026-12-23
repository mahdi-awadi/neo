// Bug: a worker held at a BIG plan gets a registry "decision" block (`plan approval: <title>`). When the operator
// approves the plan without resuming the session, the watch lifts its hold lazily but nothing cleared the block,
// so the parked session was never retired and the build todo waited for ever on "exclusive run".
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_PLANS_CFG, type PlanDeps, type PostPlan } from "../src/engine/plans";
import { createPlanWatch } from "../src/engine/plan-watch";
import { createRegistry } from "../src/engine/registry";
import { planApprovalBlock } from "../src/engine/session-status";
import { parkedSessionOf } from "../src/engine/todo-queue";

const PLAN = "docs/superpowers/plans/bars.md";
const BIG = "# Wallet bars\n### Task 1: table\n- [ ] add the bars migration\n- [ ] charge the wallet\n";
const SMALL = "# Rename a label\n- [ ] rename it\n- [ ] test it\n";

function rig(opts: { postLands?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "neo-plan-release-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const ledger = openLedger(":memory:");
  const postPlan: PostPlan = async () => (opts.postLands === false ? undefined : { chatId: -100, messageId: 501 });
  const deps: PlanDeps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan };
  const registry = createRegistry();
  const s = registry.add({ id: "o-writer", source: "neo", folder: dir, task: "write the plan", chatId: 42, createdAt: 0 }, 0);
  const block = planApprovalBlock(registry, s.id, () => 777);
  const released: number[] = [];
  const holds: string[] = [];
  const watch = createPlanWatch(deps, () => ({ project: "gold", folder: dir, orderId: "o1", chatId: 42 }), {
    onHold: (p) => { holds.push(p.path); block.hold(p); },
    onRelease: (id) => { released.push(id); block.release(); },
  });
  const write = async (rel: string, body: string, id = "t1") => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    watch.onToolUse(id, "Write", { file_path: join(dir, rel), content: body });
    writeFileSync(join(dir, rel), body);
    watch.onToolResult(id, false);
    await watch.settled();
  };
  const approve = () => {
    const row = ledger.planByPath(dir, PLAN)!;
    ledger.upsertPlan({ ...row, status: "executing", heldAt: undefined });
    return row.id;
  };
  return { dir, ledger, registry, id: s.id, watch, write, approve, released, holds };
}

test("plan-watch: onRelease fires once when the held plan is approved, not on later calls", async () => {
  const r = rig();
  await r.write(PLAN, BIG);
  expect(r.watch.held()).toBe(PLAN);
  expect(r.released).toEqual([]);
  const planId = r.approve();
  expect(r.watch.held()).toBeUndefined();
  expect(r.released).toEqual([planId]);
  expect(r.watch.held()).toBeUndefined();
  expect(r.watch.steer("Bash", { command: "ls" })).toBeUndefined();
  expect(r.released).toEqual([planId]);
});

test("plan-watch: onRelease never fires when nothing was held", async () => {
  const r = rig();
  expect(r.watch.held()).toBeUndefined();
  await r.write(PLAN, SMALL);
  expect(r.watch.held()).toBeUndefined();
  expect(r.released).toEqual([]);
});

test("plan-watch: a plan revised into a small one releases the hold once", async () => {
  const r = rig();
  await r.write(PLAN, BIG);
  const planId = r.ledger.planByPath(r.dir, PLAN)!.id;
  await r.write(PLAN, SMALL, "t2");
  expect(r.released).toEqual([planId]);
  expect(r.watch.held()).toBeUndefined();
  expect(r.released).toEqual([planId]);
});

test("plan-watch: a card that did not post lets the worker go and releases once", async () => {
  const r = rig({ postLands: false });
  await r.write(PLAN, BIG);
  const planId = r.ledger.planByPath(r.dir, PLAN)!.id;
  expect(r.watch.held()).toBeUndefined();
  expect(r.released).toEqual([planId]);
});

test("planApprovalBlock: hold sets the plan-approval decision block; release clears exactly that block", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "a", source: "neo", folder: "/x", task: "t", chatId: 1, createdAt: 0 }, 0);
  const block = planApprovalBlock(registry, s.id, () => 5);
  block.hold({ title: "Wallet bars" });
  expect(registry.get(s.id)!.blockedOn).toEqual({ kind: "decision", label: "plan approval: Wallet bars", since: 5 });
  block.release();
  expect(registry.get(s.id)!.blockedOn).toBeUndefined();
  block.release(); // twice is harmless
});

test("planApprovalBlock: release leaves an unrelated block set after the hold alone", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "a", source: "neo", folder: "/x", task: "t", chatId: 1, createdAt: 0 }, 0);
  const block = planApprovalBlock(registry, s.id, () => 5);
  block.hold({ title: "Wallet bars" });
  registry.noteBlocked(s.id, { kind: "decision", label: "which database?", since: 9 });
  block.release();
  expect(registry.get(s.id)!.blockedOn).toEqual({ kind: "decision", label: "which database?", since: 9 });
  registry.noteBlocked(s.id, { kind: "approval", label: "Bash: rm", since: 11 });
  block.release();
  expect(registry.get(s.id)!.blockedOn?.kind).toBe("approval");
});

test("planApprovalBlock: an unknown session never throws", () => {
  const block = planApprovalBlock(createRegistry(), "ghost", () => 1);
  expect(() => { block.hold({ title: "x" }); block.release(); }).not.toThrow();
});

test("integration: approving the plan lifts the registry block the next time held() is read (todo-queue's sessionHoldOf)", async () => {
  const r = rig();
  await r.write(PLAN, BIG);
  expect(r.registry.get(r.id)!.blockedOn).toMatchObject({ kind: "decision", label: "plan approval: Wallet bars" });
  r.registry.attachControl(r.id, { followUp: () => {}, interrupt: async () => {}, held: () => r.watch.held() } as never);
  r.approve();
  expect(r.registry.getControl(r.id)!.held!()).toBeUndefined();
  expect(r.registry.get(r.id)!.blockedOn).toBeUndefined();
});

test("integration: a parked session with the stale plan block is retirable once the plan is approved", async () => {
  const r = rig();
  await r.write(PLAN, BIG);
  r.registry.setStatus(r.id, "running", 1_000);
  r.registry.attachControl(r.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false, close() {}, held: () => r.watch.held() } as never);
  expect(parkedSessionOf(r.registry, r.dir, 100_000)).toBeUndefined(); // still held at the plan
  r.approve();
  r.registry.getControl(r.id)!.held!(); // the queue's hold check reads it first
  expect(parkedSessionOf(r.registry, r.dir, 100_000)).toEqual({ id: r.id });
});
