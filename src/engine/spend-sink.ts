/**
 * The spend sink contract and its boot registry (W4, ADR-0090). A small leaf with type-only imports: the session
 * runner books through it, so the runner never imports the ledger. `spend-book.ts` implements `SpendSink` and
 * re-exports these names; the daemon calls `configureSpend` once at boot.
 */
import type { WorkClass } from "./budget";
import type { Delta, Reading, TallySpan } from "./spend";

const SPEND_SOURCES = [
  "dispatch", "project", "company", "loop", "judge", "review", "consult", "ingress",
  "summary", "handoff", "secretary", "dream", "replay", "direct", "unlabelled",
] as const;
export type SpendSource = typeof SPEND_SOURCES[number];

/** A two-way Neo/direct split would misattribute an unknown or unlabelled source. */
export function attributedSource(source: string): boolean {
  return source !== "unlabelled" && SPEND_SOURCES.some(s => s === source);
}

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
  /** A partial span (no `reading`) that a result closed whose usage was unreadable: the turn finished, so the session's
   *  booked total grows by the span. Unset: an aborted turn (the booked total stays). */
  completed?: boolean;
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

/** One `rate_limit_sample` ledger event's data: the window the CLI reported, as it was when a sample fell due. */
export interface RateLimitSampleData {
  type: string;
  utilization: number | null;
  resetsAt: number | null;
  status: string | null;
  /** Where the number came from: a rate-limit event, the usage endpoint, or an operator's status line file (T13). */
  via?: "event" | "usage" | "statusline";
}
/** Records one sample. Never needs to be awaited; a throw is ignored by the runner. */
export type RateLimitSink = (sample: RateLimitSampleData) => void;

let rateLimitSink: RateLimitSink | undefined;

/** Set once at boot, like `configureSpend`: every run (dispatch, loop, judge, review, consult, ingress) then records its
 *  samples, not only the runs whose handlers forward `onEvent`. `undefined` clears it (the runner then uses `onEvent`). */
export function configureRateLimitSamples(sink: RateLimitSink | undefined): void {
  rateLimitSink = sink;
}
export function rateLimitSampleSink(): RateLimitSink | undefined {
  return rateLimitSink;
}
