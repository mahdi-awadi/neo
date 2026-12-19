/**
 * The newest list of repository targets that `/memory`, `/correct` and the memory health read (they are sync). It is
 * filled at boot and refreshed on the engine tick, whether or not the task history runs; the history repo pass also
 * shares the in-flight discovery when it lists the targets. A failed load keeps the last list (W7 review #13).
 */
export interface TargetList<T> {
  get(): T[];
  set(next: T[]): void;
  /** A repo walk needs a current result or an error. Never present stale targets as a successful walk. */
  discover(): Promise<T[]>;
  /** Load again unless one load is running or the last one is younger than `everyMs`. Never throws. */
  refresh(): Promise<void>;
}

export function createTargetList<T>(d: { load: () => Promise<T[]>; everyMs: number; now: () => number }): TargetList<T> {
  let list: T[] = [];
  let running: Promise<T[]> | undefined;
  let last: number | undefined;
  function discover(): Promise<T[]> {
    if (!running) {
      last = d.now();
      running = Promise.resolve().then(d.load).then(next => {
        list = next;
        return next;
      }).finally(() => { running = undefined; });
    }
    return running;
  }
  return {
    discover,
    get: () => list,
    set: (next) => { list = next; },
    async refresh() {
      if (!running && last !== undefined && d.now() - last < d.everyMs) return;
      try { await discover(); } catch { /* The synchronous views keep their last good list. */ }
    },
  };
}
