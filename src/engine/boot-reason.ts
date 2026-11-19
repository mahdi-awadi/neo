// Why the daemon last stopped (plan v2 R.5, 2026-11-19): the ledger could not say why 4 boots happened in a week.
// A graceful stop writes its cause; the next boot reads it once. No cause = the process died without draining
// (crash, kill -9, power loss or OOM), which is itself the answer.
import type { Ledger } from "./ledger";

export const SHUTDOWN_KEY = "shutdown:last";
export const UNCLEAN = "unclean stop (crash, kill, OOM or power loss: no drain was recorded)";

/** Record the cause of a graceful stop ("/reload", "SIGTERM", "SIGINT"). Never throws. */
export function noteShutdown(ledger: Pick<Ledger, "setMeta">, why: string, at: number): void {
  try { ledger.setMeta(SHUTDOWN_KEY, { why, at }, at); } catch {}
}

/** Read and clear the last stop's cause; record one `boot_reason` event. Never throws. */
export function bootReason(ledger: Pick<Ledger, "getMeta" | "deleteMeta" | "recordEvent">, firstBoot: boolean): { previous: string; stoppedAt?: number } {
  let out: { previous: string; stoppedAt?: number } = { previous: firstBoot ? "first boot" : UNCLEAN };
  try {
    const v = ledger.getMeta(SHUTDOWN_KEY)?.value as { why?: unknown; at?: unknown } | undefined;
    if (v && typeof v.why === "string") out = { previous: v.why, ...(typeof v.at === "number" ? { stoppedAt: v.at } : {}) };
    ledger.deleteMeta(SHUTDOWN_KEY);
    ledger.recordEvent("boot_reason", { data: out });
  } catch {}
  return out;
}
