// ADR-0034: an Execute is judged against the plan file, the repository and the design unit, so it
// never starts duplicate work.
import * as fs from "node:fs";
import { test, expect, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger, type Ledger, type PlanRow } from "../src/engine/ledger";
import { applyPlanAction, changedPlanFiles, exactPlanHash, recordPlanReview, registerPlan, onRunEndPlans, readPlansCfg, DEFAULT_PLANS_CFG, type PlanDeps, type PostPlan } from "../src/engine/plans";
import { commonDirOf, gatedStep, judgeExecute, mainWorktreeOf, repoOf, verdictText } from "../src/engine/plan-execute";
import { createRegistry } from "../src/engine/registry";
import type { TodoQueue } from "../src/engine/todo-queue";
import type { DispatchDeps } from "../src/engine/dispatch";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-plan-exec-")));
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "README.md"), "x");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return dir;
}
const put = (dir: string, rel: string, body: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), body);
};
const commit = (dir: string) => (sh(dir, "add", "."), sh(dir, "commit", "-qm", "c"));
/** A linked worktree of `main` on a new branch, under `<main>/.worktrees/<name>`. */
const worktree = (main: string, name: string) => {
  const wt = join(main, ".worktrees", name);
  sh(main, "worktree", "add", "-q", "-b", name, wt);
  return wt;
};

const PLAN = "docs/superpowers/plans/2026-10-11-phase-7.md";
const SPEC = "docs/superpowers/specs/2026-10-09-parity-design.md";
const OPEN = `# Phase 7\n\n**Spec:** \`${SPEC}\`\n\n- [x] one\n- [ ] two\n`;
const DONE = `# Phase 7\n\n**Spec:** \`${SPEC}\`\n\n- [x] one\n- [x] two\n`;
const GATED = `# Phase 7\n\n- [x] one\n- [ ] Ask the operator before you push to origin\n- [ ] Deploy to prod (operator)\n`;
const SPEC_BODY = "# Parity design\n\nNo checkboxes here.\n";

function rig() {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const postPlan: PostPlan = async () => ({ chatId: -100, messageId: 1 });
  const submitted: Array<Parameters<TodoQueue["submit"]>[0]> = [];
  const todo = {
    submit: async (p: Parameters<TodoQueue["submit"]>[0]) => {
      submitted.push(p);
      const t = ledger.transaction(() => {
        const plan = ledger.planById(p.planId!)!;
        const added = ledger.addTodo({ project: plan.project, folder: p.project, brief: p.brief, workClass: p.workClass, createdBy: "operator", cause: p.cause, planId: plan.id });
        ledger.upsertPlan({ ...plan, status: "executing", todoId: added.id });
        return added;
      });
      p.onMainAccepted?.(t.id);
      return `→ dispatching (todo #${t.id})`;
    },
    launcher: () => ({ deps: {} as DispatchDeps, replyChat: 42 }),
  } as unknown as TodoQueue;
  const deps: PlanDeps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan, todo, registry };
  return { ledger, registry, deps, submitted };
}
function reviewedCard(ledger: Ledger, folder: string, project: string, path: string, content: string): PlanRow {
  const { plan } = registerPlan(ledger, { folder, project, path, gate: "approval", content });
  const sent = ledger.upsertPlan({ ...plan, status: "sent", source: "neo", version: plan.version + 1,
    exactSha256: exactPlanHash(content), sentSha256: plan.sha256 });
  recordPlanReview(ledger, sent, content);
  return sent;
}

/** Register (and send) the file from `folder`, as a run end there would. */
async function seen(deps: PlanDeps, folder: string, project: string) {
  // Give the execution judge current, reviewed cards. Git discovery alone creates candidates.
  for (const path of changedPlanFiles(folder, undefined, deps.cfg.paths)) {
    if (deps.ledger.planByPath(folder, path)) continue;
    reviewedCard(deps.ledger, folder, project, path, fs.readFileSync(join(folder, path), "utf8"));
  }
  await onRunEndPlans(deps, { project, folder, chatId: 42 });
}
const row = (ledger: Ledger, folder: string, path: string) => ledger.planByPath(folder, path)!;
const build = (deps: PlanDeps, plan: PlanRow, action: "execute" | "anyway" | "after" = "execute") =>
  applyPlanAction(deps, plan.id, action, plan.version);

test("gatedStep: steps a worker must not do alone match the configured patterns", () => {
  const cfg = DEFAULT_PLANS_CFG;
  expect(gatedStep("Ask the operator before you push", cfg)).toBe(true);
  expect(gatedStep("git push origin dev (operator approval)", cfg)).toBe(true);
  expect(gatedStep("Deploy to prod", cfg)).toBe(true);
  expect(gatedStep("Restart the daemon", cfg)).toBe(true);
  expect(gatedStep("Write the failing test for the parser", cfg)).toBe(false);
});

