// ADR-0088: a plan a running worker keeps editing is not re-sent per save.
import { test, expect, spyOn } from "bun:test";
import * as hostFs from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_PLANS_CFG, applyPlanAction, onRunEndPlans, readPlansCfg, type EditPlanCard, type PlanDeps, type PostPlan } from "../src/engine/plans";
import { createPlanWatch } from "../src/engine/plan-watch";

const PLAN = "docs/superpowers/plans/bars.md";
const BIG = "# Wallet bars\n### Task 1: table\n- [ ] add the bars migration\n- [ ] charge the wallet\n";
const SMALL = "# Rename a label\n- [ ] rename it\n- [ ] test it\n";
const MIN = DEFAULT_PLANS_CFG.reviseMinIntervalMinutes * 60_000;

function rig(o: { stream?: boolean; mayHold?: boolean; git?: boolean; delay?: number; privateWorkspace?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "neo-plan-coalesce-"));
  if (o.git !== false) spawnSync("git", ["init", "-q"], { cwd: dir });
  const ledger = openLedger(":memory:");
  const posts: string[] = [];
  const postPlan: PostPlan = async (_rec, _p, caption) => {
    if (o.delay) await new Promise((res) => setTimeout(res, o.delay));
    posts.push(caption);
    return { chatId: -100, messageId: 500 + posts.length };
  };
  const edits: string[] = [];
  const editPlan: EditPlanCard = async (_at, card) => (edits.push(card.caption), true);
  const deps: PlanDeps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan, editPlan };
  const clock = { t: Date.now() };
  const run = { project: "gold", folder: dir, orderId: "o1", chatId: 42 };
  const watch = createPlanWatch(deps, () => run, { now: () => clock.t, mayHold: () => o.mayHold ?? true, stream: () => o.stream ?? true, privateWorkspace: o.privateWorkspace });
  let n = 0;
  const writeNow = (body: string, plan = PLAN) => {
    const id = `t${n++}`;
    mkdirSync(join(dir, plan, ".."), { recursive: true });
    watch.onToolUse(id, "Write", { file_path: join(dir, plan), content: body });
    writeFileSync(join(dir, plan), body);
    watch.onToolResult(id, false);
  };
  const write = async (body: string, plan = PLAN) => {
    writeNow(body, plan);
    await watch.settled();
  };
  return { dir, ledger, posts, edits, deps, watch, clock, run, write, writeNow };
}

test("20 rapid edits of an info plan: one post, no supersede edits", async () => {
  const r = rig();
  for (let i = 0; i < 20; i++) await r.write(`${SMALL}\nlog ${i}: did a thing\n`);
  expect(r.posts).toHaveLength(1);
  expect(r.edits.filter((e) => e.includes("superseded"))).toEqual([]);
});

test("10 rapid revisions of an approval plan post once; past the interval the next posts again; hold is kept", async () => {
  const r = rig();
  for (let i = 0; i < 10; i++) {
    await r.write(`${BIG}\nlog ${i}\n`);
    expect(r.watch.held()).toBe(PLAN);
  }
  expect(r.posts).toHaveLength(1);
  r.clock.t += MIN + 5_000;
  await r.write(`${BIG}\nlog final\n`);
  expect(r.posts).toHaveLength(2);
  expect(r.watch.held()).toBe(PLAN);
});

test("a state change mid-run still redraws the card; the run end sends a deferred revision once", async () => {
  const r = rig();
  await r.write(SMALL);
  await r.write(SMALL.replace(/\[ \]/g, "[x]"));
  expect(r.posts).toHaveLength(1);
  expect(r.edits.some((e) => e.includes("done"))).toBe(true);

  const q = rig();
  await q.write(BIG);
  await q.write(`${BIG}\nlog 1\n`);
  expect(q.posts).toHaveLength(1);
  spawnSync("git", ["add", "-A"], { cwd: q.dir });
  await onRunEndPlans(q.deps, { ...q.run });
  await onRunEndPlans(q.deps, { ...q.run });
  expect(q.posts).toHaveLength(2);
});

test("quick (no stream, no hold): nothing mid-run, for info or approval plans; run end posts once", async () => {
  for (const body of [SMALL, BIG]) {
    const r = rig({ stream: false, mayHold: false });
    await r.write(body);
    await r.write(`${body}\nlog\n`);
    expect(r.posts).toHaveLength(0);
    await onRunEndPlans(r.deps, { ...r.run });
    await onRunEndPlans(r.deps, { ...r.run });
    expect(r.posts).toHaveLength(1);
  }
});

