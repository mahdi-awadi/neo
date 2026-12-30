import { WIZARD_LIMITS, type WizardCommand, type WizardDraft, type WizardError, type WizardIndex, type WizardProblem } from "../../src/engine/workspace-wizard-types";

type RequestProblem = WizardProblem | "access" | "tooLarge" | "blocked" | "preparedElsewhere";

const wizardProblems = new Set<WizardProblem>([
  "invalid", "scope", "exists", "stale", "incomplete", "unsafe", "capacity", "unavailable",
]);

export class WizardRequestError extends Error {
  constructor(readonly problem: RequestProblem, readonly fields?: WizardError["fields"]) {
    super(problem);
  }
}

async function post(path: string, csrf: string, input: object): Promise<Response> {
  const body = JSON.stringify(input);
  if (new TextEncoder().encode(body).byteLength > WIZARD_LIMITS.bytes) throw new WizardRequestError("tooLarge");
  const response = await fetch(path, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "content-type": "application/json", "x-neo-csrf": csrf },
    body, signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 401 || response.status === 403) throw new WizardRequestError("access");
  if (response.status === 413) throw new WizardRequestError("tooLarge");
  return response;
}

export async function wizardRequest<C extends WizardCommand>(csrf: string, command: C):
  Promise<C["kind"] extends "list" ? WizardIndex : WizardDraft> {
  const response = await post("/api/workspace/wizard", csrf, command);
  const payload = await response.json();
  if (!response.ok) {
    const error = payload as WizardError;
    if (wizardProblems.has(error?.error)) {
      throw new WizardRequestError(error.error, Array.isArray(error.fields) ? error.fields : undefined);
    }
    throw new WizardRequestError("unavailable");
  }
  return payload;
}

export async function wizardPlanAction(csrf: string, plan: NonNullable<WizardDraft["plan"]>, action: "approve" | "drop") {
  const stamp = plan.stamp ?? plan.state;
  if (stamp === "stale") throw new WizardRequestError("stale");
  const response = await post("/api/card-action", csrf, {
    kind: "plan", id: plan.id, version: plan.version, stamp, action,
  });
  const result = await response.json() as { ok?: boolean; outcome?: string };
  if (response.ok && result.outcome === "applied" && result.ok) return;
  if (result.outcome && ["already", "changed", "gone"].includes(result.outcome)) throw new WizardRequestError("stale");
  throw new WizardRequestError("blocked");
}
