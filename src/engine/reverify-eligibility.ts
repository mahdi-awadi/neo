import type { TodoRow } from "./ledger";
/** Shared durable eligibility; callers separately require the current order and success claim. */
export function isReverifyEligible(todo: Pick<TodoRow, "status" | "failure">): boolean {
  return todo.status === "awaiting-acceptance" || (todo.status === "failed" &&
    (todo.failure === "verify_unavailable" || todo.failure?.startsWith("verdict:") === true));
}
