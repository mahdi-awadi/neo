/** A supported ledger cause is a hypothesis until an independent experiment confirms it. */
import { z } from "zod";
import { boundTodoVerification } from "./delivery-proof";
import type { Ledger, StoredVerification } from "./ledger";
import { workspaceSha256 } from "./main-workspace-file-access";
import type { Evidence } from "./verdict";
import { expandRun } from "./reproduce";
import type { ResolvedPolicy } from "./verify-policy";
import { exactPortfolioProof } from "./workspace-portfolio-view";
import { wizardRoot, wizardScope } from "./workspace-wizard-scope";
import { wizardTask } from "./workspace-wizard-artifacts";
import { readWizard, storedWizardPlan, wizardDeliveryMatches } from "./workspace-wizard-store";
import { opsCommit, opsEnvironment, opsHash, opsTime, freshOperations } from "./operations-inputs";

/** Structural subset of the protected monitor reader. */
export interface OperationsEpisode {
  id: number;
  episode: string;
  project: string;
  folder: string;
  checkout: string;
  environment: z.infer<typeof opsEnvironment>;
  baseSha: string;
  signal: string;
  contract?: string;
  resource: string;
  pin: string;
  grantRevision: number;
  failureAt: number;
  observation: string;
  wizardId?: string;
  planId?: number;
  todoId?: number;
}

export const confirmationSchema = z.strictObject({
  incident: z.int().positive(), episode: opsHash, verification: z.int().positive(), base: opsCommit,
  head: opsCommit, criterion: opsHash, experiment: opsHash, evidence: opsHash, checkedAt: opsTime,
  cause: z.int().positive().optional(),
});

const hasEnginePass = (v: StoredVerification, kind: Evidence["kind"]) =>
  v.evidence.some(e => e.kind === kind && e.source === "engine" && e.ok && !e.timedOut && e.reusedFrom === undefined);

export function regressionEvidence(v: StoredVerification) {
  const tests = v.evidence.filter(e => e.kind === "reproduction" && /^(?:base|head)-[1-9]\d*$/.test(e.name));
  const bases = tests.filter(e => e.name.startsWith("base-"));
  const heads = tests.filter(e => e.name.startsWith("head-"));
  const seen = new Set(tests.map(e => e.name));
  const summary = v.evidence.filter(e => e.kind === "reproduction" && e.name === "reproduced");
  if (summary.length !== 1 || summary[0]?.source !== "engine" || !summary[0].ok || !summary[0].ref ||
      !bases.length || bases.length !== heads.length || seen.size !== tests.length ||
      !tests.every(e => e.source === "engine" && e.ok && !e.timedOut && e.cmd?.length) ||
      !bases.every(e => e.note === "assertion_failure" && typeof e.exit === "number" && e.exit !== 0) ||
      !heads.every(e => e.note === "pass" && e.exit === 0) ||
      !bases.every(e => heads.some(h => h.name === e.name.replace(/^base-/, "head-") && JSON.stringify(h.cmd) === JSON.stringify(e.cmd)))) return;
  return workspaceSha256(JSON.stringify([summary[0].ref, tests.map(e => [e.name, e.cmd, e.exit, e.note, e.sha256, e.excerpt])]));
}