test("readPlansCfg: gate patterns and the active window are config; a bad regex keeps the default", () => {
  expect(readPlansCfg({ gatedStepPatterns: ["\\bship\\b"], activeWindowMinutes: 10 })).toMatchObject({ gatedStepPatterns: ["\\bship\\b"], activeWindowMinutes: 10 });
  expect(readPlansCfg({ gatedStepPatterns: ["(unclosed"], activeWindowMinutes: -3 })).toMatchObject({
    gatedStepPatterns: DEFAULT_PLANS_CFG.gatedStepPatterns,
    activeWindowMinutes: DEFAULT_PLANS_CFG.activeWindowMinutes,
  });
});

test("repoOf: a worktree and its main checkout are one repository; the main checkout is the first worktree", () => {
  const main = repo();
  const wt = worktree(main, "booking-timeline");
  expect(repoOf(wt).key).toBe(repoOf(main).key);
  expect(repoOf(wt).main).toBe(main);
  expect(mainWorktreeOf(wt)).toBe(main);
  expect(commonDirOf(wt)).toBe(repoOf(main).key);
  const lone = realpathSync(mkdtempSync(join(tmpdir(), "neo-not-repo-")));
  expect(repoOf(lone)).toEqual({ key: lone, main: lone });
  expect(mainWorktreeOf(lone)).toBe(lone);
  expect(commonDirOf(lone)).toBeUndefined();
});

test("main worktree and common directory each need only their own Git read", () => {
  const calls: string[] = [];
  const read = (_folder: string, args: string[]) => {
    calls.push(args[0]!);
    if (args[0] === "worktree") return "worktree /project \nbranch refs/heads/main\n\nworktree /lane\n";
    return "/project /.git\n";
  };
  expect(mainWorktreeOf("/lane", read)).toBe("/project ");
  expect(calls).toEqual(["worktree"]);
  expect(commonDirOf("/lane", read)).toBe("/project /.git");
  expect(calls).toEqual(["worktree", "rev-parse"]);
});

test("AC1: the judge reads current progress and a stale review cannot queue work", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  put(dir, PLAN, DONE); // ticked by a session after the last run end: the row still says 1/2
  const plan = row(ledger, dir, PLAN);
  const verdict = judgeExecute(deps, plan);
  if (verdict.kind !== "done") throw new Error(`Expected done, got ${verdict.kind}`);
  expect(verdictText(verdict)).toContain("already done");
  expect(verdictText(verdict)).toContain("2/2");
  expect(await build(deps, plan)).toMatchObject({ ok: false, text: expect.stringContaining("changed") });
  expect(submitted).toHaveLength(0);
  expect(row(ledger, dir, PLAN).status).toBe("sent");
});

test("AC1: only operator-gated boxes left → done, and the reply names how many are gated", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, GATED);
  await seen(deps, dir, "gold");
  const plan = reviewedCard(ledger, dir, "gold", PLAN, GATED);
  const r = await build(deps, plan);
  expect(r.ok).toBe(false);
  expect(r.text).toContain("1/3");
  expect(r.text).toContain("2 operator-gated");
  expect(submitted).toHaveLength(0);
});

test("AC2: Run anyway skips only the done check", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, DONE);
  const plan = reviewedCard(ledger, dir, "gold", PLAN, DONE);
  const first = await build(deps, plan);
  expect(first).toMatchObject({ ok: false, offer: "anyway" });
  expect(submitted).toHaveLength(0);
  const r = await build(deps, plan, "anyway");
  expect(r.ok).toBe(true);
  expect(submitted).toHaveLength(1);
  expect(row(ledger, dir, PLAN)).toMatchObject({ status: "executing", todoId: 1 });
});

test("ADR-0072: an Execute is big, by an engine rule", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  await build(deps, row(ledger, dir, PLAN));
  expect(submitted[0]).toMatchObject({ engineSize: "big" });
});

test("AC3: a todo queued for the plan in ANOTHER worktree of the same repo → busy, no second todo", async () => {
  const main = repo();
  put(main, PLAN, OPEN);
  commit(main);
  const wt = worktree(main, "booking-timeline");
  const { ledger, deps, submitted } = rig();
  put(main, PLAN, OPEN + "\nedited on dev\n");
  await seen(deps, main, "eticket-v3");
  put(wt, PLAN, OPEN + "\nedited in the worktree\n"); // the worktree sends its own card
  await seen(deps, wt, "booking-timeline");
  ledger.addTodo({ project: main, folder: main, brief: `Execute the plan at ${PLAN} task by task.`, workClass: "interactive", createdBy: "operator", planId: row(ledger, main, PLAN).id });
  const r = await build(deps, row(ledger, wt, PLAN));
  expect(r.ok).toBe(false);
  expect(r.text).toContain("already queued");
  expect(r.text).toContain("#1");
  expect(r.text).toContain(main);
  expect(submitted).toHaveLength(0);
  expect(row(ledger, wt, PLAN).status).toBe("sent"); // a refusal leaves the plan as it was
});

