// P6 Task 6.1 (spec §9, AC6.1–AC6.4): one read model per project — what runs now, its queue, git and
// GitHub state, open decisions, plans, attention items, recent threads, restart-gated work, health.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { reconcile } from "../src/engine/attention";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { readProjectsCfg } from "../src/engine/producers/git";
import { projectDeps, projectView, renderProject, projectSummary, projectHealth, type ProjectViewDeps } from "../src/engine/project-view";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { Order } from "../src/types";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const git = (dir: string, ...a: string[]) => spawnSync("git", ["-c", "commit.gpgsign=false", "-C", dir, ...a], { encoding: "utf8" });
const NOW = 10_000_000;

function order(folder: string, task = "fare list port"): Order {
  return { id: crypto.randomUUID(), source: "neo", folder, task, chatId: 0, createdAt: 1 };
}

/** A repo `gold`: main pushed once then 1 commit ahead of its upstream, branch dev one commit behind
 *  main, 1 untracked file, 1 linked worktree. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "neo-pv-"));
  made.push(root);
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", remote);
  const dir = join(root, "gold");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "first");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  writeFileSync(join(dir, "b.txt"), "b");
  git(dir, "add", "b.txt");
  git(dir, "commit", "-q", "-m", "fix fees");
  git(dir, "branch", "dev", "HEAD~1");
  git(dir, "worktree", "add", "-q", "-b", "feat/ota", join(root, "gold-ota"));
  writeFileSync(join(dir, "wip.txt"), "wip");
  return { root, dir };
}

function setup(o: { read?: GitRead; projects?: unknown } = {}) {
  const { root, dir } = repo();
  const neo = join(root, "neo");
  mkdirSync(neo);
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const deps: ProjectViewDeps = {
    ledger,
    registry,
    read: o.read ?? createGitRead({ timeoutMs: 10_000 }),
    projects: readProjectsCfg(o.projects ?? { gold: { driftPairs: [["main", "dev"]] } }),
    neoFolder: neo,
  };
  return { deps, ledger, registry, dir, neo, root };
}

const failing: GitRead = {
  git: async () => ({ ok: false, out: "", err: "boom" }),
  gh: async () => ({ ok: false, out: "", err: "boom" }),
};

test("now: the project's open session — its state, its line and the thread it works", async () => {
  const s = setup();
  const sess = s.registry.add(order(s.dir), NOW - 60_000);
  s.ledger.insertThread({ id: 77, origin: "operator", title: "fix the fare list", state: "waiting", createdAt: NOW - 1000, project: "gold", folder: s.dir });
  s.registry.deliver(sess.id, { msgId: 77, threadId: 77 });
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.name).toBe("gold");
  expect(v.folder).toBe(s.dir);
  expect(v.now?.state).toBe("starting"); // registered, no worker attached yet
  expect(v.now?.line).toStartWith("starting");
  expect(v.now?.thread).toMatchObject({ id: 77, ref: "m25", title: "fix the fare list", state: "waiting" });
});

test("no open session → now is null", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  expect((await projectView(s.deps, "gold", NOW))!.now).toBeNull();
});

test("queue: the project's running and queued todos, positions per queue; other projects' todos excluded", async () => {
  const s = setup();
  const add = (folder: string, brief: string) => s.ledger.addTodo({ project: basename(folder), folder, brief, workClass: "interactive", createdBy: "operator" }, NOW);
  const t1 = add(s.dir, "admin fees");
  add(s.dir, "ota server");
  add("/elsewhere/other", "not ours");
  s.ledger.updateTodo(t1.id, { status: "running", startedAt: NOW });
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.queue.map((t) => [t.title, t.status, t.position])).toEqual([
    ["admin fees", "running", 0],
    ["ota server", "queued", 1],
  ]);
});

test("git: branch, last commit, unpushed, dirty, drift, worktrees — read live", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect(g.error).toBeUndefined();
  expect(g.branch).toBe("main");
  expect(g.lastCommit).toMatch(/^[0-9a-f]{7,} fix fees$/);
  expect(typeof g.lastCommitAt).toBe("number");
  expect(g.unpushed).toBe(1);
  expect(g.dirty).toBe(1);
  expect(g.drift).toEqual({ from: "main", to: "dev", ahead: 1 });
  expect(g.worktrees).toBe(1);
});

test("git: no deployedVersionUrl → undeployed absent; no driftPairs → drift absent", async () => {
  const s = setup({ projects: {} });
  s.ledger.recordOrder(order(s.dir));
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect("undeployed" in g).toBe(false);
  expect("drift" in g).toBe(false);
});

test("git: a failed read leaves the fields out and names the error; projectView never throws", async () => {
  const s = setup({ read: failing });
  s.ledger.recordOrder(order(s.dir));
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect(g.branch).toBeUndefined();
  expect(g.unpushed).toBeUndefined();
  expect(g.dirty).toBeUndefined();
  expect(g.worktrees).toBeUndefined();
  expect(g.error).toContain("could not read");
  expect(g.error).toContain("branch");
  const throwing: GitRead = { git: async () => { throw new Error("spawn failed"); }, gh: async () => { throw new Error("x"); } };
  const t = setup({ read: throwing });
  t.ledger.recordOrder(order(t.dir));
  expect((await projectView(t.deps, "gold", NOW))!.git.error).toContain("could not read");
});

test("github: the counts of the gh:<project> scan meta, its last good scan and its error", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  expect((await projectView(s.deps, "gold", NOW))!.github).toEqual({ prs: 0, ciFailed: 0, issues: 0, alerts: 0 });
  s.ledger.setMeta(
    "gh:gold",
    { lastScanAt: 950, lastGoodAt: 900, github: true, error: "rate limited", counts: { pr_open: 1, pr_review_requested: 1, ci_failed: 1, issue_open: 4, dependabot: 1, secret_scanning: 1, unpushed: 3 } },
    950,
  );
  expect((await projectView(s.deps, "gold", NOW))!.github).toEqual({ prs: 2, ciFailed: 1, issues: 4, alerts: 2, scannedAt: 900, error: "rate limited" });
});

test("decisions: the project's open decisions with age and thread ref; others excluded", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const id = s.ledger.openDecision({ kind: "decision", project: "gold", question: "ship fee change to prod?", cause: { msgId: 40, threadId: 36 } }, NOW - 3000);
  s.ledger.openDecision({ kind: "decision", project: "other", question: "not ours" }, NOW);
  expect((await projectView(s.deps, "gold", NOW))!.decisions).toEqual([{ id, question: "ship fee change to prod?", ageMs: 3000, ref: "m10" }]);
});

test("plans: title, status, steps and thread ref; a plan whose file was deleted keeps its status and reads 'file missing'", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  mkdirSync(join(s.dir, "docs/plans"), { recursive: true });
  writeFileSync(join(s.dir, "docs/plans/ota.md"), "# OTA server");
  const base = { project: "gold", folder: s.dir, sha256: "x" };
  const kept = s.ledger.upsertPlan({ ...base, path: "docs/plans/ota.md", title: "OTA server", status: "sent", stepsTotal: 3, stepsDone: 0 });
  const gone = s.ledger.upsertPlan({ ...base, path: "docs/plans/fare.md", title: "Fare list port", status: "executing", stepsTotal: 12, stepsDone: 7, threadId: 36 });
  const plans = (await projectView(s.deps, "gold", NOW))!.plans;
  const byId = new Map(plans.map((p) => [p.id, p]));
  expect(byId.get(gone.id)).toMatchObject({ title: "Fare list port", status: "executing", steps: "7/12", ref: "m10", fileMissing: true });
  expect(byId.get(gone.id)!.line).toContain("file missing");
  expect(byId.get(kept.id)!.fileMissing).toBeUndefined();
  expect(byId.get(kept.id)!.line).not.toContain("file missing");
});

test("attention: open items of the project, severity then age, each with its actions", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const d = { project: "gold", folder: s.dir, source: "git" as const, title: "t" };
  reconcile(s.ledger, "git", "gold", [
    { ...d, kind: "unpushed", key: "main", severity: "normal", title: "main is 1 ahead" },
    { ...d, kind: "dirty", key: s.dir, severity: "high", title: "uncommitted" },
  ], NOW - 5000);
  reconcile(s.ledger, "git", "other", [{ ...d, project: "other", kind: "unpushed", key: "x", severity: "high" }], NOW);
  const a = (await projectView(s.deps, "gold", NOW))!.attention;
  expect(a.map((x) => [x.title, x.severity])).toEqual([["uncommitted", "high"], ["main is 1 ahead", "normal"]]);
  expect(a[0]!.actions).toEqual(["todo", "snooze", "dismiss"]);
  expect(a[0]!.ageMs).toBe(5000);
});

test("threads: the project's newest 10", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  for (let i = 1; i <= 12; i++) s.ledger.insertThread({ id: i, origin: "operator", title: `t${i}`, state: "done", createdAt: NOW - 1000 + i, project: "gold", folder: s.dir });
  s.ledger.insertThread({ id: 99, origin: "operator", title: "other", state: "done", createdAt: NOW, project: "other" });
  const t = (await projectView(s.deps, "gold", NOW))!.threads;
  expect(t.length).toBe(10);
  expect(t[0]).toMatchObject({ id: 12, title: "t12", ref: "mc" });
});

test("restartGated: set for Neo's own folder from the open restart items; absent for other projects", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  s.ledger.recordOrder(order(s.neo));
  reconcile(s.ledger, "restart", "neo", [
    { project: "neo", folder: s.neo, source: "restart", kind: "restart_gated", key: "live-code", title: "live code differs from running code", detail: "abc fix", severity: "normal" },
  ], NOW);
  const neo = (await projectView(s.deps, "neo", NOW))!;
  expect(neo.restartGated).toEqual([{ key: "live-code", title: "live code differs from running code", detail: "abc fix" }]);
  expect("restartGated" in (await projectView(s.deps, "gold", NOW))!).toBe(false);
});

test("an unknown project → undefined; a known folder with no data → health unknown", async () => {
  const s = setup();
  expect(await projectView(s.deps, "ghost", NOW)).toBeUndefined();
  expect(projectSummary(s.deps, "ghost", NOW)).toBeUndefined();
  s.ledger.recordOrder(order(s.dir));
  expect((await projectView(s.deps, "gold", NOW))!.health).toBe("unknown");
});

test("health table (pure)", () => {
  const base = { healthUrl: undefined, probe: undefined, needs: 0, hasData: true };
  expect(projectHealth(base)).toBe("ok");
  expect(projectHealth({ ...base, hasData: false })).toBe("unknown");
  expect(projectHealth({ ...base, needs: 1 })).toBe("attention");
  expect(projectHealth({ ...base, healthUrl: "https://x", probe: { at: 1, ok: false }, needs: 1 })).toBe("down");
  expect(projectHealth({ ...base, healthUrl: "https://x", probe: { at: 1, ok: true } })).toBe("ok");
  // A failed probe without a configured healthUrl is not "down" (the URL was removed since).
  expect(projectHealth({ ...base, probe: { at: 1, ok: false } })).toBe("ok");
  // A configured URL that was never probed: no verdict yet.
  expect(projectHealth({ ...base, healthUrl: "https://x" })).toBe("ok");
});

test("health in the view: down from the probe meta when healthUrl is configured; attention only on a needs-you item (ADR-0065)", async () => {
  const s = setup({ projects: { gold: { healthUrl: "https://gold.example/health" } } });
  s.ledger.recordOrder(order(s.dir));
  // A high housekeeping item (files left uncommitted) does not raise the badge.
  reconcile(s.ledger, "git", "gold", [{ project: "gold", folder: s.dir, source: "git", kind: "dirty", key: s.dir, title: "u", severity: "high" }], NOW);
  expect((await projectView(s.deps, "gold", NOW))!.health).toBe("ok");
  reconcile(s.ledger, "engine", "gold", [{ project: "gold", folder: s.dir, source: "engine", kind: "thread_failed", key: "t1", title: "run failed", severity: "normal" }], NOW);
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.health).toBe("attention");
  expect(v.needsYou.map((i) => i.kind)).toEqual(["attention"]);
  expect(v.attention.map((a) => [a.kind, a.cls])).toEqual([["dirty", "housekeeping"], ["thread_failed", "needs_you"]]);
  s.ledger.setMeta("probe:gold", { at: NOW, ok: false, error: "503" }, NOW);
  expect((await projectView(s.deps, "gold", NOW))!.health).toBe("down");
});

test("projectSummary: name, folder, state/line, queue count, open attention by severity, health — no git", () => {
  const s = setup();
  s.registry.add(order(s.dir), NOW - 1000);
  s.ledger.addTodo({ project: "gold", folder: s.dir, brief: "admin fees", workClass: "interactive", createdBy: "operator" }, NOW);
  const d = { project: "gold", folder: s.dir, source: "git" as const, title: "t" };
  reconcile(s.ledger, "git", "gold", [
    { ...d, kind: "dirty", key: "a", severity: "high" },
    { ...d, kind: "unpushed", key: "b", severity: "normal" },
    { ...d, kind: "unpushed", key: "c", severity: "normal" },
  ], NOW);
  const sum = projectSummary(s.deps, "gold", NOW)!;
  expect(sum).toMatchObject({ name: "gold", folder: s.dir, queue: 1, attention: { high: 1, normal: 2, low: 0 }, needs: 0, housekeeping: 3, health: "ok" });
  expect(sum.state).toBe("starting");
  expect(sum.line).toStartWith("starting");
  expect("git" in sum).toBe(false);
});

test("readProjectsCfg keeps healthUrl, deployedVersionUrl, deployedVersionPath, deployBranch; drops malformed ones", () => {
  const cfg = readProjectsCfg({
    gold: { healthUrl: "https://h", deployedVersionUrl: "https://v", deployedVersionPath: "version", deployBranch: "main" },
    bad: { healthUrl: 3, deployedVersionPath: "", deployBranch: ["x"] },
  });
  expect(cfg.gold).toEqual({ healthUrl: "https://h", deployedVersionUrl: "https://v", deployedVersionPath: "version", deployBranch: "main" });
  expect(cfg.bad).toEqual({});
});

const commit = (dir: string, file: string, msg: string) => {
  writeFileSync(join(dir, file), file);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", msg);
};

test("git: a never-pushed branch → unpushed left out, noUpstream set (never a false 0)", async () => {
  const s = setup({ projects: {} });
  s.ledger.recordOrder(order(s.dir));
  git(s.dir, "checkout", "-q", "-b", "feat/new");
  for (let i = 0; i < 5; i++) commit(s.dir, `n${i}.txt`, `new ${i}`);
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect(g.branch).toBe("feat/new");
  expect("unpushed" in g).toBe(false);
  expect(g.noUpstream).toBe(true);
  expect(g.error).toBeUndefined();
});

test("git: an upstream that is gone → noUpstream, unpushed left out; a detached HEAD → unpushed 0", async () => {
  const s = setup({ projects: {} });
  s.ledger.recordOrder(order(s.dir));
  git(s.dir, "checkout", "-q", "-b", "feat/gone");
  git(s.dir, "push", "-q", "-u", "origin", "feat/gone");
  git(s.dir, "push", "-q", "origin", "--delete", "feat/gone");
  git(s.dir, "fetch", "-q", "--prune");
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect(g.noUpstream).toBe(true);
  expect("unpushed" in g).toBe(false);
  git(s.dir, "checkout", "-q", "--detach");
  const d = (await projectView(s.deps, "gold", NOW))!.git;
  expect(d.branch).toBe("HEAD");
  expect(d.unpushed).toBe(0);
  expect("noUpstream" in d).toBe(false);
});

test("git: an empty for-each-ref answer (an ambiguous branch name) is 'not read', never 0", async () => {
  const real = createGitRead({ timeoutMs: 10_000 });
  const read: GitRead = {
    git: async (f, a) => (a.join(" ") === "rev-parse --abbrev-ref HEAD" ? { ok: true, out: "heads/main\n" } : real.git(f, a)),
    gh: real.gh,
  };
  const s = setup({ read, projects: {} });
  s.ledger.recordOrder(order(s.dir));
  const g = (await projectView(s.deps, "gold", NOW))!.git;
  expect("unpushed" in g).toBe(false);
  expect("noUpstream" in g).toBe(false);
  expect(g.error).toContain("unpushed");
});

test("git: worktrees count neither the main checkout, nor the folder itself, nor a prunable one", async () => {
  const s = setup({ projects: {} });
  s.ledger.recordOrder(order(s.dir));
  const tmp = join(s.root, "gold-tmp");
  git(s.dir, "worktree", "add", "-q", "-b", "feat/tmp", tmp);
  rmSync(tmp, { recursive: true, force: true }); // deleted by hand: git marks it prunable
  expect((await projectView(s.deps, "gold", NOW))!.git.worktrees).toBe(1);
  const ota = join(s.root, "gold-ota");
  s.ledger.recordOrder(order(ota));
  const g = (await projectView(s.deps, "gold-ota", NOW))!.git;
  expect(g.branch).toBe("feat/ota");
  expect(g.worktrees).toBe(0); // the linked worktree is the project: the main and itself are not "other worktrees"
});

test("health: a probe:<project> meta row alone is data (not unknown)", async () => {
  const s = setup({ projects: { gold: { healthUrl: "https://h" } } });
  s.ledger.recordOrder(order(s.dir));
  s.ledger.setMeta("probe:gold", { at: NOW, ok: true }, NOW);
  expect((await projectView(s.deps, "gold", NOW))!.health).toBe("ok");
});

test("plans: an old open plan still shows behind 60 newer finished ones", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const base = { project: "gold", folder: s.dir, sha256: "x", stepsTotal: 1, stepsDone: 0 };
  const open = s.ledger.upsertPlan({ ...base, path: "docs/plans/open.md", title: "still open", status: "sent", updatedAt: 1 });
  for (let i = 0; i < 60; i++) s.ledger.upsertPlan({ ...base, path: `docs/plans/d${i}.md`, title: `d${i}`, status: i % 2 ? "done" : "abandoned" });
  expect((await projectView(s.deps, "gold", NOW))!.plans.map((p) => p.id)).toEqual([open.id]);
});

test("decisions: a decision card carries its spec, so the console can show context, options and the recommendation (ADR-0049)", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const spec = { title: "Which first?", context: "Why it matters.", recommendation: "Least risk.", questions: [{ question: "Which first?", options: ["A", "B"], optionDetails: ["does a", "does b"], recommended: 0, multiSelect: false }] };
  s.ledger.openDecision({ kind: "decision", project: "gold", question: "Which first?", spec }, NOW - 1000);
  expect((await projectView(s.deps, "gold", NOW))!.decisions[0]!.spec).toEqual(spec);
});

test("decisions: matched by the project's folder too; ledger reads stay bounded", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const id = s.ledger.openDecision({ kind: "alert", folder: s.dir, question: "build failed" }, NOW - 10);
  expect((await projectView(s.deps, "gold", NOW))!.decisions.map((x) => x.id)).toEqual([id]);
  expect(s.ledger.openDecisionsFor("gold", s.dir, 1000).length).toBe(1);
});

test("folderNamed: exact basename only; LIKE wildcards in the name match nothing else", () => {
  const ledger = openLedger(":memory:");
  ledger.recordOrder(order("/home/gold_x"));
  ledger.recordOrder(order("/home/Gold"));
  ledger.recordOrder(order("/home/sub/gold"));
  expect(ledger.folderNamed("gold")).toBe("/home/sub/gold");
  expect(ledger.folderNamed("gold%")).toBeUndefined();
  expect(ledger.folderNamed("gold_x")).toBe("/home/gold_x");
  ledger.addTodo({ project: "new", folder: "/home/new", brief: "b", workClass: "interactive", createdBy: "operator" }, 1);
  expect(ledger.folderNamed("new")).toBe("/home/new");
});

// ADR-0043 (AC13): a project note on the dashboard names the project that sent it.
test("a project note on the dashboard carries its sender", async () => {
  const s = setup();
  s.registry.add(order(s.dir), NOW - 60_000);
  s.ledger.insertAttention({ project: "gold", folder: s.dir, source: "note", kind: "note_finding", key: "prod-ops:D1", title: "stale pnr", severity: "high", fromProject: "prod-ops" }, NOW - 1000);
  const v = (await projectView({ ...s.deps, read: failing }, "gold", NOW))!;
  expect(v.attention.find((a) => a.source === "note")).toMatchObject({ title: "stale pnr", fromProject: "prod-ops" });
});

// ── WCCA W2 review 8 (S.3): the project view carries the incident counts ──────────────────────────
test("review 8: projectView carries incident counts only when there are some; the Telegram view prints the line", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  expect((await projectView(s.deps, "gold", NOW))!.incidents).toBeUndefined();
  const row = s.ledger.upsertIncidentFromSource({ project: "gold", folder: s.dir, source: "engine-faults", env: "dev", fingerprint: "f1", title: "boom", count: 1, firstSeen: 1, lastSeen: 2 }, 2).row;
  s.ledger.updateIncident(row.id, { reopenedCount: 1 }, 3);
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.incidents).toEqual({ open: 1, reopened: 1, byState: { open: 1 } });
  expect(renderProject(v, NOW, { maxLines: 40 })).toContain("incidents: 1 open · 1 reopened");
  expect(renderProject({ ...v, incidents: undefined }, NOW, { maxLines: 40 })).not.toContain("incidents:");
});

// ── P1b T14 (ADR-0115 spec §6 1.6; S6.5): the project view carries the scorecard ──────────────────────
test("S6.5 the project view carries the scorecard when scorecard.enabled and the project has verified orders", async () => {
  const s = setup();
  const o = { ...order(s.dir), createdAt: NOW - 5000 };
  s.ledger.recordOrder(o);
  s.ledger.recordOutcome(o.id, "done", "s", NOW - 4000);
  s.ledger.setOrderStart(o.id, { todoId: 1, verifyMode: "observe" });
  s.ledger.setOrderEnd(o.id, { verdict: "ready" });
  // Off (absent or disabled): no field, the view as before.
  expect((await projectView({ ...s.deps, read: failing }, "gold", NOW))!.scorecard).toBeUndefined();
  expect((await projectView({ ...s.deps, read: failing, scorecard: { enabled: false, days: 7 } }, "gold", NOW))!.scorecard).toBeUndefined();
  const v = (await projectView({ ...s.deps, read: failing, scorecard: { enabled: true, days: 7 } }, "gold", NOW))!;
  expect(v.scorecard).toMatchObject({ project: "gold", days: 7, orders: 1, verdicts: { ready: 1 }, unreported: 0 });
  expect(renderProject(v, NOW, { maxLines: 40 })).toContain("scorecard: verdicts ready \u20661\u2069");
  // A project with no verified order in the window has no card.
  expect((await projectView({ ...s.deps, read: failing, scorecard: { enabled: true, days: 7 } }, "neo", NOW))!.scorecard).toBeUndefined();
  // projectDeps threads cfg.verify.scorecard; without verify config there is none.
  expect(projectDeps({ ledger: s.ledger, registry: s.registry, cfg: { verify: { ...DEFAULT_VERIFY_CFG, scorecard: { enabled: true, days: 3 } } }, neoFolder: s.neo, read: failing }).scorecard).toEqual({ enabled: true, days: 3 });
  expect(projectDeps({ ledger: s.ledger, registry: s.registry, cfg: {}, neoFolder: s.neo, read: failing }).scorecard).toBeUndefined();
});

test("grouped dependency rows leave the attention counts and the list; the group stands for them (ADR-0097)", async () => {
  const s = setup();
  s.registry.add(order(s.dir), NOW - 1000);
  const d = { project: "gold", folder: s.dir, source: "github" as const, title: "t" };
  reconcile(s.ledger, "github", "gold", [
    { ...d, kind: "pr_open", key: "1", title: "one", severity: "normal", facts: { pr: 1, grouped: 1 } },
    { ...d, kind: "pr_open", key: "2", title: "two", severity: "normal", facts: { pr: 2, grouped: 1 } },
    { ...d, kind: "pr_open", key: "3", title: "three", severity: "normal", facts: { pr: 3 } },
    { ...d, kind: "dep_updates", key: "main", title: "group", severity: "normal", facts: { count: 2 } },
  ], NOW);
  const sum = projectSummary(s.deps, "gold", NOW)!;
  expect(sum.attention).toEqual({ high: 0, normal: 2, low: 0 });
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.attention.map((a) => a.title).sort()).toEqual(["group", "three"]);
});

// ── WCCA W3 T20 (ADR-0097, spec 10.3; S.3): the view carries the PR links and the dependency groups ───
test("S.3: the project view has a Pull requests block and the dependency groups; the Telegram dashboard names them", async () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const link = s.ledger.upsertPrLink({ repo: "o/gold", number: 12, project: "gold", folder: s.dir, origin: "agent", title: "Fix fees", url: "u", headBranch: "fix", baseBranch: "main" }, 1);
  s.ledger.updatePrLink(link.id, { rounds: 1 }, 2);
  s.ledger.insertAttention({ project: "gold", folder: s.dir, source: "github", kind: "pr_open", key: "31", title: "PR #31", severity: "low", facts: { pr: 31, bot: 1, base: "main", grouped: 1, dep: "x", from: "1.0.0", to: "2.0.0", jump: "major", ci: "failure" } }, 1);
  const v = (await projectView(s.deps, "gold", NOW))!;
  expect(v.prs).toHaveLength(1);
  expect(v.prs![0]).toMatchObject({ number: 12, rounds: 1, state: "open" });
  expect(v.depGroups).toHaveLength(1);
  expect(v.depGroups![0]).toMatchObject({ base: "main", count: 1, major: 1, failing: 1 });
  s.ledger.insertAttention({ project: "gold", folder: s.dir, source: "github", kind: "dep_updates", key: "main", title: "1 dependency updates", severity: "low", facts: { count: 1, base: "main" } }, 1);
  const v2 = (await projectView(s.deps, "gold", NOW))!;
  expect(v2.attention.map((a) => a.kind)).toEqual(["dep_updates"]); // D.2: the group stands for its rows
  expect(v2.attention[0]!.actions).toEqual(["deps_test", "deps_test_all", "deps_handled", "snooze"]);
  expect(v2.attention[0]!.cls).toBe("housekeeping");
  const text = renderProject(v, NOW, { maxLines: 40 });
  expect(text).toContain("PRs: 1 linked");
  expect(text).toContain("dependency updates: 1");
  const s2 = setup();
  s2.ledger.recordOrder(order(s2.dir));
  const bare = (await projectView(s2.deps, "gold", NOW))!;
  expect(bare.prs).toBeUndefined();
  expect(bare.depGroups).toBeUndefined();
  expect(renderProject(bare, NOW, { maxLines: 40 })).not.toContain("PRs:");
});

test("the project summary carries one actionable blocker from the same needs-you list and hide never resolves it", () => {
  const s = setup();
  s.ledger.recordOrder(order(s.dir));
  const dec = s.ledger.openDecision({ kind: "decision", project: "gold", orderId: "first", question: "Issue #42 — choose a label" }, 1);
  const sameNumber = s.ledger.openDecision({ kind: "decision", project: "other", orderId: "second", question: "Issue #42 — choose a label" }, 2);
  const failed = s.ledger.addTodo({ project: "gold", folder: s.dir, brief: "Check search", workClass: "interactive", createdBy: "operator" }, 3);
  s.ledger.updateTodo(failed.id, { status: "failed", endedAt: 4 });
  const summary = () => projectSummary(s.deps, "gold", NOW);
  expect(summary()).toMatchObject({ needs: 2, next: { ref: `dec:${dec}`, why: "Issue #42 — choose a label", owner: "operator", action: "answer", since: 1 } });
  s.ledger.setPin(`dec:${dec}`, "unpinned", 5);
  expect(summary()).toMatchObject({ needs: 1, next: { ref: `todo:${failed.id}`, owner: "operator", since: 4 } });
  for (const id of [dec, sameNumber]) expect(s.ledger.decisionById(id)?.status).toBe("open");
});
