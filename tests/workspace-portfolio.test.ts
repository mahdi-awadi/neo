import { acceptanceDigest } from "../src/engine/acceptance";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { bindPortfolioPlan, bindPortfolioTodo, portfolioCommand, portfolioScope, readPortfolio, savePortfolio } from "../src/engine/workspace-portfolio";
import { portfolioFacts, portfolioView, recordPortfolioFollowups } from "../src/engine/workspace-portfolio-view";
import { registerPlan } from "../src/engine/plans";
import { policyHash, type ResolvedPolicy } from "../src/engine/verify-policy";
import type { PortfolioRoadmap } from "../src/engine/workspace-portfolio-types";

const paths: string[] = [];
const now = Date.parse("2027-01-01T12:00:00Z");
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function roadmap(): PortfolioRoadmap {
  return {
    stage: "build",
    milestones: [{ id: "m", title: "Winter release", due: "2027-01-01" }],
    epics: [{ id: "e", milestoneId: "m", title: "Storefront" }],
    tasks: [
      { id: "first", epicId: "e", title: "Remove duplicate", owner: "Team A", priority: "low", workKind: "bug", criteria: ["One row"], dependsOn: [] },
      { id: "next", epicId: "e", title: "Update flow", owner: "Team B", priority: "high", workKind: "ui", criteria: ["Use existing path"], dependsOn: ["first"] },
    ],
  };
}

function fixture() {
  const root = mkdtempSync(join(import.meta.dir, "portfolio-fixture-"));
  paths.push(root);
  const folder = join(root, "shop"), path = join(root, "state.db");
  mkdirSync(join(folder, ".git"), { recursive: true });
  const scope = portfolioScope("shop", folder)!;
  return { folder, path, scope };
}

test("roadmap persists, uses revision CAS and refuses an old checkout stamp", () => {
  const { scope, path, folder } = fixture();
  const db = openLedger(path);
  expect(readPortfolio(db, scope)).toMatchObject({ revision: 0, roadmap: { stage: "unplanned" } });
  expect(savePortfolio(db, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now)).toEqual({ revision: 1 });
  expect(() => savePortfolio(db, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now)).toThrow();
  const reopened = openLedger(path);
  expect(readPortfolio(reopened, scope)).toMatchObject({ revision: 1, roadmap: roadmap() });
  renameSync(folder, folder + "-old");
  mkdirSync(join(folder, ".git"), { recursive: true });
  const replaced = portfolioScope("shop", folder)!;
  expect(replaced.stamp).not.toBe(scope.stamp);
  expect(() => savePortfolio(db, scope, { revision: 1, stamp: scope.stamp, roadmap: roadmap() }, now)).toThrow();
  expect(readPortfolio(reopened, replaced)).toMatchObject({ revision: 0 });
});

test("roadmap rejects forged scope, unsafe text, real-calendar failures, and dependency cycles", () => {
  const command = { project: "shop", environment: "dev", stamp: "a".repeat(64), revision: 0, kind: "save", roadmap: roadmap() };
  expect(portfolioCommand.safeParse(command).success).toBe(true);
  for (const alter of [
    (item: PortfolioRoadmap) => { item.tasks[0]!.dependsOn = ["next"]; },
    (item: PortfolioRoadmap) => { item.tasks[0]!.dependsOn = ["unknown"]; },
    (item: PortfolioRoadmap) => { item.tasks[0]!.title = "Title\u0000"; },
    (item: PortfolioRoadmap) => { item.tasks[1]!.id = "ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"; },
    (item: PortfolioRoadmap) => { item.tasks[0]!.title = "token=ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"; },
    (item: PortfolioRoadmap) => { item.milestones[0]!.due = "2027-02-29"; },
    (item: PortfolioRoadmap) => { Object.assign(item.tasks[0]!, { todoId: 1 }); },
  ]) {
    const item = roadmap();
    alter(item);
    expect(portfolioCommand.safeParse({ ...command, roadmap: item }).success).toBe(false);
  }
  expect(portfolioCommand.safeParse({ ...command, folder: "/tmp/anything" }).success).toBe(false);
});

