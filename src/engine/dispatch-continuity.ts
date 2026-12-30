import type { Provider } from "../types";
import type { ClaudeBillingMode } from "./claude-auth";
import { SUB_CHAT } from "./chats";
import { noteStamp } from "./context-policy";
import type { ContextEventRow, Ledger } from "./ledger";

/** Resolve bounded engine-owned ancestry. Orders, not similarity or registry names, establish continuity. */
export function taskContinuity(ledger: Ledger, folder: string, todoId: number, provider: Provider, billing: ClaudeBillingMode) {
  function ownsOrder(orderId: string | undefined, previousTodo?: number): boolean {
    if (!orderId) return false;
    const order = ledger.orderById(orderId);
    if (!order || order.source !== "neo" || order.folder !== folder || order.chatId !== SUB_CHAT) return false;
    const expected = previousTodo ?? ledger.orderFacts(orderId).todoId;
    if (expected === undefined) return false;
    let id: number | undefined = todoId;
    for (let depth = 0; id !== undefined && depth < 64; depth++) {
      const todo = ledger.todoById(id);
      if (!todo || todo.folder !== folder || todo.lane !== "main" || todo.createdBy === "customer") return false;
      if (id === expected) return true;
      // Engine-created continuation IDs point backwards and cannot form cycles.
      id = todo.continuationOf !== undefined && todo.continuationOf < id ? todo.continuationOf : undefined;
    }
    return false;
  }
  function owner() {
    const row = ledger.lastDispatchSessionOwner(folder, SUB_CHAT);
    if (!row || row.provider !== provider || row.todoId === undefined || !ownsOrder(row.orderId, row.todoId)) return;
    if (provider === "subscription") {
      const value = ledger.getMeta(`worker-context-launch:${row.sessionId}`)?.value as { claudeBilling?: unknown } | undefined;
      if (value?.claudeBilling !== billing) return;
    }
    return row;
  }
  return {
    owner,
    ownsOrder,
    ownsHandoff: (event: ContextEventRow) => {
      const detail = event.detail;
      return event.folder === folder && detail?.provider === provider &&
        (provider !== "subscription" || detail.claudeBilling === billing) &&
        typeof detail.dispatchOrderId === "string" && ownsOrder(detail.dispatchOrderId) &&
        typeof detail.noteStamp === "string" && detail.noteStamp === noteStamp(folder);
    },
  };
}