test("AC3: an active todo whose brief names the plan (no plan row) → busy", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "eticket-v3");
  const t = ledger.addTodo({ project: dir, folder: dir, brief: `Build phase 7 from ${PLAN}`, workClass: "interactive", createdBy: "company" });
  ledger.updateTodo(t.id, { status: "running", startedAt: Date.now() });
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.text).toContain("already running");
  expect(r.text).toContain(`#${t.id}`);
  expect(submitted).toHaveLength(0);
});

test("AC3: a finished todo for the plan is not busy (only active todos count)", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const t = ledger.addTodo({ project: dir, folder: dir, brief: `Execute the plan at ${PLAN}`, workClass: "interactive", createdBy: "operator" });
  ledger.updateTodo(t.id, { status: "done", endedAt: 1 });
  expect((await build(deps, row(ledger, dir, PLAN))).ok).toBe(true);
  expect(submitted).toHaveLength(1);
});

test("AC3: a live session of the same repo executing the plan (named in its order) → busy, names the session", async () => {
  const main = repo();
  put(main, PLAN, OPEN);
  const { ledger, registry, deps, submitted } = rig();
  await seen(deps, main, "eticket-v3");
  const s = registry.add({ id: "o1", source: "neo", folder: main, task: `execute ${PLAN} on dev`, chatId: 1, createdAt: Date.now() }, Date.now());
  registry.setStatus(s.id, "running");
  const r = await build(deps, row(ledger, main, PLAN));
  expect(r.ok).toBe(false);
  expect(r.text).toContain(`session ${s.name}`);
  expect(submitted).toHaveLength(0);
});

test("AC3: a live session that ticked the file within the active window → busy; outside the window → not", async () => {
  const dir = repo();
  const { ledger, registry, deps } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "eticket-v3");
  const s = registry.add({ id: "o1", source: "neo", folder: dir, task: "work the agency backlog", chatId: 1, createdAt: Date.now() }, Date.now());
  registry.setStatus(s.id, "running");
  const plan = row(ledger, dir, PLAN); // 1/2 ticked, just updated
  const now = Date.now();
  expect(judgeExecute(deps, plan, { now })).toMatchObject({ kind: "busy" });
  expect(judgeExecute(deps, plan, { now: now + (DEFAULT_PLANS_CFG.activeWindowMinutes + 1) * 60_000 })).toMatchObject({ kind: "run" });
});

test("AC5: a worktree card explains the main checkout target and requires its own review", async () => {
  const main = repo();
  put(main, PLAN, OPEN);
  commit(main);
  const wt = worktree(main, "booking-timeline");
  const { ledger, deps, submitted } = rig();
  put(wt, PLAN, OPEN + "\n"); // the worktree sent the plan last
  await seen(deps, wt, "booking-timeline");
  const canonical = reviewedCard(ledger, main, "booking-timeline", PLAN, OPEN);
  const worktreePlan = row(ledger, wt, PLAN);
  expect(judgeExecute(deps, worktreePlan)).toMatchObject({ kind: "run", folder: main, path: PLAN });
  const redirected = await build(deps, worktreePlan);
  expect(redirected.ok).toBe(false);
  expect(redirected.text).toContain(main);
  expect(submitted).toHaveLength(0);
  const r = await build(deps, canonical);
  expect(r.ok).toBe(true);
  expect(submitted[0]!.project).toBe(main);
  const target = row(ledger, main, PLAN); // registered for the folder that runs it
  expect(submitted[0]!.planId).toBe(target.id);
  expect(target).toMatchObject({ status: "executing", todoId: 1 });
  expect(row(ledger, wt, PLAN)).toMatchObject({ status: "sent" });
  expect(r.text).toContain(PLAN);
});

test("AC5: a plan that exists only on the worktree's branch runs in that worktree, and the reply says why", async () => {
  const main = repo();
  const wt = worktree(main, "booking-timeline");
  const { ledger, deps, submitted } = rig();
  put(wt, PLAN, OPEN);
  await seen(deps, wt, "booking-timeline");
  const r = await build(deps, row(ledger, wt, PLAN));
  expect(r.ok).toBe(true);
  expect(submitted[0]!.project).toBe(wt);
  expect(r.text).toContain(wt);
  expect(r.text).toContain("only");
});

