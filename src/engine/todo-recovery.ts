import { PAGE_MAX, type Ledger, type PlanRow, type TodoRow } from "./ledger";
import { helperProgress } from "./helper-progress";

/** Persist the attempt identity before granting a risky call. Its effects can outlive
 * the process even if the tool result never arrives. No command or approval text is stored. */
export function markApprovedEffect(ledger: Ledger, todoId: number, orderId: string, at: number): void {
  ledger.setMeta(`todo-approved:v1:${todoId}`, orderId, at);
}

export function requiresEffectReview(ledger: Ledger, t: TodoRow, failure?: string): boolean {
  if (t.workKind === "migration" || t.workKind === "browser" || t.laneKind === "ops") return true;
  // ADR-0097: the owner fork was rejected before work began. The next launch is cold.
  // Boot recovery has no such proof, and an approval always takes precedence.
  const rejectedFork = failure === "resume_missing" && t.laneKind === "pr" && t.prLinkId !== undefined && t.attempts === 0;
  if (!rejectedFork && (t.prLinkId !== undefined || t.laneKind === "pr")) return true;
  return !!t.orderId && (ledger.getMeta(`todo-approved:v1:${t.id}`)?.value === t.orderId || ledger.autoApprovalsFor(t.orderId).length > 0);
}

/** A private plan's approval survives the runner that established it. */
export function privatePlanHold(ledger: Ledger, t: TodoRow): { plan: PlanRow; decisionId?: string } | undefined {
  const orderId = t.orderId;
  if (!orderId) return;
  const workspace = ledger.mainWorkspaceForTodo(t.id);
  if (!workspace || workspace.currentTodoId !== t.id || workspace.projectFolder !== t.folder ||
      (workspace.orderId !== undefined && workspace.orderId !== orderId)) return;
  const awaiting = (plan: PlanRow | undefined): plan is PlanRow => plan?.folder === workspace.path &&
    plan.heldAt !== undefined && plan.gate === "approval" && (plan.status === "draft" || plan.status === "sent");
  for (const decision of ledger.openDecisionsForOrder(orderId)) {
    const plan = ledger.planByCard(decision.id);
    if (awaiting(plan)) return { plan, decisionId: decision.id };
  }
  // The card may never have reached the operator. The hold event still ties the
  // waiting version to this writer. Treat the absent review as unavailable.
  for (const hold of ledger.listEvents({ kind: "plan_held", orderId, limit: PAGE_MAX })) {
    const planId = hold.data?.planId;
    if (typeof planId !== "number") continue;
    const plan = ledger.planById(planId);
    if (awaiting(plan)) return { plan };
  }
}

/** Both the boot report and queue recovery use this decision. The dispatch sweep writes
 * a synthetic end before the queue recovers, which cannot certify a real completion. */
export function recoveryHold(ledger: Ledger, t: TodoRow, autoReclaim = true) {
  const id = t.orderId;
  if (id) {
    const end = ledger.listEvents({ kind: "dispatch_end", orderId: id, limit: 1 })[0];
    if (ledger.getOutcome(id)?.status === "done" || end?.data?.ok === true) return "completed";
    if ((!end || end.data?.interrupted === "engine restart") && ledger.orderFacts(id).verifyMode === "enforce"
      && ledger.listEvents({ kind: "verify_started", orderId: id, limit: 1 }).length) return "verifying";
  }
  if (helperProgress(ledger, t.id)?.stopped) return "no_progress";
  if (requiresEffectReview(ledger, t)) return "effect_unknown";
  if (!autoReclaim) return "reclaim_held";
}
