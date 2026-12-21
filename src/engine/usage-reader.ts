import { createBackgroundReader } from "./background-reader";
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
  const io = createBackgroundReader<number, UsageSnapshot>(new URL("./usage-scan-worker.ts", import.meta.url), opts);
  return { ...meter, reader: createUsageReader(io.read, meter.rateLimits, io.close) };
}
