/** Observe usage attempts inside one replay dispatch, including verification workers and SDK retries.
 * Exact spend labels still control attribution. The receipt only states what the journal must contain. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SpendLabels } from "./spend-sink";

export interface ReplayUsageReceipt {
  bookings: number;
  tokenGaps: string[];
  costGaps: string[];
}
interface ObservedQuery {
  labels: SpendLabels;
  bookings: number;
  tokensKnown: boolean;
  costKnown: boolean;
  closed: boolean;
}
interface ReplayUsage {
  scope<T>(fn: () => T): T;
  receipt(orderId?: string): ReplayUsageReceipt;
}

const queries = new AsyncLocalStorage<ObservedQuery[]>();

export function observeReplayQuery(labels: SpendLabels): {
  book(tokensKnown: boolean, costKnown: boolean): void;
  missing(): void;
  finish(): void;
} | undefined {
  const running = queries.getStore();
  if (!running) return undefined;
  const query = { labels, bookings: 0, tokensKnown: true, costKnown: true, closed: false };
  running.push(query);
  return {
    book(tokensKnown, costKnown) {
      query.bookings++;
      query.tokensKnown &&= tokensKnown;
      query.costKnown &&= costKnown;
    },
    missing() { query.tokensKnown = query.costKnown = false; },
    finish() { query.closed = true; },
  };
}

export function replayUsage(runId: number): ReplayUsage {
  const observed: ObservedQuery[] = [];
  return {
    scope: (fn) => queries.run(observed, fn),
    receipt(orderId) {
      const tokenGaps = new Set<string>();
      const costGaps = new Set<string>();
      const gap = (reason: string): void => { tokenGaps.add(reason); costGaps.add(reason); };
      let bookings = 0;
      if (observed.length === 0) gap("no provider usage receipt");
      for (const q of observed) {
        const labelled = q.labels.replayRunId === runId || (orderId !== undefined && q.labels.orderId === orderId);
        const crossed = (q.labels.replayRunId !== undefined && q.labels.replayRunId !== runId) ||
          (q.labels.orderId !== undefined && orderId !== undefined && q.labels.orderId !== orderId);
        if (!labelled || crossed) { gap("provider span without matching replay or order label"); continue; }
        bookings += q.bookings;
        const source = q.labels.source;
        if (!q.closed) gap(`${source} did not finish observation`);
        if (!q.bookings) gap(`${source} missing journal booking`);
        if (!q.tokensKnown) tokenGaps.add(`${source} usage incomplete`);
        if (!q.costKnown) costGaps.add(`${source} USD proxy missing or incomplete`);
      }
      return { bookings, tokenGaps: [...tokenGaps].sort(), costGaps: [...costGaps].sort() };
    },
  };
}