test("AC6: the judge resolves a spec to its one open plan and the target needs its own review", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, SPEC, SPEC_BODY);
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const spec = row(ledger, dir, SPEC);
  expect(judgeExecute(deps, spec)).toMatchObject({ kind: "run", folder: dir, path: PLAN });
  expect(await build(deps, spec)).toMatchObject({ ok: false, text: expect.stringContaining(PLAN) });
  expect(submitted).toHaveLength(0);
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.ok).toBe(true);
  expect(submitted[0]!.brief).toContain(PLAN);
  expect(submitted[0]!.planId).toBe(row(ledger, dir, PLAN).id);
  expect(r.text).toContain(PLAN);
});

test("AC6: a spec whose plans are all done → done; one with several open plans → choose, nothing queued", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, SPEC, SPEC_BODY);
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  put(dir, PLAN, DONE);
  const done = await build(deps, row(ledger, dir, SPEC));
  expect(done.text).toContain("already done");
  put(dir, PLAN, OPEN);
  put(dir, "docs/superpowers/plans/2026-10-12-phase-8.md", `# Phase 8\nSpec: ${SPEC}\n- [ ] a\n`);
  const choose = await build(deps, row(ledger, dir, SPEC));
  expect(choose.ok).toBe(false);
  expect(choose.text).toContain("2026-10-12-phase-8.md");
  expect(choose.text).toContain("2026-10-11-phase-7.md");
  expect(submitted).toHaveLength(0);
});

test("AC6: a spec with no plan runs itself; then Execute on the plan it later gets is busy (one unit)", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, SPEC, SPEC_BODY);
  await seen(deps, dir, "gold");
  expect((await build(deps, row(ledger, dir, SPEC))).ok).toBe(true);
  expect(submitted[0]!.brief).toContain(SPEC);
  put(dir, PLAN, OPEN); // the spec's run writes the plan; its card arrives
  await seen(deps, dir, "gold");
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.ok).toBe(false);
  expect(r.text).toContain("#1");
  expect(submitted).toHaveLength(1);
});

test("AC3: the engine's own row writes (a card send, a refused tap) are not 'ticked' — only the file's mtime is", async () => {
  const dir = repo();
  const { ledger, registry, deps } = rig();
  put(dir, PLAN, OPEN);
  const old = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(join(dir, PLAN), old, old); // the session last touched the plan two hours ago
  await seen(deps, dir, "eticket-v3"); // the row is written now
  const s = registry.add({ id: "o1", source: "neo", folder: dir, task: "work the agency backlog", chatId: 1, createdAt: Date.now() }, Date.now());
  registry.setStatus(s.id, "running");
  expect(judgeExecute(deps, row(ledger, dir, PLAN))).toMatchObject({ kind: "run" });
});

// Roadmap step 5 / 3: a plan file with no checkboxes takes its progress from the spec it names (the
// W1/W2 plans: "Progress is ticked in the spec's §N"). A plan with no steps never counted as finished,
// so a tap on its card after the phase was done queued a pointless todo.
const SPEC_PLAN = `# W1 plan\n\n**Spec:** \`${SPEC}\`\n\nProgress is ticked in the spec's section 12; this file has no boxes.\n`;
const SPEC_TICKED = "# Parity design\n\n## 12 Tasks\n- [x] T1\n- [x] T2\n";
const SPEC_OPEN = "# Parity design\n\n## 12 Tasks\n- [x] T1\n- [ ] T2\n";

test("step 5 / 3: a plan without boxes is done when the spec it names is finished — Execute answers done, queues nothing", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, SPEC_PLAN);
  put(dir, SPEC, SPEC_OPEN);
  await seen(deps, dir, "gold");
  put(dir, SPEC, SPEC_TICKED);
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.ok).toBe(false);
  expect(r.text).toContain("already done");
  expect(r.text).toContain("2/2");
  expect(r.offer).toBe("anyway");
  expect(submitted).toHaveLength(0);
});

test("step 5 / 3: while the named spec has open steps the plan without boxes runs", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, SPEC_PLAN);
  put(dir, SPEC, SPEC_OPEN);
  await seen(deps, dir, "gold");
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.ok).toBe(true);
  expect(submitted).toHaveLength(1);
});

test("step 5 / 3: a plan without boxes whose spec is finished at first sight is recorded done, not sent", async () => {
  const dir = repo();
  const { ledger, deps } = rig();
  put(dir, PLAN, SPEC_PLAN);
  put(dir, SPEC, SPEC_TICKED);
  await seen(deps, dir, "gold");
  expect(row(ledger, dir, PLAN).status).toBe("done");
});

