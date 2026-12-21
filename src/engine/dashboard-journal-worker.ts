import { parentPort, workerData } from "node:worker_threads";
import { dashboardSpend } from "./dashboard";
import type { JournalOptions, JournalQuery } from "./dashboard-journal";
import { openLedger, type Ledger } from "./ledger";
import { createSpendBook } from "./spend-book";

const { path, busyTimeoutMs, ...options } = workerData as JournalOptions;
let db: Ledger | undefined;
parentPort!.on("message", (query: JournalQuery | null) => {
  try {
    const ledger = db ??= openLedger(path, { readonly: true, busyTimeoutMs });
    if (!query) { parentPort!.postMessage({}); return; }
    const { now, limits } = query;
    const book = createSpendBook({ ledger, now: () => now, limits: () => [...limits] });
    // One SQLite read snapshot for the windows, sources, carriers and pace.
    const spend = ledger.transaction(() => dashboardSpend(ledger, book, now, limits, options));
    parentPort!.postMessage({ spend });
  } catch { parentPort!.postMessage(null); }
});
