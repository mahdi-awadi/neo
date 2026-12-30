import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTodoQueue } from "../src/engine/todo-queue";
import { portfolioScope } from "../src/engine/workspace-portfolio";
import type { PortfolioCommand } from "../src/engine/workspace-portfolio-types";
import { workspaceFixture } from "./workspace-fixture";

test("an available portfolio delegation starts one scripted worker through the ordinary queue", async () => {
  const f = workspaceFixture("en", true, false, true);
  try {
    const project = "reports";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"));
    const scope = portfolioScope(project, folder)!;
    const engine = f.deps.engine;
    const queue = createTodoQueue({
      ledger: engine.ledger, registry: engine.registry, onFailure: () => "continue",
      dispatchOpts: { start: engine.start, now: () => f.now },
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
    expect((await post({ ...base, revision: 0, kind: "save", roadmap: {
      stage: "build",
      milestones: [{ id: "m", title: "Reporting" }],
      epics: [{ id: "e", milestoneId: "m", title: "Exports" }],
      tasks: [{ id: "t", epicId: "e", title: "Correct export totals", owner: "Reports team", priority: "normal",
        workKind: "bug", criteria: ["The totals equal the row sum"], dependsOn: [] }],
    } })).status).toBe(200);
    const task = { ...base, revision: 1, kind: "delegate" as const, taskId: "t" };
    const result = await post(task);
    expect(result.status).toBe(200);
    const { todoId } = await result.json() as { todoId: number };
    expect(f.ledger.todoById(todoId)).toMatchObject({ status: "running", folder, workClass: "background", workKind: "bug",
      acceptance: [{ kind: "required-human", text: "The totals equal the row sum", origin: "operator" }] });
    expect((await post(task)).status).toBe(409);
    expect(f.workerStarts()).toBe(1);
    expect(f.ledger.listTodos({ folder })).toHaveLength(1);
  } finally { f.stop(); }
});
