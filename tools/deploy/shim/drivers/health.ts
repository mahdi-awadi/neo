/**
 * `health` (spec §5.7): per service the container facts plus each `healthUrls` GET from the host (status only,
 * 2 s timeout, no redirects) and the metrics counters. A reading that cannot be taken is left out, never faked.
 */
import type { HostProjectCfg } from "../host-config";
import type { ExecFn } from "../exec";
import { readContainers } from "./docker";
import { parsePromCounters } from "./metrics";

export const HEALTH_TIMEOUT_MS = 2000;
const MAX_METRICS_BYTES = 8_000_000;
const KNOWN = new Set(["healthy", "unhealthy", "starting"]);

export interface HttpReading { url: string; status?: number; ok: boolean; ms: number }
export interface ServiceHealthOut {
  service: string; state: string; health?: "healthy" | "unhealthy" | "starting" | "none"; restarts: number;
  image?: string; revision?: string; http?: HttpReading[];
}

async function probe(url: string): Promise<HttpReading> {
  const t0 = performance.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS), redirect: "manual" });
    void r.body?.cancel();
    return { url, status: r.status, ok: r.status >= 200 && r.status < 300, ms: Math.round(performance.now() - t0) };
  } catch {
    return { url, ok: false, ms: Math.round(performance.now() - t0) };
  }
}

async function readCounters(p: HostProjectCfg): Promise<{ requests: number; errors: number } | undefined> {
  const m = p.metrics;
  if (!m) return undefined;
  try {
    const r = await fetch(m.url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS), redirect: "manual" });
    if (!r.ok) return undefined;
    const text = await r.text();
    if (text.length > MAX_METRICS_BYTES) return undefined;
    const requests = parsePromCounters(text, m.requests);
    const errors = parsePromCounters(text, m.errors);
    return requests === undefined || errors === undefined ? undefined : { requests, errors };
  } catch {
    return undefined;
  }
}

export async function readHealth(
  req: { services?: string[] }, p: HostProjectCfg, c: { exec: ExecFn; now: () => number },
): Promise<{ at: number; services: ServiceHealthOut[]; counters?: { requests: number; errors: number } }> {
  const names = req.services?.length ? req.services : Object.keys(p.services);
  const running = await readContainers(c.exec, p).catch(() => undefined);
  const [services, counters] = await Promise.all([
    Promise.all(names.map(async (name): Promise<ServiceHealthOut> => {
      const r = running?.find((x) => x.name === name);
      const urls = p.services[name]?.healthUrls ?? [];
      const http = urls.length ? await Promise.all(urls.map(probe)) : undefined;
      return {
        service: name, state: r ? r.state : running ? "missing" : "unknown", restarts: r?.restarts ?? 0,
        ...(r?.health ? { health: KNOWN.has(r.health) ? (r.health as "healthy") : "none" } : r ? { health: "none" as const } : {}),
        ...(r?.image ? { image: r.image } : {}), ...(r?.revision ? { revision: r.revision } : {}),
        ...(http ? { http } : {}),
      };
    })),
    readCounters(p),
  ]);
  return { at: c.now(), services, ...(counters ? { counters } : {}) };
}
