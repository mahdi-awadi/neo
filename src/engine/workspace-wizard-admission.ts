import { matchesAdmittedAcceptance } from "./acceptance";
import { isMonitorIncident } from "./incident-monitor-identity";
import { validateMonitorIntake } from "./incident-monitor-intake";
import { basename } from "node:path";
import type { Ledger, PlanRow, TodoRow } from "./ledger";
import type { Registry } from "./registry";
import { sessionProjectFolder } from "./workspace-activity";
import { createEngineWorkspaceFiles } from "./main-workspace-file-access";
import { readPortfolio, type PortfolioScope } from "./workspace-portfolio";
import { wizardTask } from "./workspace-wizard-artifacts";
import { WIZARD_FILE_BYTES, wizardHead } from "./workspace-wizard-evidence";
import { wizardRoot, wizardScope } from "./workspace-wizard-scope";
import { isWizardPlanPath, readWizard, storedWizardPlan, wizardDigest, wizardDeliveryMatches, type WizardPlanReceipt } from "./workspace-wizard-store";

export function wizardScopeMatches(ledger: Ledger, receipt: WizardPlanReceipt, rootFolder: string | undefined, sessions?: Registry) {
  if (rootFolder !== receipt.root) return false;
  const root = wizardRoot(rootFolder);
  if (!root || root.identity !== receipt.rootIdentity) return false;
  if (wizardScope(root, receipt.scope.project)?.stamp !== receipt.scope.stamp) return false;
  return workspaceScopeUnambiguous(ledger, receipt.scope, sessions);
}

export function workspaceScopeUnambiguous(ledger: Ledger, { project, folder }: PortfolioScope, sessions?: Registry) {
  if (sessions?.list().some(session => {
    const path = sessionProjectFolder(session);
    return basename(path) === project && path !== folder;
  }) || ledger.folders().some(path => basename(path) === project && path !== folder) ||
      ledger.projectListFacts().todos.some(todo => basename(todo.folder) === project && todo.folder !== folder) ||
      ledger.listPlans(project, 200).some(plan => plan.folder !== folder) ||
      ledger.acceptedCatalogs().some(entry => entry.project === project && entry.folder !== folder)) return false;
  return true;
}

/** undefined for an ordinary plan, null for a wizard whose frozen review is no longer current. */
export function wizardPlanAdmission(ledger: Ledger, plan: PlanRow, root: string | undefined, sessions?: Registry) {
  const receipt = storedWizardPlan(ledger, plan.id);
  if (receipt === undefined) return isWizardPlanPath(plan.path) ? null : undefined;
  if (!receipt || !wizardDeliveryMatches(receipt, plan) || plan.gate !== "approval" || plan.heldAt !== undefined) return null;
  try {
    if (!wizardScopeMatches(ledger, receipt, root, sessions)) return null;
    const row = readWizard(ledger, receipt.id);
    if (!row?.preview || row.summary.planId !== plan.id || row.preview.hash !== receipt.review ||
        wizardDigest(row.incident) !== wizardDigest(receipt.incident) ||
        row.scope?.stamp !== receipt.scope.stamp) return null;
    const saved = readPortfolio(ledger, receipt.scope);
    if (saved.roadmap.stage === "paused" || saved.roadmap.stage === "retired" || ledger.todoPaused(plan.folder)) return null;
    const linked = saved.links.find(link => link.taskId === receipt.id);
    if (!linked || !("plan" in linked) || linked.plan.id !== plan.id || linked.plan.version !== receipt.version ||
        linked.plan.sha256 !== receipt.sha256) return null;
    const { task, acceptance } = wizardTask(row);
    const bound = saved.roadmap.tasks.find(item => item.id === task.id);
    if (!bound || wizardDigest(bound) !== wizardDigest(task)) return null;
    const files = createEngineWorkspaceFiles(plan.folder, WIZARD_FILE_BYTES);
    const head = wizardHead(files);
    if (head.status === "unknown" || wizardDigest(head) !== receipt.head) return null;
    const latestRoot = wizardRoot(root);
    if (row.preview.artifacts.some(artifact => files.mutationSnapshot(artifact.path)?.sha256 !== artifact.sha256) ||
        !latestRoot || wizardScope(latestRoot, plan.project)?.stamp !== receipt.scope.stamp) return null;
    const incident = receipt.incident ? validateMonitorIntake(ledger, receipt.incident, receipt.scope, {
      wizardId: receipt.id, planId: plan.id, todoId: plan.todoId, criteria: task.criteria,
    }) : undefined;
    if (receipt.incident && (!incident || task.workKind !== "bug")) return null;
    return { task, acceptance, incident };
  } catch { return null; }
}

export function wizardTodoAdmission(ledger: Ledger, todo: TodoRow, root: string | undefined, sessions?: Registry): "ordinary" | "current" | "stale" {
  const source = todo.incidentId === undefined ? undefined : ledger.incidentById(todo.incidentId);
  const monitor = source && isMonitorIncident(source);
  if (todo.planId === undefined) return monitor ? "stale" : "ordinary";
  const plan = ledger.planById(todo.planId);
  if (storedWizardPlan(ledger, todo.planId) === undefined)
    return monitor || plan && isWizardPlanPath(plan.path) ? "stale" : "ordinary";
  if (!plan || plan.status !== "executing" || plan.folder !== todo.folder || plan.project !== todo.project ||
      todo.createdBy !== "operator" || todo.workClass !== "interactive" || todo.lane !== "main" ||
      todo.execution !== "exclusive" || plan.todoId !== todo.id) return "stale";
  const current = wizardPlanAdmission(ledger, plan, root, sessions);
  return current && current.incident?.id === todo.incidentId && current.task.workKind === todo.workKind && matchesAdmittedAcceptance(todo.acceptance, current.acceptance) ? "current" : "stale";
}