test("standard (no stream, may hold): an approval plan posts once and holds", async () => {
  const r = rig({ stream: false, mayHold: true });
  await r.write(BIG);
  await r.write(`${BIG}\nlog\n`);
  expect(r.posts).toHaveLength(1);
  expect(r.watch.held()).toBe(PLAN);
});

test("an executing plan edited externally is discovered as a candidate", async () => {
  const r = rig();
  await r.write(SMALL);
  const plan = r.ledger.planByPath(r.dir, PLAN)!;
  r.ledger.upsertPlan({ ...plan, status: "executing" });
  writeFileSync(join(r.dir, PLAN), `${SMALL}\nprogress: step 1\n`);
  spawnSync("git", ["add", "-A"], { cwd: r.dir });
  await onRunEndPlans(r.deps, { ...r.run });
  expect(r.posts).toHaveLength(2);
  expect(r.ledger.planByPath(r.dir, PLAN)?.source).toBe("external");
});

test("readPlansCfg: reviseMinIntervalMinutes default 5, bad value 5, 10 kept", () => {
  expect(readPlansCfg({}).reviseMinIntervalMinutes).toBe(5);
  expect(readPlansCfg({ reviseMinIntervalMinutes: "x" }).reviseMinIntervalMinutes).toBe(5);
  expect(readPlansCfg({ reviseMinIntervalMinutes: 0 }).reviseMinIntervalMinutes).toBe(5);
  expect(readPlansCfg({ reviseMinIntervalMinutes: 10 }).reviseMinIntervalMinutes).toBe(10);
});

// ── Review fixes ─────────────────────────────────────────────────────────────────────────────────
test("fix1: a plan git cannot see (not a repo) still flushes its deferred revision at the run end", async () => {
  const r = rig({ git: false });
  await r.write(BIG);
  await r.write(`${BIG}\nlog 1\n`);
  expect(r.posts).toHaveLength(1);
  await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
  expect(r.posts).toHaveLength(2);
  const plan = r.ledger.planByPath(r.dir, PLAN)!;
  // The run is over, so no writer is held: the approval is an Execute (it needs the todo queue, which
  // this rig has none of). What matters here is that the newest card landed, so the tap is not refused as stale.
  const res = await applyPlanAction(r.deps, plan.id, "approve", plan.version, { canResume: true });
  expect(res.text).toBe("the todo queue is unavailable — Execute needs it");
});

test("fix2: a held plan revised small, then converted at the run end, leaves exactly one open review decision", async () => {
  const r = rig();
  await r.write(BIG);
  await r.write(SMALL);
  await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
  const plan = r.ledger.planByPath(r.dir, PLAN)!;
  const open = r.ledger.openDecisionsForOrder("o1");
  expect(open).toHaveLength(1);
  expect(open[0]!.id).toBe(plan.decisionId!);
});

test("fix2b: an info plan with a posted card converted at the run end replaces its older open decision", async () => {
  const r = rig();
  await r.write(BIG);
  const first = r.ledger.planByPath(r.dir, PLAN)!;
  // The plan is revised small and the run ends twice over (turn end, run end): still one open decision.
  await r.write(SMALL);
  await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
  await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
  expect(r.ledger.decisionById(first.decisionId!)?.status).not.toBe("open");
  expect(r.ledger.openDecisionsForOrder("o1")).toHaveLength(1);
});

test("fix3: four plans deferred in one run all reach the operator at the run end, past maxPerRun", async () => {
  const r = rig();
  const paths = [1, 2, 3, 4].map((i) => `docs/superpowers/plans/p${i}.md`);
  for (const p of paths) {
    await r.write(`${BIG}\nv1 ${p}\n`, p);
    await r.write(`${BIG}\nv2 ${p}\n`, p);
  }
  expect(r.posts).toHaveLength(4);
  await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
  expect(r.posts).toHaveLength(8);
  for (const p of paths) {
    const row = r.ledger.planByPath(r.dir, p)!;
    expect(row.sentSha256).toBe(row.sha256);
  }
});

test("fix4: an info plan revised into a big one inside the interval is sent at once and holds", async () => {
  const r = rig();
  await r.write(SMALL);
  expect(r.posts).toHaveLength(1);
  expect(r.watch.held()).toBeUndefined();
  await r.write(BIG);
  expect(r.posts).toHaveLength(2);
  expect(r.watch.held()).toBe(PLAN);
  expect(r.ledger.openDecisionsForOrder("o1")).toHaveLength(1);
});

