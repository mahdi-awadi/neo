/** Synchronous durable verdict effects shared by canonical and owned re-verification.
 * Callers provide the transaction; errors must escape so the complete effect rolls back. */
import type { Ledger, TodoRow } from "./ledger";
import { acceptanceState } from "./acceptance";
import { raise } from "./attention";
import { todoEndFor, type TodoVerdictEnd } from "./verdict";

type EffectLedger = Pick<Ledger, "transaction" | "attentionRows" | "insertAttention" | "updateAttention" | "setPin" | "updateTodo" | "todoById" | "recordEvent">;

export function settleTodoVerifyItems(ledger: EffectLedger, t: TodoRow, at: number, keep?: string): void {
  for (const row of ledger.attentionRows(t.project, "verify")) {
    if (row.key === `todo:${t.id}` && row.resolvedAt === undefined && row.kind !== keep) ledger.updateAttention(row.id, { resolvedAt: at });
  }
}
export function raiseTodoAcceptance(ledger: EffectLedger, t: TodoRow, at: number): void {
  const unmet = acceptanceState(t.acceptance, t.passes).unmetHuman;
  raise(ledger, {
    project: t.project, folder: t.folder, source: "verify", kind: "acceptance", key: `todo:${t.id}`, severity: "high",
    title: `#${t.id} is ready but waits for your check`, detail: unmet.map(i => i.text).join(" · "),
    facts: { todo: t.id, unmet: unmet.length, items: unmet.map(i => i.text).join(" · ") },
  }, at);
}
export function raiseTodoVerifyFailure(ledger: EffectLedger, t: TodoRow, failure: string | undefined, reason: string, at: number): void {
  const kind = failure === "verify_unavailable" ? "verify_unavailable" : failure === "verdict:stale" ? "verdict_stale" : undefined;
  if (!kind) return;
  raise(ledger, {
    project: t.project, folder: t.folder, source: "verify", kind, key: `todo:${t.id}`, severity: "high",
    title: kind === "verify_unavailable" ? `#${t.id} could not be verified` : `#${t.id} changed after it was verified`,
    detail: reason, facts: { todo: t.id, reason },
  }, at);
}
export function applyTodoVerdictEffects(ledger: EffectLedger, t: TodoRow, v: TodoVerdictEnd, at: number,
  doneNext?: (t: TodoRow) => string): { todo: TodoRow; next: string; done: boolean } {
  const r = todoEndFor(v, { transient: false }, acceptanceState(t.acceptance, t.passes).complete);
  let next: string;
  let done = false;
  if (!r.ok) {
    ledger.updateTodo(t.id, { status: "failed", failure: r.failure, result: v.reason, endedAt: at });
    settleTodoVerifyItems(ledger, t, at, r.failure === "verify_unavailable" ? "verify_unavailable" : r.failure === "verdict:stale" ? "verdict_stale" : undefined);
    raiseTodoVerifyFailure(ledger, t, r.failure, v.reason, at);
    next = `failed (${r.failure})`;
  } else if ("awaitingAcceptance" in r) {
    ledger.updateTodo(t.id, { status: "awaiting-acceptance", failure: null, result: v.reason, endedAt: at });
    settleTodoVerifyItems(ledger, t, at, "acceptance");
    raiseTodoAcceptance(ledger, t, at);
    next = "waiting for your check";
  } else {
    ledger.updateTodo(t.id, { status: "done", failure: null, result: v.reason, endedAt: at });
    settleTodoVerifyItems(ledger, t, at);
    done = true;
    next = doneNext?.(t) ?? "done";
  }
  ledger.recordEvent("verdict_applied", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id: t.id, verdict: v.verdict, next }, cause: t.cause });
  return { todo: ledger.todoById(t.id)!, next, done };
}
