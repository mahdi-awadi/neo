/** A support case observes an existing engineering record. It never writes to the engineering ledger. */
import { join } from "node:path";
import { acceptanceDigest, operatorCriteria } from "./acceptance";
import { boundTodoVerification } from "./delivery-proof";
import type { Ledger } from "./ledger";
import { createEngineWorkspaceFiles } from "./main-workspace-file-access";
import { regressionEvidence } from "./operations-cause";
import { reviewHash } from "./plans";
import { expandRun } from "./reproduce";
import type { SupportCase, SupportEnvironment, SupportLink, SupportScope } from "./support-types";
import { supportHash } from "./support-media";
import type { ResolvedPolicy } from "./verify-policy";
import { canDelegatePortfolio, portfolioPlan, portfolioScope, readPortfolio, storedPortfolioAssignment,
  type PortfolioScope } from "./workspace-portfolio";
import type { PortfolioTask } from "./workspace-portfolio-types";
import { exactPortfolioProof, matchingPortfolioTodo, portfolioAdmission } from "./workspace-portfolio-view";
import { workspaceScopeUnambiguous, wizardScopeMatches } from "./workspace-wizard-admission";
import { WIZARD_FILE_BYTES } from "./workspace-wizard-evidence";
import { storedWizardPlan, wizardDeliveryMatches, wizardDigest } from "./workspace-wizard-store";
import type { Registry } from "./registry";

export type SupportRecovery = {
  mode: "observed" | "synthetic"; environment: SupportEnvironment; deployment: number; observation: string; observedAt: number; episode: string; manifest: string;
};

export interface SupportProofDeps {
  ledger: Ledger;
  registry: Registry;
  workRoot: string;
  now(): number;
  recovery?: (scope: SupportScope, taskId: string, todoId: number, incidentId: number, verificationId: number, head: string) => SupportRecovery | undefined;
}

export function currentSupportScope(d: SupportProofDeps, project: string) {
  const resolved = portfolioScope(project, join(d.workRoot, project));
  if (resolved && canDelegatePortfolio(resolved, d.workRoot) && workspaceScopeUnambiguous(d.ledger, resolved, d.registry)) return resolved;
}

export function scopedSupport(d: SupportProofDeps, scope: SupportScope | null): PortfolioScope | undefined {
  if (!scope) return;
  const current = currentSupportScope(d, scope.project);
  if (current && current.stamp === scope.checkout && current.folder === scope.folder) return current;
}

function details(d: SupportProofDeps, record: SupportCase, taskId: string) {
  const scope = scopedSupport(d, record.scope);
  if (!scope || !record.triage || record.triage.kind === "question") return;
  const portfolio = readPortfolio(d.ledger, scope);
  const task = portfolio.roadmap.tasks.find(t => t.id === taskId);
  const kind = record.triage.kind === "feature" ? "feature" : "bug";
  if (!task || task.blocker || !task.criteria.length || task.workKind !== kind || task.owner !== record.triage.owner ||
      task.priority !== record.triage.priority || portfolio.roadmap.stage === "paused" || portfolio.roadmap.stage === "retired") return;
  return { scope, task, binding: portfolio.links.find(l => l.taskId === taskId) };
}

const criteriaHash = (task: PortfolioTask) => acceptanceDigest(operatorCriteria(task.criteria));

function supportPlan(d: SupportProofDeps, scope: PortfolioScope, task: PortfolioTask, frozen: NonNullable<SupportLink["plan"]>) {
  const plan = portfolioPlan(d.ledger, scope, frozen);
  if (!plan || plan.gate !== "approval" || plan.heldAt !== undefined || plan.status === "abandoned") return;
  const receipt = storedWizardPlan(d.ledger, plan.id);
  if (!receipt || !wizardDeliveryMatches(receipt, plan) || !wizardScopeMatches(d.ledger, receipt, d.workRoot, d.registry) ||
      receipt.id !== task.id || receipt.scope.stamp !== scope.stamp) return;
  const files = createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES);
  try {
    const snapshot = files.mutationSnapshot(receipt.path);
    if (snapshot && reviewHash(snapshot.text) === frozen.sha256) return plan;
  } catch { return; }
}

export function supportEngineeringLink(d: SupportProofDeps, record: SupportCase, taskId: string): SupportLink | undefined {
  const environment = record.triage?.environment;
  if (record.triage?.kind === "incident" && !environment) return;
  const p = details(d, record, taskId);
  if (!p) return;
  const { task, binding, scope } = p;
  const frozen = binding && "plan" in binding ? binding.plan : undefined;
  const plan = frozen && supportPlan(d, scope, task, frozen);
  if (frozen && (!plan || plan.status === "done")) return;
  const todo = !binding ? undefined : "todoId" in binding ? d.ledger.todoById(binding.todoId) : d.ledger.todoForPlan(binding.plan.id);
  if (binding && "todoId" in binding && (!matchingPortfolioTodo(scope, task, todo) ||
      !storedPortfolioAssignment(d.ledger, todo.id)?.delivery ||
      portfolioAdmission(d.ledger, todo, d.workRoot, d.now(), d.registry) !== "current")) return;
  if (todo && (boundTodoVerification(d.ledger, todo) || ["done", "cancelled", "failed", "awaiting-acceptance"].includes(todo.status))) return;
  return { taskId, taskDigest: wizardDigest(task), criteriaDigest: criteriaHash(task), linkedAt: d.now(),
    owner: task.owner, priority: task.priority, workKind: task.workKind, ...(environment ? { environment } : {}),
    ...(frozen ? { plan: frozen } : {}) };
}

