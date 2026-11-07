/**
 * The spend book (W4, ADR-0090): the ledger-backed `SpendSink` and the queries over the spend journal.
 * `book` works out the delta (spend.ts), writes one journal row and never throws; the queries sum rows into
 * `WindowSpend` figures for the meter, the guard, `/usage` and the metrics.
 */
import type { WorkClass } from "./budget";
import type { Ledger, SessionFacts, SpendRow } from "./ledger";
import { faults } from "./fault";
import { partialDelta, spendDelta } from "./spend";
import type { Delta, Reading } from "./spend";
import type { SpendSink } from "./spend-sink";
import type { RunTokens } from "./session-runner";
import type { RateLimitInfo } from "./usage";

export { configureSpend, spendSink } from "./spend-sink";
export type { BookInput, SpendLabels, SpendSink, SpendSource } from "./spend-sink";

/** The ledger methods the book uses. */
export type SpendLedger = Pick<
  Ledger,
  "bookSpend" | "bookedTotal" | "spendIn" | "costUsdIn" | "spendByLimitWindow" | "orderTokens" | "sessionFacts"
>;

/** What the journal knows about one session's context (spec §3.4): the one type lives in the context meter. */
export type { ContextFacts as SessionContextFacts } from "./context-meter";
import type { ContextFacts as SessionContextFacts } from "./context-meter";

export interface WindowSpend {
  total: number;
  entries: number;
  byClass: Record<WorkClass, number>;
  bySource: Partial<Record<string, number>>;
  /** Cache-read tokens. */
  cacheRead: number;
  /** input + cache read + cache write. */
  inputSide: number;
  /** First calls of fresh queries (rows that carry a `firstCall`). */
  freshStarts: number;
  freshCacheRead: number;
  freshInputSide: number;
  /** Set when no 5-hour sample was ever seen and the figures cover the last 5 hours instead (spec §4.7). */
  lastFiveHours?: true;
}

export interface SpendBook extends SpendSink {
  costUsdIn(since: number, until: number): number;
  window(q: { since: number; until: number; folder?: string }): WindowSpend;
  /** `resetsAt` (epoch seconds) of the window; an unknown or past reset for `five_hour` falls back to the last 5 hours. */
  inLimitWindow(type: "five_hour" | "seven_day", resetsAt: number): WindowSpend;
  orderTokens(orderId: string): RunTokens | undefined;
  sessionFacts(sessionId: string): SessionContextFacts | undefined;
}

/** The length of the five-hour limit window (its definition, not a tunable). */
const FIVE_HOURS_MS = 5 * 3_600_000;

