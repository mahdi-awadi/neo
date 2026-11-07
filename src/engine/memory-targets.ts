/**
 * The newest list of repository targets that `/memory`, `/correct` and the memory health read (they are sync). It is
 * filled at boot and refreshed on the engine tick, whether or not the task history runs; the history repo pass also
 * `set`s it when it lists the targets. A failed load keeps the last list (W7 review #13).
 */
export interface TargetList<T> {
  get(): T[];
  set(next: T[]): void;
  /** Load again unless one load is running or the last one is younger than `everyMs`. Never throws. */
  refresh(): Promise<void>;
}

export function createTargetList<T>(d: { load: () => Promise<T[]>; everyMs: number; now: () => number }): TargetList<T> {
  let list: T[] = [];
  let running: Promise<void> | undefined;
  let last: number | undefined;
  return {
    get: () => list,
    set: (next) => { list = next; },
    refresh() {
      if (running) return running;
      if (last !== undefined && d.now() - last < d.everyMs) return Promise.resolve();
      last = d.now();
      running = d.load().then((next) => { list = next; }, () => {}).finally(() => { running = undefined; });
      return running;
    },
  };
}