export type SupportOutcome =
  | { state: "pending" | "scope-changed" | "review-answer" }
  | { state: "verified-dev" | "reproduced-dev"; digest: string; verification: number; head: string; base: string; at: number; reproduced: boolean }
  | { state: "observed-recovery"; digest: string; verification: number; head: string; base: string; at: number; reproduced: boolean; recovery: SupportRecovery };

function exactCaseDelivery(d: SupportProofDeps, record: SupportCase) {
  const link = record.link;
  if (!link?.taskDigest || !link.linkedAt || link.environment !== record.triage?.environment) return;
  const p = details(d, record, link.taskId);
  if (!p?.binding || wizardDigest(p.task) !== link.taskDigest || criteriaHash(p.task) !== link.criteriaDigest) return;
  const { ledger } = d;
  const { scope, task, binding } = p;
  let todo;
  if ("plan" in binding) {
    if (!link.plan || binding.plan.id !== link.plan.id || binding.plan.version !== link.plan.version ||
        binding.plan.sha256 !== link.plan.sha256) return;
    const plan = supportPlan(d, scope, task, link.plan);
    if (!plan || !["executing", "done"].includes(plan.status)) return;
    todo = ledger.todoForPlan(plan.id);
    if (!matchingPortfolioTodo(scope, task, todo, plan.id) || todo.id !== plan.todoId ||
        todo.createdBy !== "operator" || todo.workClass !== "interactive" || todo.execution !== "exclusive") return;
  } else {
    if (link.plan) return;
    todo = ledger.todoById(binding.todoId);
    if (!matchingPortfolioTodo(scope, task, todo)) return;
    const assignment = storedPortfolioAssignment(ledger, todo.id);
    if (!assignment?.delivery || assignment.taskId !== task.id ||
        portfolioAdmission(ledger, todo, d.workRoot, d.now(), d.registry) !== "current") return;
  }
  const policy = ledger.acceptedPolicy(scope.folder);
  const exact = exactPortfolioProof(ledger, scope, todo, task, policy);
  const bound = boundTodoVerification(ledger, todo);
  const v = bound?.row;
  const claim = todo.orderId && ledger.latestClaim(todo.orderId);
  if (!exact?.verified || !v?.baseSha || v.id !== exact.verificationId || bound?.verdict !== "ready" ||
      v.baseSha === v.headSha || v.startedAt < link.linkedAt || v.endedAt > d.now() || !claim ||
      claim.status !== "ready" || claim.ref?.commit !== v.headSha) return;

  let experiment: string | undefined;
  if (task.workKind === "bug") {
    const required = ["review", "tester", "reproduction"] as const;
    if (!required.every(kind => v.required.includes(kind)) || !["review", "tester"].every(kind =>
      v.evidence.some(e => e.kind === kind && e.source === "engine" && e.ok && !e.timedOut && e.reusedFrom === undefined))) return;
    experiment = regressionEvidence(v);
    const spec = (policy?.body as ResolvedPolicy | undefined)?.reproduce;
    const tests = v.evidence.find(e => e.kind === "reproduction" && e.name === "reproduced")?.ref?.split(",");
    if (!experiment || !spec || !tests?.length) return;
    const argv = JSON.stringify(expandRun(spec.run, tests));
    if (v.evidence.some(e => e.kind === "reproduction" && /^(?:base|head)-[1-9]\d*$/.test(e.name) && JSON.stringify(e.cmd) !== argv)) return;
  }
  const digest = supportHash(JSON.stringify([scope, record.id, link, binding, todo.id, todo.orderId, v.id,
    v.baseSha, v.headSha, v.policyHash, policy?.acceptedAt, v.acceptanceDigest, v.endedAt, experiment]));
  return { digest, todo, verification: v.id, head: v.headSha, base: v.baseSha, at: v.endedAt, reproduced: experiment !== undefined };
}

export function supportOutcome(d: SupportProofDeps, record: SupportCase): SupportOutcome {
  if (!record.scope) return { state: "pending" };
  if (!scopedSupport(d, record.scope)) return { state: "scope-changed" };
  if (record.triage?.kind === "question") return { state: "review-answer" };
  const exact = exactCaseDelivery(d, record);
  if (!exact) return { state: "pending" };
  const { todo, ...proof } = exact;
  if (record.triage?.kind === "incident") {
    const target = record.link?.environment;
    const recovery = target && todo.incidentId &&
      d.recovery?.(record.scope, record.link!.taskId, todo.id, todo.incidentId, proof.verification, proof.head);
    if (!recovery || recovery.mode !== "observed" || recovery.environment !== target) return { state: "reproduced-dev", ...proof };
    return { ...proof, state: "observed-recovery", recovery, digest: supportHash(JSON.stringify([proof.digest, recovery])) };
  }
  return { ...proof, state: "verified-dev" };
}

export function questionDigest(record: SupportCase, answer: string) {
  return supportHash(JSON.stringify([record.id, record.scope, record.triage, answer]));
}