test("fix5: rapid writes while the first post is still uploading post once; the hold is kept", async () => {
  for (const body of [SMALL, BIG]) {
    const r = rig({ delay: 50 });
    r.writeNow(`${body}\nlog 1\n`);
    r.writeNow(`${body}\nlog 2\n`);
    r.writeNow(`${body}\nlog 3\n`);
    await r.watch.settled();
    expect(r.posts).toHaveLength(1);
    if (body === BIG) expect(r.watch.held()).toBe(PLAN);
    await onRunEndPlans(r.deps, { ...r.run }, { paths: r.watch.paths() });
    expect(r.posts).toHaveLength(2);
  }
});

test("fix6: a revision sent after the interval does not first redraw the old card as a draft", async () => {
  const r = rig();
  await r.write(BIG);
  r.clock.t += MIN + 5_000;
  await r.write(`${BIG}\nlog final\n`);
  expect(r.posts).toHaveLength(2);
  expect(r.edits).toHaveLength(1);
  expect(r.edits[0]).toContain("superseded");
});

test("trusted writes register precomputed plan versions and preserve approval holds", async () => {
  const r = rig({ git: false });
  let content = BIG;
  const reads: string[] = [];
  r.deps.readPlan = (folder, path, max) => {
    expect(folder).toBe(r.dir);
    expect(max).toBe(DEFAULT_PLANS_CFG.maxBytes);
    reads.push(path);
    return content;
  };
  r.watch.written(PLAN, content, null);
  await r.watch.settled();
  expect(r.watch.held()).toBe(PLAN);
  expect(r.watch.steerAction("work")).toContain("STOP");
  for (const access of ["read", "plan", "control"] as const) expect(r.watch.steerAction(access)).toBeUndefined();
  const first = r.ledger.planByPath(r.dir, PLAN)!;
  const previous = content;
  content += "\nrevise the migration\n";
  r.watch.written(PLAN, content, previous);
  await r.watch.settled();
  expect(r.ledger.planByPath(r.dir, PLAN)!.sha256).not.toBe(first.sha256);
  expect(r.watch.held()).toBe(PLAN);
  expect(reads.length).toBeGreaterThan(2);
});


test("confined plan reader never falls back to throwing host filesystem", async () => {
  const r = rig({ git: false });
  r.deps.readPlan = () => BIG;
  const stat = spyOn(hostFs, "statSync").mockImplementation(() => { throw new Error("private host stat forbidden"); });
  const read = spyOn(hostFs, "readFileSync").mockImplementation(() => { throw new Error("private host read forbidden"); });
  try {
    r.watch.written(PLAN, BIG, null);
    await r.watch.settled();
    expect(r.watch.held()).toBe(PLAN);
    expect(r.watch.steerAction("work")).toContain("migration");
    expect(stat).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    r.deps.readPlan = () => undefined;
    r.watch.written(PLAN);
    expect(stat).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {
    stat.mockRestore();
    read.mockRestore();
  }
});

test("private workspace work waits for every independently held plan", async () => {
  const r = rig({ privateWorkspace: true });
  const secondPath = "docs/superpowers/plans/another.md";
  await r.write(BIG);
  const first = r.ledger.planByPath(r.dir, PLAN)!;
  await r.write(BIG.replace("Wallet bars", "Another change"), secondPath);
  const second = r.ledger.planByPath(r.dir, secondPath)!;
  expect(r.watch.held()).toBe(secondPath);
  expect(r.watch.steerAction("plan")).toBeUndefined();
  await r.write(`${BIG.replace("Wallet bars", "Another change")}\nRevise the approval scope.\n`, secondPath);
  expect(r.watch.steerAction("read")).toBeUndefined();
  r.ledger.upsertPlan({ ...r.ledger.planById(second.id)!, status: "approved", heldAt: undefined });
  expect(r.watch.steerAction("work")).toContain(PLAN);
  expect(r.watch.held()).toBe(PLAN);
  await r.write(`${BIG}\nRevise the approval scope.\n`);
  expect(r.watch.steerAction("work")).toContain(PLAN);
  r.ledger.upsertPlan({ ...r.ledger.planById(first.id)!, status: "approved", heldAt: undefined });
  expect(r.watch.steerAction("work")).toBeUndefined();
});
