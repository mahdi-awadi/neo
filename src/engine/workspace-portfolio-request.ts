import { parseAcceptance } from "./acceptance";
import { faults } from "./fault";
import type { Ledger } from "./ledger";
import type { TodoQueue } from "./todo-queue";
import { workspaceInput } from "./workspace-input";
import { PortfolioConflict, portfolioCommand, savePortfolio, type PortfolioScope } from "./workspace-portfolio";
import type { PortfolioTask } from "./workspace-portfolio-types";
import { readyPortfolioTask } from "./workspace-portfolio-view";

interface PortfolioRequestDeps {
  ledger: Ledger;
  todo?: TodoQueue;
  now(): number;
  project(name: string): PortfolioScope | undefined;
  access(): 200 | 401 | 403;
}

const response = (status: number, body: object = {}) => Response.json(body, { status, headers: {
  "cache-control": "private, no-store", "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff",
} });

function brief(task: PortfolioTask) {
  return [
    task.title, `Accountable owner: ${task.owner}`, "",
    "Acceptance criteria:",
    ...task.criteria.map(criterion => "- " + criterion),
  ].join("\n");
}

export async function workspacePortfolioRequest(req: Request, d: PortfolioRequestDeps): Promise<Response> {
  if (req.method !== "POST") return response(405);
  if (new URL(req.url).search) return response(400);
  let receipt: { revision: number; todoId?: number } | undefined;
  try {
    const input = portfolioCommand.safeParse(await workspaceInput(req)).data;
    const access = d.access();
    if (access !== 200) return response(access);
    if (!input) return response(400);
    const scope = d.project(input.project);
    if (!scope || scope.stamp !== input.stamp) return response(409);
    if (input.kind === "save") return response(200, savePortfolio(d.ledger, scope, input, d.now()));

    const launcher = d.todo?.launcher();
    if (!d.todo || !launcher) return response(503);
    const assignment = { ...scope, revision: input.revision, taskId: input.taskId };
    const task = readyPortfolioTask(d.ledger, assignment, launcher.deps.workRoot, d.now());
    const acceptance = parseAcceptance(task.criteria.map(text => ({ kind: "required-human", text })),
      { origin: "operator", allowed: () => false });
    if (!acceptance.ok) return response(409);
    await d.todo.submit({ project: scope.project, brief: brief(task), workClass: "background",
      workKind: task.workKind, acceptance: acceptance.items, portfolio: { assignment, committed: saved => { receipt = saved; } },
    }, launcher.deps, launcher.replyChat);
    return receipt ? response(200, receipt) : response(409);
  } catch (error) {
    if (error === 413) return response(413);
    if (error instanceof PortfolioConflict && !receipt) return response(409);
    faults.report("workspace.portfolio", error);
    return receipt ? response(200, receipt) : response(503);
  }
}
