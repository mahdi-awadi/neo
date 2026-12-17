/**
 * The spend book (W4, ADR-0090): the ledger-backed `SpendSink` and the queries over the spend journal.
 * `book` works out the delta (spend.ts), writes one journal row and never throws; the queries sum rows into
 * `WindowSpend` figures for the meter, the guard, `/usage` and the metrics.
 */
import type { WorkClass } from "./budget";
import type { FreshCarrierRow, Ledger, SpendSumRow, SpendOrigin } from "./ledger";
import { journalFacts } from "./context-policy";
import { SPEND_DEFAULTS } from "./efficiency-cfg";
import { faults } from "./fault";
import { partialDelta, spendDelta } from "./spend";
import type { Delta, Reading } from "./spend";
import type { RateLimitSink, SpendSink } from "./spend-sink";
import type { RunTokens } from "./session-runner";
import { futureReset, type RateLimitInfo } from "./usage";
import { attributedSource } from "./spend-sink";

export { configureSpend, spendSink, configureRateLimitSamples, rateLimitSampleSink } from "./spend-sink";
export type { BookInput, RateLimitSampleData, RateLimitSink, SpendLabels, SpendSink, SpendSource } from "./spend-sink";

/** The boot sink for rate-limit samples: one `rate_limit_sample` ledger event per sample (the event `latestRateLimitSamples` reads). */
export function ledgerRateLimitSink(ledger: Pick<Ledger, "recordEvent">): RateLimitSink {
  return (sample) => void ledger.recordEvent("rate_limit_sample", { data: { ...sample } });
}

/** The ledger methods the book uses. */
export type SpendLedger = Pick<
  Ledger,
  "bookSpend" | "bookedTotal" | "spendSums" | "spendOrigins" | "spendTop" | "freshByCarrier" | "costUsdIn" | "orderTokens" | "sessionFacts"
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
  observations(since: number, until: number, maxAgeMs: number): SourceReading[];
  /** `excludeSources` leaves those sources out (the cache figures leave out `direct`: they are Neo's own). */
  window(q: { since: number; until: number; folder?: string }, opts?: { excludeSources?: readonly string[] }): WindowSpend;
  /** The `n` biggest run keys of a 7-day limit window (a direct session and its helpers share one), by tokens. */
  topRuns(resetsAt: number, n: number): Array<{ runKey: string; source: string; project?: string; total: number; forkTotal: number }>;
  /** `resetsAt` (epoch seconds) of the window; an unknown or past reset for `five_hour` falls back to the last 5 hours. */
  inLimitWindow(type: "five_hour" | "seven_day", resetsAt: number): WindowSpend;
  /** First calls of fresh queries by the order's carrier and by source (spec §5.5). */
  freshByCarrier(since: number, until: number): FreshCarrierRow[];
  orderTokens(orderId: string): RunTokens | undefined;
  /** True while bookings have failed `holdAfter` times in a row: the journal is stale, so the meter holds background work. */
  failing(): boolean;
  sessionFacts(sessionId: string): SessionContextFacts | undefined;
}

export interface SourceReading {
  provider: "claude" | "codex" | "unknown";
  source: "neo" | "direct" | "helper" | "unknown";
  status: "missing" | "unsupported" | "recent" | "stale";
  tokens?: number;
  lastAt?: number;
  helperCalls?: number;
  partial?: boolean;
}

/** Direct Claude helpers have their own transcripts. An SDK result may include helper calls in
 * its token total, so report those calls without adding or trying to infer their token share. */
function sourceReadings(groups: SpendOrigin[], until: number, maxAgeMs: number): SourceReading[] {
  const rows: SourceReading[] = [
    { provider: "claude", source: "neo", status: "missing" },
    { provider: "claude", source: "direct", status: "missing" },
    { provider: "claude", source: "helper", status: "missing" },
    { provider: "codex", source: "neo", status: "missing" },
    { provider: "codex", source: "direct", status: "unsupported" },
  ];
  for (const g of groups) {
    const provider = g.provider === "claude" || g.provider === "codex" ? g.provider : "unknown";
    let source: SourceReading["source"] = "unknown";
    if (g.source === "direct") {
      if (provider === "claude" && g.agentKind === "main") source = "direct";
      if (provider === "claude" && (g.agentKind === "helper" || g.agentKind === "fork")) source = "helper";
    } else if (provider !== "unknown" && attributedSource(g.source)) {
      source = "neo";
    }
    let row = rows.find(r => r.provider === provider && r.source === source);
    if (!row) {
      row = { provider, source, status: "missing" };
      rows.push(row);
    }
    row.tokens = (row.tokens ?? 0) + g.tokens;
    row.lastAt = Math.max(row.lastAt ?? g.lastAt, g.lastAt);
    row.status = until - row.lastAt > maxAgeMs ? "stale" : "recent";
    if (g.helperCalls) row.helperCalls = (row.helperCalls ?? 0) + g.helperCalls;
    if (g.partial) row.partial = true;
  }
  return rows;
}