test("step 5 / 3: a plan without boxes that names no spec with boxes is never finished", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, `# Prose only\n\nSpec: \`${SPEC}\`\n`);
  put(dir, SPEC, SPEC_BODY);
  await seen(deps, dir, "gold");
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.ok).toBe(true);
  expect(submitted).toHaveLength(1);
});

// Roadmap step 5 / 2: a plan is never marked done while it has open steps a worker may still do.
test("step 5 / 2: the Done tap is refused while the file has open steps; it works once they are ticked or gated", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const id = row(ledger, dir, PLAN).id;
  ledger.upsertPlan({ ...row(ledger, dir, PLAN), status: "executing" });
  const refused = await applyPlanAction(deps, id, "done");
  expect(refused.ok).toBe(false);
  expect(refused.text).toContain("1 open step");
  expect(row(ledger, dir, PLAN).status).toBe("executing");
  put(dir, PLAN, GATED);
  expect(await applyPlanAction(deps, id, "done")).toEqual({ ok: true, text: "Marked done" });
  expect(row(ledger, dir, PLAN).status).toBe("done");
  expect(submitted).toHaveLength(0);
});

// Roadmap step 5 / 4: "busy" names what holds the design and offers "run after it".
test("step 5 / 4: busy names the todo that holds the design and offers Run after it; the tap queues the build behind it", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const holder = ledger.addTodo({ project: dir, folder: dir, brief: `Execute the plan at ${PLAN} task by task.`, workClass: "interactive", createdBy: "operator" });
  const id = row(ledger, dir, PLAN).id;
  const busy = await build(deps, row(ledger, dir, PLAN), "execute");
  expect(busy.ok).toBe(false);
  expect(busy.text).toContain(`todo #${holder.id}`);
  expect(busy.text).toContain("Run after it");
  expect(busy.offer).toBe("after");
  expect(submitted).toHaveLength(0);
  const after = await build(deps, row(ledger, dir, PLAN), "after");
  expect(after.ok).toBe(true);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ planId: id });
  expect(row(ledger, dir, PLAN)).toMatchObject({ status: "executing" });
});

test("step 5 / 4: busy names the session that holds the design", async () => {
  const dir = repo();
  const { ledger, registry, deps } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const s = registry.add({ id: "o1", source: "neo", folder: dir, task: `Execute ${PLAN}`, chatId: 42, createdAt: 0 }, 0);
  registry.setStatus(s.id, "running");
  const r = await build(deps, row(ledger, dir, PLAN));
  expect(r.text).toContain(`session ${s.name}`);
  expect(r.offer).toBe("after");
});

test("step 5 / 4: Run after it does not skip the done check", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, DONE);
  const plan = reviewedCard(ledger, dir, "gold", PLAN, DONE);
  const r = await build(deps, plan, "after");
  expect(r.ok).toBe(false);
  expect(r.text).toContain("already done");
  expect(submitted).toHaveLength(0);
});

// Confined readers are authoritative for the entire design unit, including referenced specs.
test("private referenced specs govern first registration, completion, and changed/missing content", async () => {
  const { notePlanWritten } = await import("../src/engine/plans");
  const { finishedUnit } = await import("../src/engine/plan-execute");
  const { deps, ledger } = rig();
  const folder = "/synthetic-private-no-host-plan";
  const content = `# Plan\nProgress is in ${SPEC}`;
  const files = new Map([[PLAN, content], [SPEC, "- [x] complete\n"]]);
  deps.readPlan = (f, p, max) => { expect(f).toBe(folder); expect(max).toBe(deps.cfg.maxBytes); return files.get(p); };
  deps.git = (_f, args) => args[0] === "ls-files" ? `${PLAN}\0${SPEC}\0` : undefined;
  expect(finishedUnit(deps.cfg, folder, PLAN, content, deps.git, deps.readPlan)?.finished).toBe(true);
  const written = notePlanWritten(deps, { project: "neo", folder, chatId: 42 }, PLAN, { writtenContent: content, previousContent: null })!;
  await written.sent;
  expect(written.plan.status).toBe("done");
  files.set(SPEC, "- [ ] reopened\n");
  await onRunEndPlans(deps, { project: "neo", folder, chatId: 42 }, { paths: [PLAN] });
  expect(ledger.planByPath(folder, PLAN)?.status).toBe("sent");
  files.delete(SPEC);
  expect(finishedUnit(deps.cfg, folder, PLAN, content, deps.git, deps.readPlan)).toBeUndefined();
  deps.readPlan = () => { throw new Error("confined unavailable"); };
  expect(finishedUnit(deps.cfg, folder, PLAN, content, deps.git, deps.readPlan)).toBeUndefined();
});

