// W8 atomic batch input and outcome records (ADR-0109). Type-only imports avoid ledger/dispatch cycles.
import type { AcceptanceItem } from "./acceptance";
import type { WorkClass } from "./budget";
import type { Cause, TodoRow } from "./ledger";
import type { OrderSize } from "./order-size";
import type { WorkKind } from "./verdict";

export interface BatchBrief {
  project: string; task: string; size?: OrderSize;
  workKind?: WorkKind; acceptance?: AcceptanceItem[];
}
export interface BatchInput {
  key: string;
  children: Array<BatchBrief & { execution?: "auto" | "exclusive" }>;
  synthesis: BatchBrief;
}
export interface BatchCaller {
  parentOrderId: string; source: "neo"; company: true;
  workClass: WorkClass; cause?: Cause;
}
export type BatchResult = { ok: true; id: number; children: number[]; synthesis: number; reused: boolean; runningChildren?: number[] }
  | { ok: false; reason: string };
export interface ChildOutcome {
  ordinal: number; rootTodoId: number; currentTodoId: number;
  todoIds: number[]; status: Extract<TodoRow["status"], "done" | "failed" | "cancelled">;
  orderId?: string; branch?: string; headSha?: string;
  verdict?: string; reason?: string; summary: string;
  evidenceRefs: string[]; retainedWorkspace: boolean;
  omittedEvidenceRefs?: number; omittedEvidenceSections?: number;
}
