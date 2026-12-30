import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { portfolioGuardSizes } from "../src/engine/delivery-profile";
import { openLedger } from "../src/engine/ledger";
import { compileSizeRules, DEFAULT_SIZES_CFG, judgeTouch, readSizesCfg, resolveSize } from "../src/engine/order-size";
import { createRegistry } from "../src/engine/registry";
import type { RunHandlers } from "../src/engine/session-runner";
import { createTodoQueue } from "../src/engine/todo-queue";
import { portfolioRoadmap, portfolioScope } from "../src/engine/workspace-portfolio";
import { portfolioAdmission } from "../src/engine/workspace-portfolio-view";
import type { PortfolioCommand, PortfolioTask } from "../src/engine/workspace-portfolio-types";
import { workspaceFixture } from "./workspace-fixture";

const assignments = [
  ["product", "investigate", "standard"],
  ["architecture", "contract", "standard"],
  ["frontend", "ui", "standard"],
  ["backend", "feature", "standard"],
  ["database", "migration", "big"],
  ["integrations", "contract", "standard"],
  ["qa", "investigate", "standard"],
  ["review", "investigate", "standard"],
  ["documentation", "docs", "quick"],
] as const;

test.each(assignments)("%s is routed through actual portfolio submission", async (specialist, workKind, size) => {
  const f = workspaceFixture("en", true, false, true);
  try {
    const project = "reports";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"));
    const scope = portfolioScope(project, folder)!;
    const engine = f.deps.engine;
    const scriptedStart = engine.start;
    if (!scriptedStart) throw Error("missing scripted worker");
    const requests: string[] = [];
    const queue = createTodoQueue({
      ledger: engine.ledger, registry: engine.registry, onFailure: () => "continue",
      dispatchOpts: { start: (order, handlers, deps) => {
        requests.push(order.task);
        return scriptedStart(order, handlers, deps);
      }, now: () => f.now },
    });
    queue.setLauncher(() => ({ deps: { ...engine, workRoot: engine.cfg.workRoot,
      reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
    engine.todo = queue;
    const base = { project, stamp: scope.stamp, environment: "dev" as const };
    const headers = { cookie: "neo_session=" + f.token, "content-type": "application/json",
      "x-neo-csrf": f.deps.sessions.csrf(f.token) };
    const post = (body: PortfolioCommand) => f.app.fetch(new Request("https://console.invalid/api/workspace/portfolio", {
      method: "POST", headers, body: JSON.stringify(body),
    }));
    const task = { id: "t", epicId: "e", title: "Deliver export", owner: "Reports team", priority: "normal",
      workKind, specialist, ...(workKind === "migration" ? { requestedSize: "quick" } : {}),
      criteria: ["The totals equal the row sum"], dependsOn: [] } as PortfolioTask;
    const roadmap = { stage: "build" as const, milestones: [{ id: "m", title: "Reporting" }],
      epics: [{ id: "e", milestoneId: "m", title: "Exports" }], tasks: [task] };
    expect((await post({ ...base, revision: 0, kind: "save", roadmap })).status).toBe(200);
    const command = { ...base, revision: 1, kind: "delegate" as const, taskId: "t" };
    const response = await post(command);
    expect(response.status).toBe(200);
    const {todoId} = await response.json() as {todoId: number};
    expect(f.ledger.todoById(todoId)).toMatchObject({ workKind, size, acceptance: [{kind: "required-human", origin: "operator"}] });
    const brief = f.ledger.todoById(todoId)!.brief;
    expect(brief).toContain("Accountable owner: Reports team");
    expect(brief).toContain("Scope:");
    expect(brief).toContain("Deliverable:");
    expect(brief).toContain("Evidence:");
    expect(brief).toContain("The totals equal the row sum");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(brief);
    if (workKind === "migration") expect(requests[0]).toContain("planner");
    expect(f.workerStarts()).toBe(1);
    expect((await post(command)).status).toBe(409);
    expect((await post({ ...base, revision: 2, kind: "save", roadmap: { ...roadmap,
      tasks: [{ ...task, requestedSize: "big" }] } })).status).toBe(409);
    expect(f.ledger.listTodos({folder})).toHaveLength(1);
  } finally { f.stop(); }
});

test("legacy roadmap stays sparse and incompatible specialist roles fail admission", () => {
  const task = { id: "t", epicId: "e", owner: "Reports team", title: "Repair export", priority: "normal" as const,
    workKind: "bug" as const, criteria: ["The totals equal the row sum"], dependsOn: [] };
  const clean = { stage: "build", milestones: [{id: "m", title: "Reporting"}],
    epics: [{id: "e", milestoneId: "m", title: "Exports"}], tasks: [task] };
  expect(portfolioRoadmap.parse(clean).tasks[0]).toEqual(task);
  for (const patch of [{ specialist: "review" }, { specialist: "qa" }, { specialist: "unknown" }, { requestedSize: "tiny" }]) {
    expect(portfolioRoadmap.safeParse({ ...clean, tasks: [{ ...task, ...patch }] }).success).toBe(false);
  }
  expect(resolveSize({engine: "quick", override: "big"}, DEFAULT_SIZES_CFG).size).toBe("big");
  for (const forced of ["codex", "team", "customer"] as const) {
    expect(resolveSize({engine: "quick", forced}, DEFAULT_SIZES_CFG).size).toBe("big");
  }
  expect(resolveSize({engine: "quick"}, { ...DEFAULT_SIZES_CFG, enabled: false }).size).toBe("big");
});

test("portfolio size configuration keeps the existing sensitive-touch rules and intentional limits", () => {
  const rules = compileSizeRules(portfolioGuardSizes(DEFAULT_SIZES_CFG), "reports", []);
  const sofar = {files: new Map<string, number>(), services: new Set<string>()};
  for (const [path, rule] of [["src/login.ts", "auth"], ["src/refunds.ts", "money"]]) {
    const touch = { paths: [{ path: path!, lines: 1, created: false }], commands: [], commit: false, planner: false };
    expect(judgeTouch("standard", sofar, touch, rules)).toMatchObject({kind: "up", to: "big", up: {rule}});
  }
  expect(portfolioGuardSizes(readSizesCfg({standard: {portfolioMaxServices: 2}})).standard.maxServices).toBe(2);
  expect(portfolioGuardSizes(readSizesCfg({standard: {maxServices: 4}})).standard.maxServices).toBe(4);
  expect(DEFAULT_SIZES_CFG.standard.maxServices).toBe(3);
});

test("a resumed portfolio todo keeps the specialist and pauses work at a second service", async () => {
  const f = workspaceFixture("en", true, false, true);
  try {
    const project = "reports";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"));
    for (const service of ["export", "summary"]) {
      mkdirSync(join(folder, service));
      writeFileSync(join(folder, service, "Dockerfile"), "FROM scratch\n");
    }
    const scope = portfolioScope(project, folder)!;
    const engine = f.deps.engine;
    const scriptedStart = engine.start;
    if (!scriptedStart) throw Error("missing scripted worker");
    const queue = createTodoQueue({ledger: f.ledger, registry: engine.registry, onFailure: () => "continue"});
    queue.setLauncher(() => ({deps: { ...engine, workRoot: engine.cfg.workRoot,
      lifecycle: {draining: () => false, reloadPending: () => true}, reply: () => {}, askApproval: async () => "deny" }, replyChat: 1}));
    engine.todo = queue;
    const headers = {cookie: "neo_session=" + f.token, "content-type": "application/json",
      "x-neo-csrf": f.deps.sessions.csrf(f.token)};
    const post = (body: PortfolioCommand) => f.app.fetch(new Request("https://console.invalid/api/workspace/portfolio", {
      method: "POST", headers, body: JSON.stringify(body),
    }));
    const base = {project, stamp: scope.stamp, environment: "dev" as const};
    expect((await post({...base, revision: 0, kind: "save", roadmap: {
      stage: "build", milestones: [{id: "m", title: "Reports"}], epics: [{id: "e", milestoneId: "m", title: "Export"}],
      tasks: [{id: "t", epicId: "e", owner: "Reports team", title: "Export results", workKind: "feature",
        specialist: "integrations", priority: "normal", criteria: ["Export preserves totals"], dependsOn: []}],
    }})).status).toBe(200);
    const command = {...base, revision: 1, kind: "delegate" as const, taskId: "t"};
    f.ledger.setTodoPaused(folder, "manual", f.now);
    expect((await post(command)).status).toBe(409);
    expect(f.ledger.listTodos({folder})).toHaveLength(0);
    f.ledger.setTodoPaused(folder, null, f.now);
    const delegated = await post(command);
    expect(delegated.status).toBe(200);
    const {todoId} = await delegated.json() as {todoId: number};
    expect(f.ledger.todoById(todoId)?.status).toBe("queued");
    expect(f.workerStarts()).toBe(0);
    for (const queued of f.ledger.listTodos({statuses: ["queued"]})) {
      if (queued.folder !== folder) f.ledger.setTodoPaused(queued.folder, "manual", f.now);
    }
    const restarted = openLedger(f.path);
    const registry = createRegistry();
    const queued = restarted.todoById(todoId)!;
    const admit = (todo: typeof queued) => portfolioAdmission(restarted, todo, engine.cfg.workRoot, f.now, registry);
    expect(admit(queued)).toBe("current");
    expect(admit({...queued, brief: "A substituted profile"})).toBe("stale");
    expect(admit({...queued, size: "quick"})).toBe("stale");
    expect(admit({...queued, acceptance: queued.acceptance.map(item => ({...item, text: "A substituted contract"}))})).toBe("stale");
    const starts: Array<{task: string; handlers: RunHandlers}> = [];
    const resumed = createTodoQueue({ledger: restarted, registry, onFailure: () => "continue",
      dispatchOpts: {now: () => f.now, start: (order, handlers, deps) => {
        starts.push({ task: order.task, handlers });
        return scriptedStart(order, handlers, deps);
      }},
    });
    resumed.setLauncher(() => ({deps: {...engine, ledger: restarted, registry, workRoot: engine.cfg.workRoot,
      reply: () => {}, askApproval: async () => "deny"}, replyChat: 1}));
    await resumed.pump();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.task).toContain("Delivery specialist: Integrations");
    const { contextSteer, onToolUse, onToolResult } = starts[0]!.handlers;
    expect(contextSteer).toBeDefined();
    const first = {file_path: join(folder, "export", "format.ts"), content: "export const total = 1;"};
    expect(contextSteer?.("Write", first, {id: "a", shellFolder: folder})).toBeUndefined();
    onToolUse?.("a", "Write", first, folder);
    onToolResult?.("a", false);
    const second = {file_path: join(folder, "summary", "format.ts"), content: "export const total = 1;"};
    expect(contextSteer?.("Write", second, {id: "b", shellFolder: folder})).toBeDefined();
    expect(restarted.todoById(todoId)?.sizeUp).toMatchObject({rule: "services", from: "standard", to: "big"});
    expect(contextSteer?.("Write", first, {id: "c", shellFolder: folder})).toBeDefined();
    await resumed.pump();
    expect(starts).toHaveLength(1);
  } finally { f.stop(); }
});
