// ADR-0131. A native user owns a checkout until an explicit return or a clean cancellation.
// This survives /todo resume, daemon restart and expiry. A handoff never times out into a second writer.
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Ledger } from "./ledger";

export const NATIVE_KEY = "native_handoffs_v1";
export interface NativeBrief {
  provider: "claude" | "codex";
  project: string;
  revision: string;
  scope: string[];
  task: string;
  failingChecks: string[];
  nextStep: string;
  expiresAt: number;
}
export interface NativeLease {
  folder: string; checkout: string; branch: string;
  todoId: number; orderId: string; brief: NativeBrief;
  inspected?: { revision: string; at: number; afterVerification: number };
}

let owner: Ledger | undefined;
export function configureNativeHandoffs(ledger: Ledger | undefined): void { owner = ledger; }
export function ownsNativeGate(ledger: Ledger): boolean { return owner === ledger; }

export function nativeLeases(ledger: Pick<Ledger, "getMeta">): NativeLease[] {
  const row = ledger.getMeta(NATIVE_KEY);
  if (!row) return [];
  if (!Array.isArray(row.value) || row.value.some(r => typeof r?.folder !== "string" || !r.folder)) {
    throw Error("Unreadable native handoff state");
  }
  return row.value;
}

export function overlapsCheckout(a: string, b: string): boolean {
  const path = (folder: string) => {
    try { return realpathSync(folder); } catch { return resolve(folder); }
  };
  const x = path(a), y = path(b);
  return x === y || x.startsWith(y + sep) || y.startsWith(x + sep);
}

/** Called synchronously immediately before a run enters the live set. */
export function nativeHold(folder: string, todoId?: number): string | undefined {
  if (!owner) return;
  try {
    const lease = nativeLeases(owner).find(l => (todoId === undefined || l.todoId === todoId) && overlapsCheckout(l.folder, folder));
    if (lease) return `Checkout held for native handoff #${lease.todoId}. Return or cancel it first.`;
  } catch { return "Cannot confirm native handoff ownership. Worker held."; }
}