test("private spec discovery, Execute choices, busy and after preserve the complete design unit", async () => {
  const { finishedUnit } = await import("../src/engine/plan-execute");
  const { registerPlan } = await import("../src/engine/plans");
  const { deps, ledger } = rig();
  const folder = "/synthetic-private-execute";
  const other = "docs/superpowers/plans/other.md";
  const files = new Map([[SPEC, SPEC_BODY], [PLAN, OPEN], [other, OPEN]]);
  deps.readPlan = (_f, path) => files.get(path);
  deps.git = (_f, args) => args[0] === "ls-files" ? `${PLAN}\0${other}\0` : undefined;
  const spec = registerPlan(ledger, { project: "neo", folder, path: SPEC, content: SPEC_BODY }).plan;
  const plan = registerPlan(ledger, { project: "neo", folder, path: PLAN, content: OPEN }).plan;
  expect(judgeExecute(deps, spec)).toMatchObject({ kind: "choose", plans: [{ path: PLAN }, { path: other }] });
  files.set(other, DONE);
  expect(judgeExecute(deps, spec)).toMatchObject({ kind: "run", path: PLAN, folder });
  ledger.addTodo({ project: "neo", folder, brief: `Build ${SPEC}`, workClass: "interactive", createdBy: "operator" });
  expect(judgeExecute(deps, plan).kind).toBe("busy");
  expect(judgeExecute(deps, plan, { after: true }).kind).toBe("run");
  files.set(PLAN, DONE);
  expect(judgeExecute(deps, plan, { after: true }).kind).toBe("done");
  expect(finishedUnit(deps.cfg, folder, SPEC, SPEC_BODY, deps.git, deps.readPlan)?.finished).toBe(true);
  files.delete(other);
  expect(finishedUnit(deps.cfg, folder, SPEC, SPEC_BODY, deps.git, deps.readPlan)).toBeUndefined();
  files.set(other, OPEN);
  expect(judgeExecute(deps, spec)).toMatchObject({ kind: "busy", path: other });
});

test("private reads never touch host text or metadata; trusted metadata preserves selection and recent-tick busy", async () => {
  const { registerPlan } = require("../src/engine/plans");
  const { deps, ledger, registry } = rig();
  const folder = "/synthetic-private-metadata";
  const main = "/synthetic-private-main";
  const originalRead = fs.readFileSync;
  const originalStat = fs.statSync;
  const attempts: string[] = [];
  const guard = (path: unknown) => {
    if (String(path).startsWith("/synthetic-private")) {
      attempts.push(String(path));
      throw new Error("host-private access forbidden");
    }
  };
  const read = spyOn(fs, "readFileSync").mockImplementation(((path: unknown, ...args: unknown[]) => { guard(path); return (originalRead as any)(path, ...args); }) as any);
  const stat = spyOn(fs, "statSync").mockImplementation(((path: unknown, ...args: unknown[]) => { guard(path); return (originalStat as any)(path, ...args); }) as any);
  try {
    deps.readPlan = (_f, path) => path === PLAN ? OPEN : undefined;
    deps.git = (_f, args) => args[0] === "rev-parse" ? "/trusted-common" : args[0] === "worktree" ? `worktree ${main}\n` : undefined;
    const plan = registerPlan(ledger, { project: "neo", folder, path: PLAN, content: OPEN }).plan;
    // Bounded text establishes presence; missing metadata never invents a recent tick.
    const session = registry.add({ id: "private-session", source: "neo", folder, task: "Implement the feature", chatId: 42, createdAt: 0 }, 0);
    registry.setStatus(session.id, "running");
    expect(judgeExecute(deps, plan)).toMatchObject({ kind: "run", folder: main });
    deps.planFileFacts = () => ({ exists: true, mtimeMs: 1000 });
    expect(judgeExecute(deps, plan, { now: 1001 }).kind).toBe("busy");
    deps.planFileFacts = () => { throw new Error("metadata unavailable"); };
    expect(judgeExecute(deps, plan).kind).toBe("unavailable");
    const { notePlanWritten } = await import("../src/engine/plans");
    deps.readPlan = (_f, path) => path === PLAN ? `Progress in ${SPEC}` : path === SPEC ? "- [x] complete" : undefined;
    expect(notePlanWritten(deps, { project: "neo", folder, chatId: 42 }, PLAN)).toBeUndefined();
    await onRunEndPlans(deps, { project: "neo", folder, chatId: 42 }, { paths: [PLAN] });
    expect(ledger.planByPath(folder, PLAN)?.source).toBe("external");
    expect(attempts).toEqual([]);
  } finally { read.mockRestore(); stat.mockRestore(); }
});

