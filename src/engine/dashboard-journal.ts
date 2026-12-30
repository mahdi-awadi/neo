import { createBackgroundReader } from "./background-reader";
import type { DashboardSpendOptions, SpendView } from "./dashboard";
import type { RateLimitInfo } from "./usage";

export type JournalOptions = DashboardSpendOptions & { path: string; busyTimeoutMs?: number };
export interface JournalQuery { now: number; limits: readonly RateLimitInfo[] }

/** Leave the command path free while the read-only dashboard queries run.
 * A refresh after a journal write must see the write, even in the same ms.
 * Serialize concurrent polls without keeping a cached balance. */
export function createDashboardJournal(options: JournalOptions) {
  const reader = createBackgroundReader<JournalQuery | null, { spend?: SpendView }>(
    new URL("./dashboard-journal-worker.ts", import.meta.url), options,
  );
  let tail = Promise.resolve();
  function enqueue(query: JournalQuery | null) {
    const result = tail.then(() => reader.read(query));
    tail = result.then(() => {}, () => {});
    return result;
  }
  return {
    // Load the reader and validate the connection after binding the web server.
    // Only an authenticated request needs a report.
    warm: () => enqueue(null).then(() => {}),
    read: (now: number, limits: readonly RateLimitInfo[]) => enqueue({ now, limits }).then(r => r.spend),
    close: reader.close,
  };
}
