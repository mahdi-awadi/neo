import { Worker } from "node:worker_threads";
import { createUsageMeter, type UsageMeter, type UsageSnapshot } from "./usage";

type UsageOptions = Parameters<typeof createUsageMeter>[0];

/** Share one refresh across the web clients and /usage. A failed refresh never
 * replaces the last complete report. Live SDK samples always come from the daemon. */
export function createUsageReader(
  scan: (now: number) => Promise<UsageSnapshot>,
  limits: UsageMeter["rateLimits"],
  stop?: () => void,
): NonNullable<UsageMeter["reader"]> {
  let latest: UsageSnapshot | undefined;
  let flight: Promise<UsageSnapshot | undefined> | undefined;
  let closed = false;
  const live = (snapshot: UsageSnapshot) => ({ ...snapshot, rateLimits: limits().filter(l => !!l.rateLimitType) });
  const read = (now: number): Promise<UsageSnapshot | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (!flight) flight = (async () => {
      try {
        const report = await scan(now);
        if (closed) return undefined;
        latest = report;
        return live(report);
      } catch {
        return undefined;
      }
    })().finally(() => { flight = undefined; });
    return flight;
  };
  return {
    read,
    peek(now) {
      void read(now);
      return latest && live(latest);
    },
    close() {
      if (closed) return;
      closed = true;
      stop?.();
    },
  };
}

/** One lazy, read-only worker owns the incremental transcript cache. Only
 * aggregate counts and timestamps cross the boundary. No provider is started. */
export function createDaemonUsageMeter(opts: UsageOptions) {
  const meter = createUsageMeter(opts);
  let worker: Worker | undefined;
  let pending: { resolve: (value: UsageSnapshot) => void; reject: () => void } | undefined;
  const stop = () => {
    const old = worker;
    worker = undefined;
    pending?.reject();
    pending = undefined;
    if (old) void old.terminate().catch(() => {});
  };
  const start = () => {
    const w = new Worker(new URL("./usage-scan-worker.ts", import.meta.url), {
      workerData: opts, env: {}, execArgv: [],
    });
    w.on("message", (snapshot: UsageSnapshot | null) => {
      if (worker !== w) return;
      if (snapshot) pending?.resolve(snapshot);
      else pending?.reject();
      pending = undefined;
      w.unref();
    });
    w.on("error", () => { if (worker === w) stop(); });
    w.on("exit", () => { if (worker === w) stop(); });
    return w;
  };
  const scan = (now: number) => new Promise<UsageSnapshot>((resolve, reject) => {
    pending = { resolve, reject };
    try {
      worker ??= start();
      worker.ref();
      worker.postMessage(now);
    } catch { stop(); }
  });
  return { ...meter, reader: createUsageReader(scan, meter.rateLimits, stop) };
}