/** The length of the five-hour limit window (its definition, not a tunable). */
const FIVE_HOURS_MS = 5 * 3_600_000;

function emptyWindow(): WindowSpend {
  return {
    total: 0, entries: 0, byClass: { interactive: 0, background: 0 }, bySource: {},
    cacheRead: 0, inputSide: 0, freshStarts: 0, freshCacheRead: 0, freshInputSide: 0,
  };
}

/** The SQL groups (by work class and source) added up into one window figure. */
function sumGroups(groups: SpendSumRow[]): WindowSpend {
  const w = emptyWindow();
  for (const g of groups) {
    w.entries += g.entries;
    w.total += g.total;
    const cls = g.workClass as WorkClass;
    w.byClass[cls] = (w.byClass[cls] ?? 0) + g.total;
    w.bySource[g.source] = (w.bySource[g.source] ?? 0) + g.total;
    w.cacheRead += g.cacheRead;
    w.inputSide += g.inputSide;
    w.freshStarts += g.freshStarts;
    w.freshCacheRead += g.freshCacheRead;
    w.freshInputSide += g.freshInputSide;
  }
  return w;
}

export function createSpendBook(d: {
  ledger: SpendLedger;
  limits: () => RateLimitInfo[];
  now: () => number;
  /** Booking failures in a row after which `failing()` is true (cfg.spend.sinkFailureHold). */
  holdAfter?: number;
}): SpendBook {
  const { ledger } = d;
  const holdAfter = d.holdAfter !== undefined && d.holdAfter >= 1 ? d.holdAfter : SPEND_DEFAULTS.sinkFailureHold;
  let reported = false;
  let holdReported = false;
  let failures = 0;
  /** One fault report per outage: a broken ledger would otherwise report on every result. A booking that works ends the outage. */
  const reportOnce = (e: unknown, ctx: Record<string, unknown>): void => {
    if (reported) return;
    reported = true;
    faults.report("spend.book", e, ctx);
  };

  /** The latest known reset (epoch seconds) of a window type, only while it is in the future. */
  const resetOf = (type: "five_hour" | "seven_day"): number | undefined => {
    try {
      return futureReset(d.limits(), type, d.now());
    } catch (e) {
      reportOnce(e, { step: "limits" });
      return undefined;
    }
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
        : partialDelta(previous, e.span.streamed, e.completed === true);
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
          ...(e.first && e.resumedFrom === undefined && e.span.firstCall ? { firstCall: e.span.firstCall } : {}),
          ...(w5h !== undefined ? { w5hReset: w5h } : {}),
          ...(w7d !== undefined ? { w7dReset: w7d } : {}),
        });
        failures = 0;
        reported = false;
        holdReported = false;
      } catch (err) {
        failures++;
        reportOnce(err, { sessionId: e.sessionId, runKey: e.runKey, seq: e.seq });
        // The journal is stale from here on: the meter holds background work once this is true, and says so once.
        if (failures >= holdAfter && !holdReported) {
          holdReported = true;
          faults.report("spend.book", err, { failures, hold: "background work is held until a booking works" });
        }
      }
      return delta;
    },
    failing: () => failures >= holdAfter,
    costUsdIn: (since, until) => ledger.costUsdIn(since, until),
    observations: (since, until, maxAgeMs) => sourceReadings(ledger.spendOrigins(since, until), until, maxAgeMs),
    window: (q, opts) => sumGroups(ledger.spendSums(q, opts)),
    topRuns: (resetsAt, n) => ledger.spendTop({ limitWindow: "seven_day", resetsAt }, n),
    freshByCarrier: (since, until) => ledger.freshByCarrier(since, until),
    inLimitWindow(type, resetsAt) {
      if (type === "five_hour" && !(resetsAt > d.now() / 1000)) {
        const now = d.now();
        return { ...sumGroups(ledger.spendSums({ since: now - FIVE_HOURS_MS, until: now })), lastFiveHours: true };
      }
      return sumGroups(ledger.spendSums({ limitWindow: type, resetsAt }));
    },
    orderTokens: (orderId) => ledger.orderTokens(orderId),
    sessionFacts: (sessionId) => journalFacts(ledger)(sessionId),
  };
}
