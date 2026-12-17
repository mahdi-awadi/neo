import type { Ledger } from "./ledger";

/** The retry ladder is on the todo itself. A helper's streak follows the same todo across
 * automatic attempts. Store a single digest and a saturating count, never tool payloads. */
interface HelperProgress { fingerprint: string; count: number; stopped: boolean }
const key = (id: number) => `todo-helper:v1:${id}`;
export const helperProgress = (ledger: Ledger, id: number) => ledger.getMeta(key(id))?.value as HelperProgress | undefined;
export const clearHelperProgress = (ledger: Ledger, id: number) => ledger.deleteMeta(key(id));
export const HELPER_STOP = "The same helper call keeps returning the same result with no progress.";

/** Only a still-owned attempt may extend or reset the streak. Calls made inside a helper
 * do not count as intervening work by its caller. */
export function helperWatch(ledger: Ledger, todoId: number, orderId: string, limit: number, now: () => number) {
  let loaded = false;
  let previous: HelperProgress | undefined;
  return (fingerprint?: string): boolean => {
    if (!loaded) {
      previous = helperProgress(ledger, todoId);
      loaded = true;
    }
    if (!fingerprint && !previous) return false;
    const t = ledger.todoById(todoId);
    if (t?.status !== "running" || t.orderId !== orderId) return false;
    if (previous?.stopped) return true;
    if (!fingerprint) {
      clearHelperProgress(ledger, todoId);
      previous = undefined;
      return false;
    }
    const count = previous?.fingerprint === fingerprint ? Math.min(limit, previous.count + 1) : 1;
    previous = { fingerprint, count, stopped: count >= limit };
    ledger.setMeta(key(todoId), previous, now());
    return previous.stopped;
  };
}