test("milestone deadlines use UTC day boundaries and the ready prerequisite remains selectable", () => {
  const { scope } = fixture();
  const db = openLedger(":memory:");
  savePortfolio(db, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now);
  const projects = [{ name: scope.project, folder: scope.folder, health: "unknown" as const, needs: 0 }];
  const day = portfolioView(db, projects, [], now, { canDelegate: () => true });
  expect(day.rows[0]?.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ taskId: "first", state: "ready", risk: "soon", due: "2027-01-01", canDelegate: true }),
    expect.objectContaining({ taskId: "next", state: "blocked", reason: "dependency", canDelegate: false }),
  ]));
  const following = portfolioView(db, projects, [], Date.parse("2027-01-02T00:00:00Z"), { canDelegate: () => true });
  expect(following.rows[0]?.items.every(item => item.risk === "overdue")).toBe(true);
  expect(following.daily.rows[0]).toMatchObject({ blocked: 1, atRisk: 2, verified: 0 });
});

test("Workspace commands require CSRF and reauthorize an expired session after streaming the body", async () => {
  const { workspaceFixture } = await import("./workspace-fixture");
  const f = workspaceFixture();
  try {
    mkdirSync(join(f.folder("shop-api"), ".git"), { recursive: true });
    const row = (await (await f.request("/api/workspace")).json() as import("../src/engine/workspace").WorkspaceView)
      .portfolio!.rows.find(p => p.project === "shop-api")!;
    const cmd = { project: row.project, stamp: row.stamp, revision: row.revision, environment: "dev", kind: "save", roadmap: roadmap() };
    const headers = { cookie: "neo_session=" + f.token, "content-type": "application/json", "x-neo-csrf": f.deps.sessions.csrf(f.token) };
    const url = "https://console.invalid/api/workspace/portfolio";
    const post = (body: unknown, csrf = headers["x-neo-csrf"]) => f.app.fetch(new Request(url, {
      method: "POST", headers: { ...headers, "x-neo-csrf": csrf }, body: JSON.stringify(body),
    }));
    expect((await post(cmd, "forged")).status).toBe(403);
    expect((await post({ ...cmd, folder: f.folder("shop-web") })).status).toBe(400);
    expect((await post({ ...cmd, roadmap: "ø".repeat(17_000) })).status).toBe(413);
    expect(await (await post(cmd)).json()).toEqual({ revision: 1 });
    expect((await post(cmd)).status).toBe(409);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const inFlight = f.app.fetch(new Request(url, { method: "POST", headers,
      body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }));
    f.deps.sessions.verify = () => undefined;
    stream.enqueue(new TextEncoder().encode(JSON.stringify({ ...cmd, revision: 1 })));
    stream.close();
    expect((await inFlight).status).toBe(401);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("delegation binds once in the real main queue, freezes the contract and refuses a replaced checkout after restart", async () => {
  const { workspaceFixture } = await import("./workspace-fixture");
  const { createTodoQueue } = await import("../src/engine/todo-queue");
  const f = workspaceFixture("en", true, false, true);
  try {
    const project = "shop-api", folder = f.folder(project);
    mkdirSync(join(folder, ".git"));
    const scope = portfolioScope(project, folder)!;
    const registry = f.deps.engine.registry;
    const launch = { deps: { ...f.deps.engine, workRoot: f.deps.engine.cfg.workRoot,
      reply: () => {}, askApproval: async () => "deny" as const }, replyChat: 1 };
    const newQueue = (ledger: typeof f.ledger) => {
      const q = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: f.deps.engine.start, now: () => f.now } });
      q.setLauncher(() => ({ ...launch, deps: { ...launch.deps, ledger } }));
      return q;
    };
    f.deps.engine.todo = newQueue(f.ledger);
    const busy = registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: f.now }, f.now);
    savePortfolio(f.ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now);
    const command = { project, stamp: scope.stamp, environment: "dev", revision: 1, kind: "delegate" };
    const post = (taskId: string) => f.app.fetch(new Request("https://console.invalid/api/workspace/portfolio", {
      method: "POST", headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token) }, body: JSON.stringify({ ...command, taskId }),
    }));
    expect((await post("next")).status).toBe(409);
    const race = await Promise.all([post("first"), post("first")]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    const receipt = await race.find(r => r.ok)!.json() as { todoId: number; revision: number };
    expect(receipt.revision).toBe(2);
    expect(f.ledger.listTodos({ folder })).toHaveLength(1);
    expect(f.ledger.todoById(receipt.todoId)).toMatchObject({
      project, folder, status: "queued", lane: "main", workKind: "bug", workClass: "background", createdBy: "company",
      acceptance: [{ id: "a1", text: "One row", kind: "required-human", origin: "operator" }],
    });
    const edit = roadmap();
    edit.tasks[0]!.criteria = ["A different contract"];
    expect(() => savePortfolio(f.ledger, scope, { revision: 2, stamp: scope.stamp, roadmap: edit }, now)).toThrow();
    expect((await post("first")).status).toBe(409);
    const parent = f.ledger.todoById(receipt.todoId)!;
    const child = f.ledger.continueTodo(parent.id, {
      project, folder, brief: parent.brief, workClass: parent.workClass, createdBy: parent.createdBy,
      workKind: parent.workKind, acceptance: parent.acceptance,
    }, f.now);
    f.ledger.updateTodo(parent.id, { status: "done", endedAt: f.now });
    registry.remove(busy.id);
    renameSync(folder, folder + "-old");
    mkdirSync(join(folder, ".git"), { recursive: true });
    const reopened = openLedger(f.path);
    const restarted = newQueue(reopened);
    await restarted._launchForTest(child.id, restarted.launcher()!);
    expect(reopened.todoById(child.id)?.status).toBe("cancelled");
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("a stale plan version needs the existing operator review before its binding can refresh", () => {
  const { scope } = fixture();
  const ledger = openLedger(":memory:");
  savePortfolio(ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now);
  const draft = { project: scope.project, folder: scope.folder, path: "docs/plans/shop.md", content: "# Plan\n- [ ] Before" };
  const initial = registerPlan(ledger, draft).plan;
  const plan = ledger.upsertPlan({ ...initial, status: "approved", version: 1 });
  const bound = { id: plan.id, version: plan.version, sha256: plan.sha256 };
  const command = { revision: 1, stamp: scope.stamp, plan: bound, task: roadmap().tasks[0]! };
  expect(bindPortfolioPlan(ledger, scope, command, now)).toEqual({ revision: 2 });
  expect(bindPortfolioPlan(ledger, scope, command, now)).toEqual({ revision: 2 });
  expect(() => bindPortfolioPlan(ledger, scope, { ...command, task: { ...command.task, title: "Changed input" } }, now)).toThrow();
  const changed = registerPlan(ledger, { ...draft, content: "# Plan\n- [ ] Changed" }).plan;
  expect(changed.status).toBe("approved");
  const source = [{ name: scope.project, folder: scope.folder, health: "unknown" as const, needs: 0 }];
  const item = () => portfolioView(ledger, source, [], now).rows[0]!.items.find(x => x.taskId === "first");
  expect(item()).toMatchObject({ planState: "stale", canDelegate: false });
  ledger.upsertPlan({ ...changed, version: 2, sentSha256: changed.sha256, sentAt: now });
  const refresh = { ...command, revision: 2, plan: { id: changed.id, version: 2, sha256: changed.sha256 } };
  expect(() => bindPortfolioPlan(ledger, scope, refresh, now)).toThrow();
  ledger.recordCardAction({ subject: "plan:" + plan.id, action: "approve", outcome: "applied", code: "done", via: "web", at: now + 1 });
  expect(bindPortfolioPlan(ledger, scope, refresh, now + 2)).toEqual({ revision: 3 });
  expect(item()).toMatchObject({ planState: "approved", canDelegate: false });
});

test("the continuation owns the task, only exact proof unblocks dependency, and follow-up deduplicates after reopening", () => {
  const { scope, path } = fixture();
  let db = openLedger(path);
  const projects = [{ name: scope.project, folder: scope.folder, health: "unknown" as const, needs: 0 }];
  const options = { canDelegate: () => true };
  const fact = () => portfolioFacts(db, projects, db.workspaceTasks(), now, options).facts;
  const snapshot = () => portfolioView(db, projects, db.workspaceTasks(), now, options);
  const item = (id: string) => snapshot().rows[0]!.items.find(x => x.taskId === id);
  savePortfolio(db, scope, { revision: 0, stamp: scope.stamp, roadmap: roadmap() }, now);
  const input = { project: scope.project, folder: scope.folder, brief: "customer-only-canary",
    createdBy: "company" as const, workClass: "background" as const, workKind: "bug" as const,
    acceptance: [{ id: "a1", kind: "required-human" as const, origin: "operator" as const, text: "One row" }] };
  const parent = db.transaction(() => {
    const row = db.addTodo(input, now - 60_000);
    bindPortfolioTodo(db, { ...scope, revision: 1, taskId: "first" }, row, now);
    return row;
  });
  const todo = db.continueTodo(parent.id, input, now - 55_000);
  expect(item("first")).toMatchObject({ todoId: todo.id, state: "queued" });
  const resolved: ResolvedPolicy = { version: 1, setup: [], checks: [{ name: "suite", argv: ["fixture"] }],
    groups: { migration: [], contract: [] }, paths: { tests: [], docs: [], ui: [], migration: [], contract: [] },
    locales: [], heldOut: false, files: [], envProbe: [], programs: ["fixture"] };
  const hash = policyHash(resolved), base = "a".repeat(40), revision = "b".repeat(40), orderId = "test-order";
  db.savePolicy(scope.folder, hash, resolved, now);
  db.acceptPolicy(scope.folder, hash, "operator", now);
  db.recordOrder({ id: orderId, source: "neo", folder: scope.folder, task: "raw-order-canary", chatId: 1, createdAt: now - 50_000 });
  db.setOrderStart(orderId, { todoId: todo.id, workKind: "bug", baseSha: base, policyHash: hash, verifyMode: "enforce" });
  db.updateTodo(todo.id, { status: "awaiting-acceptance", orderId, endedAt: now - 5_000 });
  expect(item("first")).toMatchObject({ state: "waiting", reason: "acceptance" });
  db.transaction(() => recordPortfolioFollowups(db, fact(), now));
  db.transaction(() => recordPortfolioFollowups(db, fact(), now));
  expect(db.listEvents({ kind: "portfolio_followup" })).toHaveLength(1);
  db.updateTodo(todo.id, { status: "done", orderId, endedAt: now - 5_000, passes: { a1: { by: "operator", at: now - 5_000 } } });
  const proof = { folder: scope.folder, project: scope.project, orderId, todoId: todo.id, workKind: "bug" as const,
    trigger: "settle" as const, headSha: revision, baseSha: base, policyHash: hash, required: ["checks" as const],
    evidence: [{ kind: "check" as const, name: "suite", source: "engine" as const, ok: true, cmd: ["fixture"], exit: 0, excerpt: "private-check-canary" }],
    findings: [], result: "pass" as const, reason: "raw-proof-canary", envId: "dev", startedAt: now - 30_000, endedAt: now - 10_000 };
  db.recordOutcome(orderId, "done", "raw outcome", now - 5_000);
  const crossed = db.recordVerification({ ...proof, project: "other" });
  db.setOrderEnd(orderId, { verdict: "ready", verificationId: crossed, headSha: revision });
  expect(item("first")).toMatchObject({ state: "unverified" });
  expect(item("first")?.verificationId).toBeUndefined();
  expect(item("next")).toMatchObject({ state: "blocked", canDelegate: false });
  expect(snapshot().daily.rows[0]).toMatchObject({ unverified: 1, blocked: 1 });
  const legacy = db.recordVerification(proof);
  db.setOrderEnd(orderId, { verdict: "ready", verificationId: legacy, headSha: revision });
  expect(item("first")).toMatchObject({ state: "unverified" });
  db = openLedger(path);
  expect(item("first")).toMatchObject({ state: "unverified" });
  const verified = db.recordVerification({ ...proof, acceptanceDigest: acceptanceDigest(todo.acceptance) });
  db.setOrderEnd(orderId, { verdict: "ready", verificationId: verified, headSha: revision });
  expect(item("first")).toMatchObject({ state: "unverified" });
  db.updateTodo(todo.id, { passes: { a1: { by: "operator", at: now - 5_000, verificationId: verified } } });
  expect(item("first")).toMatchObject({ state: "verified", verificationId: verified, checkedRevision: revision });
  expect(item("next")).toMatchObject({ state: "ready", canDelegate: true });
  expect(snapshot().daily.rows[0]).toMatchObject({ verified: 1, blocked: 0 });
  expect(JSON.stringify(snapshot())).not.toContain("canary");
  db.transaction(() => recordPortfolioFollowups(db, fact(), now + 1));
  db = openLedger(path);
  db.transaction(() => recordPortfolioFollowups(db, fact(), now + 2));
  expect(db.listEvents({ kind: "portfolio_followup" })).toHaveLength(2);
  expect(db.listEvents({ kind: "portfolio_followup_resolved" })).toHaveLength(1);
  expect(item("next")?.followUpAt).toBe(now + 1);
});