test("private reader consumer bounds reject oversized UTF-8 and incomplete referenced units", () => {
  const { planProgress, readPlanText } = require("../src/engine/plan-execute");
  const cfg = { ...DEFAULT_PLANS_CFG, maxBytes: 30 };
  expect(readPlanText("/private", PLAN, cfg.maxBytes, () => "é".repeat(20))).toBeUndefined();
  const content = `Progress in ${SPEC} and specs/missing.md`;
  expect(planProgress("/private", content, DEFAULT_PLANS_CFG, (_f: string, p: string) => p === SPEC ? "- [x] finished" : undefined).finished).toBe(false);
});

test("private Execute refuses unavailable reader before status or queue changes, while known missing keeps existing semantics", async () => {
  const { deps, ledger, submitted } = rig();
  const folder = "/synthetic-private-unavailable";
  const content = `Progress in ${SPEC}`;
  const plan = reviewedCard(ledger, folder, "neo", PLAN, content);
  deps.git = () => undefined;
  deps.readPlan = () => { throw new Error("private secret detail"); };
  const result = await build(deps, plan, "execute");
  expect(result.ok).toBe(false);
  expect(result.text).toContain("unavailable");
  expect(result.text).not.toContain("secret detail");
  expect(submitted).toHaveLength(0);
  expect(ledger.planById(plan.id)?.status).toBe(plan.status);
  deps.readPlan = (_folder, path) => {
    if (path === PLAN) return content;
    throw new Error("referenced spec unavailable");
  };
  expect((await build(deps, plan, "after")).ok).toBe(false);
  expect(submitted).toHaveLength(0);
  expect(ledger.planById(plan.id)?.status).toBe(plan.status);
  deps.readPlan = () => undefined;
  expect(judgeExecute(deps, plan).kind).toBe("run");
  deps.cfg = { ...deps.cfg, maxBytes: 10 };
  deps.readPlan = () => "é".repeat(6);
  expect(judgeExecute(deps, plan).kind).toBe("unavailable");
});

test("private Done cannot settle unknown referenced progress and private registration enforces consumer byte bounds", async () => {
  const { notePlanWritten, registerPlan } = await import("../src/engine/plans");
  const { deps, ledger } = rig();
  const folder = "/synthetic-private-done";
  const content = `Progress in ${SPEC}`;
  const plan = registerPlan(ledger, { project: "neo", folder, path: PLAN, content }).plan;
  ledger.upsertPlan({ ...plan, status: "executing" });
  deps.readPlan = (_f, path) => path === PLAN ? content : undefined;
  expect((await applyPlanAction(deps, plan.id, "done")).ok).toBe(false);
  expect(ledger.planById(plan.id)?.status).toBe("executing");
  deps.readPlan = () => { throw new Error("private secret detail"); };
  const unknown = await applyPlanAction(deps, plan.id, "done");
  expect(unknown.ok).toBe(false);
  expect(unknown.text).not.toContain("secret detail");
  expect(ledger.planById(plan.id)?.status).toBe("executing");
  deps.readPlan = (_f, path) => path === PLAN ? content : "- [x] done";
  expect((await applyPlanAction(deps, plan.id, "done")).ok).toBe(true);
  ledger.upsertPlan({ ...ledger.planById(plan.id)!, status: "executing" });
  deps.readPlan = () => undefined;
  expect((await applyPlanAction(deps, plan.id, "done")).ok).toBe(true);
  deps.cfg = { ...deps.cfg, maxBytes: 10 };
  deps.readPlan = () => "é".repeat(6);
  expect(notePlanWritten(deps, { project: "neo", folder, chatId: 42 }, "plans/oversized.md")).toBeUndefined();
  expect(ledger.planByPath(folder, "plans/oversized.md")).toBeUndefined();
});

test("planDepsFrom preserves supplied confined Git, text and metadata dependencies", async () => {
  const { planDepsFrom } = await import("../src/engine/plans");
  const { finishedUnit } = await import("../src/engine/plan-execute");
  const { ledger } = rig();
  const folder = "/synthetic-private-factory";
  const git: NonNullable<PlanDeps["git"]> = (f, args) => {
    expect(f).toBe(folder);
    expect(args[0]).toBe("ls-files");
    return `${PLAN}\0`;
  };
  const readPlan: NonNullable<PlanDeps["readPlan"]> = (f, p, maxBytes) => {
    expect(f).toBe(folder);
    expect(maxBytes).toBe(DEFAULT_PLANS_CFG.maxBytes);
    if (p !== PLAN) throw new Error("unexpected private read");
    return DONE;
  };
  const planFileFacts: NonNullable<PlanDeps["planFileFacts"]> = () => ({ exists: true });
  const deps = planDepsFrom({ ledger, git, readPlan, planFileFacts }, undefined);
  expect(deps.git).toBe(git);
  expect(deps.readPlan).toBe(readPlan);
  expect(deps.planFileFacts).toBe(planFileFacts);
  expect(finishedUnit(deps.cfg, folder, SPEC, SPEC_BODY, deps.git, deps.readPlan)?.finished).toBe(true);
});

