/**
 * The spend sink contract and its boot registry (W4, ADR-0090). A small leaf with type-only imports: the session
 * runner books through it, so the runner never imports the ledger. `spend-book.ts` implements `SpendSink` and
 * re-exports these names; the daemon calls `configureSpend` once at boot.
 */
import type { WorkClass } from "./budget";
import type { Delta, Reading, TallySpan } from "./spend";

export type SpendSource =
  | "dispatch" | "project" | "company" | "loop" | "judge" | "review" | "consult" | "ingress"
  | "summary" | "handoff" | "secretary" | "dream" | "replay" | "unlabelled";

/** What a run was launched for: the source, the work class and the ids a spend entry carries. */
export interface SpendLabels {
  source: SpendSource;
  workClass: WorkClass;
  folder?: string;
  project?: string;
  orderId?: string;
  todoId?: number;
  loopRunId?: number;
  replayRunId?: number;
}

/** One booking: a result (Claude), a turn (Codex) or a partial span. */
export interface BookInput {
  provider: "claude" | "codex";
  sessionId: string;
  /** The `resume` id of this query(), with or without a fork. */
  resumedFrom?: string;
  runKey: string;
  /** Counts from 1 within a `runKey`. */
  seq: number;
  at: number;
  /** Absent for a partial span (streamed usage, no result). */
  reading?: Reading;
  span: TallySpan;
  first: boolean;
  /** Not first: this query's previous booked total. First: absent (the sink reads the resume source's total). */
  previous?: Reading;
  labels: SpendLabels;
}

/** Never throws. A ledger fault books nothing, returns the delta computed from `previous`, and reports once per process. */
export interface SpendSink {
  book(e: BookInput): Delta;
}

let current: SpendSink | undefined;

/** Set once at boot (like the loop builtins). `undefined` clears it. */
export function configureSpend(sink: SpendSink | undefined): void {
  current = sink;
}

/** The boot sink; undefined in a bare process or test (the runner then computes deltas and books nothing). */
export function spendSink(): SpendSink | undefined {
  return current;
}
