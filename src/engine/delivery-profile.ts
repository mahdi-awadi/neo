/** Portfolio routing shapes one ordinary worker brief. Worker models, permissions and verification retain their existing authorities. */
import { continuationBrief } from "./context-policy";
import { DEFAULT_SIZES_CFG, larger, type OrderSize, type SizesCfg } from "./order-size";
import type { PortfolioTask } from "./workspace-portfolio-types";

import { deliverySpecialistFor, type DeliverySpecialist } from "./delivery-specialists";

interface SpecialistProfile {
  label: string;
  scope: string;
  deliverable: string;
  evidence: string;
}

const profiles: Record<DeliverySpecialist, SpecialistProfile> = {
  product: {
    label: "Product analysis",
    scope: "Clarify the user problem, workflow, constraints and acceptance boundaries.",
    deliverable: "A decision-ready requirements analysis and the requested artifact or change.",
    evidence: "Show the observed workflow, assumptions and checks against the agreed criteria.",
  },
  architecture: {
    label: "Architecture",
    scope: "Trace existing boundaries and interfaces. Define compatibility, alternatives and failure modes.",
    deliverable: "An architecture decision with tradeoffs and the agreed interface or implementation.",
    evidence: "Cite the affected code paths and contract or integration checks.",
  },
  frontend: {
    label: "Frontend",
    scope: "Implement the agreed user-visible behavior using the existing UI patterns and locale catalogues.",
    deliverable: "A focused UI change covering the affected interaction and its relevant states.",
    evidence: "Exercise the actual interface against the criteria and capture the browser results.",
  },
  backend: {
    label: "Backend",
    scope: "Trace and change the responsible application or API path.",
    deliverable: "A focused implementation with the affected API, validation and error behavior.",
    evidence: "Run the relevant application and API checks, including the agreed failure and success cases.",
  },
  database: {
    label: "Database",
    scope: "Trace persisted data and schema dependencies. Account for compatibility and recovery.",
    deliverable: "The agreed data change, with migration and recovery steps where applicable.",
    evidence: "Use disposable representative data to check constraints, compatibility and migration behavior.",
  },
  integrations: {
    label: "Integrations",
    scope: "Trace the service boundary, identity, authorization, retries and failure handling.",
    deliverable: "The agreed integration or contract change using the existing scoped interfaces.",
    evidence: "Exercise the boundary with controlled fixtures and verify compatible success and failure behavior.",
  },
  qa: {
    label: "Quality assurance",
    scope: "Investigate the requested behavior through the actual supported entry points.",
    deliverable: "Reproducible observations and a targeted regression or exploratory test report.",
    evidence: "Record the environment, inputs, expected outcome and observed result. Independent verification remains separate.",
  },
  review: {
    label: "Code review",
    scope: "Inspect the requested change and follow its callers, data boundaries and tests.",
    deliverable: "Prioritized findings with concrete code references and reproduction where applicable.",
    evidence: "Tie findings to the inspected revision. Only the engine's independent reviewer can satisfy its review gate.",
  },
  documentation: {
    label: "Technical documentation",
    scope: "Trace the supported commands and behavior against the existing implementation.",
    deliverable: "The requested documentation or runbook updated at its existing source.",
    evidence: "Check examples, links and commands affected by the change.",
  },
};

export function portfolioDelivery(task: PortfolioTask): { specialist: DeliverySpecialist; size: OrderSize } {
  const minimum = task.workKind === "migration" ? "big" : task.workKind === "docs" ? "quick" : "standard";
  return { specialist: task.specialist ?? deliverySpecialistFor(task.workKind), size: larger(task.requestedSize ?? minimum, minimum) };
}

export function portfolioDeliveryBrief(task: PortfolioTask): string {
  const { specialist } = portfolioDelivery(task);
  const p = profiles[specialist];
  return [
    task.title, `Accountable owner: ${task.owner}`, "",
    `Delivery specialist: ${p.label}`, `Scope: ${p.scope}`,
    `Deliverable: ${p.deliverable}`, `Evidence: ${p.evidence}`, "",
    "Acceptance criteria:",
    ...task.criteria.map(criterion => "- " + criterion),
  ].join("\n");
}

/** Portfolio changes that span a second service enter the ordinary big plan gate. */
export function portfolioGuardSizes(cfg: SizesCfg): SizesCfg {
  const { standard } = cfg;
  const maxServices = standard.portfolioMaxServices ??
    (standard.maxServices === DEFAULT_SIZES_CFG.standard.maxServices ? 1 : standard.maxServices);
  return { ...cfg, standard: { ...standard, maxServices } };
}

/** Answered cards append context to the original order. Engine continuations use its standard wrapper. */
export function portfolioDeliveryMatches(task: PortfolioTask, todo: { brief: string; size?: OrderSize }): boolean {
  const brief = portfolioDeliveryBrief(task);
  const wrapped = continuationBrief(brief);
  return !!todo.size && larger(todo.size, portfolioDelivery(task).size) === todo.size &&
    [brief, wrapped].some(expected => todo.brief === expected || todo.brief.startsWith(expected + "\n\n"));
}
