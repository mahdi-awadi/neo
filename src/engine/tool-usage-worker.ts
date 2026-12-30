import { parentPort, workerData } from "node:worker_threads";
import { openLedger } from "./ledger";
import { toolUsageTally } from "./tools-catalogue";
import type { ToolUsageOptions } from "./tool-usage-reader";

function open({ path, busyTimeoutMs, cards }: ToolUsageOptions) {
  const ledger = openLedger(path, { readonly: true, busyTimeoutMs });
  const tally = toolUsageTally(ledger, cards);
  return (at: number) => ledger.transaction(() => tally(at));
}
let read: ReturnType<typeof open> | undefined;
parentPort!.on("message", (at: number) => {
  try {
    read ??= open(workerData);
    parentPort!.postMessage(read(at));
  } catch { parentPort!.postMessage(null); }
});
