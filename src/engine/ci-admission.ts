// An optional, durable launch precondition for configured CI specialists. The web
// wiring installs the current local policy at boot. A queue recovered without it
// cannot start the old specialist on the authority of a stale webhook.
import type { Ledger, TodoRow } from "./ledger";
import type { CiWorkKind } from "./triggers";

export interface CiTask {
  workKind: CiWorkKind;
  trigger: string;
  binding: string;
  head: string;
  expiresAt: number;
}

type Check = (task: CiTask, t: TodoRow, at: number) => boolean;
const policies = new WeakMap<Ledger, Check>();
const key = (id: number) => "workspace:ci:task:" + id;
export function installCiChecks(ledger: Ledger, validate: Check) { policies.set(ledger, validate); }

export function bindCiTask(ledger: Ledger, task: CiTask, t: TodoRow) {
  if (t.lane !== "main" || t.workClass !== "background" || t.createdBy !== "company" || t.workKind !== task.workKind)
    throw Error("Invalid CI task");
  ledger.setMeta(key(t.id), task, t.createdAt);
}

export function ciAdmission(ledger: Ledger, t: TodoRow, at: number): "ordinary" | "current" | "stale" {
  if (t.workClass !== "background" || t.createdBy !== "company" || !["bug", "ui", "contract"].includes(t.workKind)) return "ordinary";
  const receipt = ledger.getMeta(key(t.id));
  if (!receipt) return "ordinary";
  const task = receipt.value as CiTask;
  if (!task || task.workKind !== t.workKind || !(at < task.expiresAt)) return "stale";
  return policies.get(ledger)?.(task, t, at) ? "current" : "stale";
}