interface FirstCallFacts {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function emptyWindow(): WindowSpend {
  return {
    total: 0, entries: 0, byClass: { interactive: 0, background: 0 }, bySource: {},
    cacheRead: 0, inputSide: 0, freshStarts: 0, freshCacheRead: 0, freshInputSide: 0,
  };
}

function sumRows(rows: SpendRow[]): WindowSpend {
  const w = emptyWindow();
  for (const r of rows) {
    w.entries++;
    w.total += r.total;
    const cls = r.workClass as WorkClass;
    w.byClass[cls] = (w.byClass[cls] ?? 0) + r.total;
    w.bySource[r.source] = (w.bySource[r.source] ?? 0) + r.total;
    w.cacheRead += r.cacheRead;
    w.inputSide += r.input + r.cacheRead + r.cacheWrite;
    if (r.firstCall && typeof r.firstCall === "object") {
      const f = r.firstCall as FirstCallFacts;
      const input = f.input ?? 0;
      const read = f.cacheRead ?? 0;
      const write = f.cacheWrite ?? 0;
      w.freshStarts++;
      w.freshCacheRead += read;
      w.freshInputSide += input + read + write;
    }
  }
  return w;
}

export function createSpendBook(d: { ledger: SpendLedger; limits: () => RateLimitInfo[]; now: () => number }): SpendBook {
  const { ledger } = d;
  let reported = false;
  /** One fault report per process: a broken ledger would otherwise report on every result. */
  const reportOnce = (e: unknown, ctx: Record<string, unknown>): void => {
    if (reported) return;
    reported = true;
    faults.report("spend.book", e, ctx);
  };

  /** The latest known reset (epoch seconds) of a window type, only while it is in the future. */
  const resetOf = (type: "five_hour" | "seven_day"): number | undefined => {
    let found: number | undefined;
    try {
      const nowSec = d.now() / 1000;
      for (const l of d.limits()) {
        if (l.rateLimitType === type && typeof l.resetsAt === "number" && l.resetsAt > nowSec) found = l.resetsAt;
      }
    } catch (e) {
      reportOnce(e, { step: "limits" });
    }
    return found;
  };

  return {
    book(e): Delta {
      let previous: Reading | undefined = e.previous;
      if (e.first && e.resumedFrom) {
        try {
          previous = ledger.bookedTotal(e.resumedFrom);
        } catch (err) {
          reportOnce(err, { step: "bookedTotal", sessionId: e.sessionId });
        }
      }
      const delta = e.reading
        ? spendDelta({ provider: e.provider, reading: e.reading, streamed: e.span.streamed, first: e.first, resumed: e.resumedFrom !== undefined, previous })
        : partialDelta(previous, e.span.streamed);
      try {
        const w5h = resetOf("five_hour");
        const w7d = resetOf("seven_day");
        const model = e.span.context?.model ?? e.span.firstCall?.model;
        ledger.bookSpend({
          at: e.at, provider: e.provider, sdkSessionId: e.sessionId,
          ...(e.resumedFrom !== undefined ? { resumedFrom: e.resumedFrom } : {}),
          runKey: e.runKey, seq: e.seq, rule: delta.rule,
          source: e.labels.source, workClass: e.labels.workClass,
          ...(e.labels.folder !== undefined ? { folder: e.labels.folder } : {}),
          ...(e.labels.project !== undefined ? { project: e.labels.project } : {}),
          ...(e.labels.orderId !== undefined ? { orderId: e.labels.orderId } : {}),
          ...(e.labels.todoId !== undefined ? { todoId: e.labels.todoId } : {}),
          ...(e.labels.loopRunId !== undefined ? { loopRunId: e.labels.loopRunId } : {}),
          ...(e.labels.replayRunId !== undefined ? { replayRunId: e.labels.replayRunId } : {}),
          spent: delta.spent, booked: delta.booked,
          streamed: e.span.apiCalls + e.span.subagentCalls > 0,
          apiCalls: e.span.apiCalls, subagentCalls: e.span.subagentCalls,
          ...(e.span.context ? { contextTokens: e.span.context.tokens } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(e.first && e.span.firstCall ? { firstCall: e.span.firstCall } : {}),
          ...(w5h !== undefined ? { w5hReset: w5h } : {}),
          ...(w7d !== undefined ? { w7dReset: w7d } : {}),
        });
      } catch (err) {
        reportOnce(err, { sessionId: e.sessionId, runKey: e.runKey, seq: e.seq });
      }
      return delta;
    },
    costUsdIn: (since, until) => ledger.costUsdIn(since, until),
    window: (q) => sumRows(ledger.spendIn(q)),
    inLimitWindow(type, resetsAt) {
      if (type === "five_hour" && !(resetsAt > d.now() / 1000)) {
        const now = d.now();
        return { ...sumRows(ledger.spendIn({ since: now - FIVE_HOURS_MS, until: now })), lastFiveHours: true };
      }
      return sumRows(ledger.spendByLimitWindow(type, resetsAt));
    },
    orderTokens: (orderId) => ledger.orderTokens(orderId),
    sessionFacts(sessionId) {
      const f: SessionFacts | undefined = ledger.sessionFacts(sessionId);
      if (!f) return undefined;
      return {
        ...(f.contextTokens !== undefined ? { contextTokens: f.contextTokens } : {}),
        ...(f.model !== undefined ? { model: f.model } : {}),
        responses: f.apiCalls, firstAt: f.firstAt, lastAt: f.lastAt,
      };
    },
  };
}