export function exactIncidentTask(ledger: Ledger, episode: OperationsEpisode, now: number) {
  if (episode.environment !== "dev" || episode.signal !== "behavior" || !episode.contract || !episode.wizardId || !episode.planId || !episode.todoId) return;
  const todo = ledger.todoById(episode.todoId);
  const plan = ledger.planById(episode.planId);
  const receipt = storedWizardPlan(ledger, episode.planId);
  const wizard = readWizard(ledger, episode.wizardId);
  if (!todo || !plan || !receipt || !wizard || receipt.id !== episode.wizardId || !wizardDeliveryMatches(receipt, plan) ||
      receipt.scope.stamp !== episode.checkout || wizard.summary.planId !== plan.id || wizard.summary.flow !== "bug" ||
      wizard.preview?.hash !== receipt.review || wizard.scope?.stamp !== episode.checkout ||
      plan.project !== episode.project || plan.folder !== episode.folder || plan.todoId !== todo.id ||
      !["executing", "done"].includes(plan.status) || plan.gate !== "approval" || plan.heldAt !== undefined ||
      todo.createdBy !== "operator" || todo.workClass !== "interactive" || todo.workKind !== "bug" || todo.lane !== "main" || todo.execution !== "exclusive" ||
      todo.planId !== plan.id || todo.incidentId !== episode.id || !todo.orderId) return;
  const incidentRef = z.strictObject({ id: z.int().positive(), episode: opsHash });
  for (const bound of [wizard, receipt]) {
    const ref = incidentRef.safeParse("incident" in bound ? bound.incident : undefined).data;
    if (ref?.id !== episode.id || ref.episode !== episode.episode) return;
  }
  const root = wizardRoot(receipt.root);
  if (!root || root.identity !== receipt.rootIdentity || wizardScope(root, episode.project)?.stamp !== episode.checkout) return;
  const { task } = wizardTask(wizard);
  if (task.id !== episode.wizardId || !task.criteria.some(text => workspaceSha256(text) === episode.contract)) return;
  const policy = ledger.acceptedPolicy(todo.folder);
  const exact = exactPortfolioProof(ledger, receipt.scope, todo, task, policy);
  const proof = boundTodoVerification(ledger, todo);
  const v = proof?.row;
  const claim = ledger.latestClaim(todo.orderId);
  if (!exact?.verified || !v || v.id !== exact.verificationId || proof?.verdict !== "ready" ||
      v.baseSha !== episode.baseSha || v.headSha === v.baseSha || claim?.status !== "ready" || claim.ref?.commit !== v.headSha ||
      v.endedAt > now || v.startedAt < episode.failureAt ||
      !(["review", "tester", "reproduction"] as const).every(kind => v.required.includes(kind)) ||
      !hasEnginePass(v, "review") || !hasEnginePass(v, "tester")) return;
  const evidence = regressionEvidence(v);
  const spec = (policy?.body as ResolvedPolicy | undefined)?.reproduce;
  const tests = v.evidence.find(e => e.kind === "reproduction" && e.name === "reproduced")?.ref?.split(",");
  if (!evidence || !spec || !tests?.length) return;
  const argv = JSON.stringify(expandRun(spec.run, tests));
  if (v.evidence.some(e => e.kind === "reproduction" && /^(?:base|head)-[1-9]\d*$/.test(e.name) && JSON.stringify(e.cmd) !== argv)) return;
  return { v, evidence, todo, plan, policy };
}

export function incidentCause(ledger: Ledger, episode: OperationsEpisode, proof: ReturnType<typeof exactIncidentTask>,
  raw: unknown, now: number, maxAgeMs: number) {
  const suspected = { cause: "suspected" as const, defect: proof ? "regression-reproduced" as const : "unknown" as const };
  if (!proof || !proof.todo.orderId) return suspected;
  const { v, evidence } = proof;
  const confirm = confirmationSchema.safeParse(raw).data;
  if (!confirm || confirm.incident !== episode.id || confirm.episode !== episode.episode || confirm.verification !== v.id ||
      confirm.base !== v.baseSha || confirm.head !== v.headSha || confirm.criterion !== episode.contract ||
      confirm.evidence !== evidence || confirm.checkedAt < v.endedAt || !freshOperations(confirm.checkedAt, now, maxAgeMs)) return suspected;
  const defect = "contract-reproduced" as const;
  const ref = { orderId: proof.todo.orderId, todoId: proof.todo.id };
  const causes = v.evidence.filter(e => e.kind === "cause" && e.source === "worker" && e.ok && /^cause:[1-9]\d*$/.test(e.ref ?? ""));
  const cause = causes.length === 1 ? ledger.causeById(Number(causes[0]!.ref!.slice(6))) : undefined;
  if (!cause || confirm.cause !== cause.id || ledger.latestCause(ref)?.id !== cause.id || cause.orderId !== ref.orderId ||
      cause.todoId !== ref.todoId || cause.project !== episode.project || cause.folder !== episode.folder || cause.headSha !== v.baseSha ||
      cause.kind !== "suspected" || cause.status !== "supported" || cause.causeProject && cause.causeProject !== episode.project ||
      cause.supportedBy === undefined || cause.recordedAt < episode.failureAt || cause.recordedAt > v.startedAt ||
      "noDefectFound" in cause.body || workspaceSha256(cause.body.distinguishingExperiment) !== confirm.experiment) {
    return { cause: "suspected" as const, defect };
  }
  // Support can only be recorded once. The current verification and confirmation above must also link this cause.
  const support = ledger.verificationById(cause.supportedBy);
  if (!support || support.result !== "pass" || support.orderId !== v.orderId || support.todoId !== v.todoId ||
      support.baseSha !== v.baseSha || support.headSha !== v.headSha || support.policyHash !== v.policyHash ||
      support.folder !== v.folder || support.project !== v.project || support.endedAt > v.endedAt || !regressionEvidence(support) ||
      !support.evidence.some(e => e.kind === "cause" && e.source === "worker" && e.ok && e.ref === "cause:" + cause.id)) return { cause: "suspected" as const, defect };
  return { cause: "confirmed" as const, defect, causeId: cause.id };
}
