import { faults } from "./fault";
import { PortfolioConflict } from "./workspace-portfolio";
import { workspaceInput } from "./workspace-input";
import { applyWizard, type WizardDeps } from "./workspace-wizard";
import { WizardConflict, wizardCommand } from "./workspace-wizard-store";

const response = (status: number, body: object = {}) => Response.json(body, { status, headers: {
  "cache-control": "private, no-store", "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff",
} });

export async function workspaceWizardRequest(req: Request, deps: WizardDeps): Promise<Response> {
  if (req.method !== "POST") return response(405);
  if (new URL(req.url).search) return response(400, { error: "invalid" });
  try {
    const input = wizardCommand.safeParse(await workspaceInput(req)).data;
    const access = deps.access();
    if (access !== 200) return response(access);
    if (!input) return response(400, { error: "invalid" });
    return response(200, applyWizard(deps, input));
  } catch (error) {
    const access = deps.access();
    if (access !== 200) return response(access);
    if (error === 413) return response(413);
    if (error instanceof WizardConflict) return response(
      error.code === "invalid" || error.code === "incomplete" ? 400 : error.code === "unavailable" ? 503 : 409,
      { error: error.code, ...(error.fields ? { fields: error.fields } : {}) },
    );
    if (error instanceof PortfolioConflict) return response(409, { error: "stale" });
    faults.report("workspace.wizard", new Error("Wizard state unavailable"));
    return response(503, { error: "unavailable" });
  }
}