test("private Done requires complete referenced progress including readable zero-step specs", async () => {
  const { registerPlan } = await import("../src/engine/plans");
  const { deps, ledger, submitted } = rig();
  const folder = "/synthetic-private-incomplete-progress";
  const incomplete = "docs/superpowers/specs/incomplete.md";
  const content = `Progress in ${SPEC} and ${incomplete}`;
  const plan = registerPlan(ledger, { project: "neo", folder, path: PLAN, content }).plan;
  ledger.upsertPlan({ ...plan, status: "executing" });
  const files = new Map([[PLAN, content], [SPEC, "- [x] complete"], [incomplete, "# Readable spec with no steps yet"]]);
  deps.readPlan = (_folder, path) => files.get(path);
  const refused = await applyPlanAction(deps, plan.id, "done");
  expect(refused.ok).toBe(false);
  expect(ledger.planById(plan.id)?.status).toBe("executing");
  expect(submitted).toHaveLength(0);
  files.set(SPEC, "# Also incomplete");
  expect((await applyPlanAction(deps, plan.id, "done")).ok).toBe(false);
  expect(ledger.planById(plan.id)?.status).toBe("executing");
  files.set(SPEC, "- [x] complete");
  files.set(incomplete, "- [x] complete");
  expect((await applyPlanAction(deps, plan.id, "done")).ok).toBe(true);
  expect(ledger.planById(plan.id)?.status).toBe("done");
  expect(submitted).toHaveLength(0);
});
test('finished spec uses semantic inventory and no synchronous Git escape',async()=>{
 const {finishedUnit}=await import('../src/engine/plan-execute');const {DEFAULT_PLANS_CFG}=await import('../src/engine/plans');
 const spec='specs/semantic.md',plan='plans/semantic.md';let lists=0;
 const progress=finishedUnit(DEFAULT_PLANS_CFG,'/private',spec,'# Spec',()=>{throw Error('host Git forbidden');},(_folder,path)=>path===plan?`# Plan\n${spec}\n- [x] complete`:undefined,(_folder,globs)=>{lists++;expect(globs).toEqual(DEFAULT_PLANS_CFG.paths);return [plan];});
 expect(progress?.finished).toBe(true);expect(lists).toBe(1);
});

test("versioned plan cards refuse unregistered edits or unavailable files before starting work", async () => {
  const dir = repo();
  const { ledger, deps, submitted } = rig();
  put(dir, PLAN, OPEN);
  await seen(deps, dir, "gold");
  const plan = row(ledger, dir, PLAN);
  put(dir, PLAN, OPEN + "\n- [ ] added after review\n");
  for (const action of ["approve", "execute", "anyway", "after"] as const) {
    const result = await applyPlanAction(deps, plan.id, action, plan.version);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("changed");
  }
  put(dir, PLAN, OPEN);
  for (const readPlan of [() => undefined, () => { throw Error("offline"); }, () => "x".repeat(deps.cfg.maxBytes + 1)]) {
    expect((await applyPlanAction({ ...deps, readPlan }, plan.id, "approve", plan.version)).ok).toBe(false);
  }
  expect(submitted).toHaveLength(0);
  expect(row(ledger, dir, PLAN).status).toBe("sent");
  put(dir, PLAN, OPEN.replace("[x]", "[ ]"));
  expect((await applyPlanAction(deps, plan.id, "approve", plan.version)).ok).toBe(false);
  expect(submitted).toHaveLength(0);
  put(dir, PLAN, OPEN);
  expect((await applyPlanAction(deps, plan.id, "approve", plan.version)).ok).toBe(true);
  expect(submitted).toHaveLength(1);
});

test("a versioned worktree card cannot start a different main checkout plan", async () => {
  const main = repo();
  put(main, PLAN, OPEN);
  commit(main);
  const wt = worktree(main, "review-copy");
  const { ledger, deps, submitted } = rig();
  put(wt, PLAN, OPEN + "\n- [ ] worktree only\n");
  await seen(deps, wt, "gold");
  const plan = row(ledger, wt, PLAN);
  expect((await applyPlanAction(deps, plan.id, "approve", plan.version)).ok).toBe(false);
  expect(submitted).toHaveLength(0);
  expect(ledger.planByPath(main, PLAN)).toBeUndefined();
});
