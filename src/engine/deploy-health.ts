// The two-window health judge (spec §3.8, §8.5; ADR-0096). Pure: no clock, no I/O.
// Fail closed: a missing or unreadable reading is never "healthy".
import type { DeployManifest, HealthSample, ServiceHealth, WindowVerdict } from "./deploy-types";

/** The `deploy.verify` knobs the judge reads (spec §13). */
export interface HealthJudgeCfg {
  severeConsecutive: number; restartDelta: number; errorRateFactor: number; minRequests: number; absErrorRate: number;
}
export interface Baseline { requests?: number; errors?: number; spanMs?: number } // counter deltas
export type AfterWindows = "continue" | "live" | "live_warn" | "breach";

export const NO_SAMPLES_REASON = "no samples";
const RUNNING_STATE = "running";
const HTTP_FAIL_STATUS = 400;
const HOST_SUBJECT = "host";
const PUBLIC_SUBJECT = "public health URL";

/** Counter deltas between two samples; empty when either lacks counters or the counters went backwards. */
export function baselineOf(first: HealthSample | undefined, last: HealthSample | undefined): Baseline {
  const a = first?.counters, b = last?.counters;
  if (!first || !last || !a || !b) return {};
  const requests = b.requests - a.requests, errors = b.errors - a.errors, spanMs = last.at - first.at;
  if (![requests, errors, spanMs].every(Number.isFinite) || requests < 0 || errors < 0 || spanMs < 0) return {};
  return { requests, errors, spanMs };
}

/** Subjects failing the health check in one sample; a sample the host did not answer fails as "host". */
function failingSubjects(s: HealthSample, services: string[]): string[] {
  if (!s.reached) return [HOST_SUBJECT];
  const out: string[] = [];
  for (const name of services) {
    const svc = s.services.find((x) => x.service === name);
    if (!svc) continue; // a missing service is a severe "not running" reason, found separately
    const bad = svc.health === "unhealthy" || (svc.http ?? []).some((h) => !h.ok || h.status === undefined || h.status >= HTTP_FAIL_STATUS);
    if (bad) out.push(name);
  }
  if (s.publicHealth && !s.publicHealth.ok) out.push(PUBLIC_SUBJECT);
  return out;
}

function severeReasons(samples: HealthSample[], m: DeployManifest, cfg: HealthJudgeCfg): string[] {
  const reasons: string[] = [];
  const add = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
  const reached = samples.filter((s) => s.reached);
  for (const name of m.services) {
    for (const s of reached) {
      const svc: ServiceHealth | undefined = s.services.find((x) => x.service === name);
      if (!svc || svc.state !== RUNNING_STATE) { add(`${name}: not running`); break; }
    }
    for (const s of reached) {
      const svc = s.services.find((x) => x.service === name);
      if (!svc) continue;
      const want = m.images[name];
      if (svc.image === undefined || want === undefined || svc.image !== want) { add(`${name}: running image is not the manifest image`); break; }
    }
    const firstSvc = reached[0]?.services.find((x) => x.service === name);
    if (firstSvc) {
      for (const s of reached) {
        const svc = s.services.find((x) => x.service === name);
        if (svc && svc.restarts - firstSvc.restarts >= cfg.restartDelta) { add(`${name}: restarted ${svc.restarts - firstSvc.restarts} time(s)`); break; }
      }
    }
  }
  // Consecutive failing samples, per subject.
  const streak = new Map<string, number>();
  const need = Math.max(1, cfg.severeConsecutive);
  for (const s of samples) {
    const failing = new Set(failingSubjects(s, m.services));
    for (const k of [...streak.keys()]) if (!failing.has(k)) streak.set(k, 0);
    for (const k of failing) {
      const n = (streak.get(k) ?? 0) + 1;
      streak.set(k, n);
      if (n >= need) add(k === HOST_SUBJECT ? `${HOST_SUBJECT}: unreachable in ${n} samples in a row` : `${k}: health check failing in ${n} samples in a row`);
    }
  }
  return reasons;
}

function softReasons(samples: HealthSample[], baseline: Baseline, cfg: HealthJudgeCfg): string[] {
  const withCounters = samples.filter((s) => s.counters);
  if (withCounters.length < 2) return [];
  const w = baselineOf(withCounters[0], withCounters[withCounters.length - 1]);
  if (w.requests === undefined || w.errors === undefined || w.requests < cfg.minRequests || w.requests <= 0) return [];
  const rate = w.errors / w.requests;
  const baseRate = baseline.requests && baseline.requests > 0 && baseline.errors !== undefined ? baseline.errors / baseline.requests : 0;
  if (baseRate > 0) {
    return rate > cfg.errorRateFactor * baseRate ? [`error rate ${rate.toFixed(4)} is over ${cfg.errorRateFactor} x the baseline ${baseRate.toFixed(4)}`] : [];
  }
  return rate > cfg.absErrorRate ? [`error rate ${rate.toFixed(4)} is over ${cfg.absErrorRate}`] : [];
}

export function judgeWindow(samples: HealthSample[], baseline: Baseline, m: DeployManifest, cfg: HealthJudgeCfg): WindowVerdict {
  if (!Array.isArray(samples) || samples.length === 0) return { kind: "severe", reasons: [NO_SAMPLES_REASON] };
  const ordered = [...samples].sort((a, b) => a.at - b.at);
  const severe = severeReasons(ordered, m, cfg);
  if (severe.length) return { kind: "severe", reasons: severe };
  const soft = softReasons(ordered, baseline, cfg);
  return soft.length ? { kind: "soft", reasons: soft } : { kind: "ok" };
}

/** What to do after window `index` (0-based) was judged. A missing verdict is a breach. */
export function afterWindow(index: number, verdicts: WindowVerdict[], windows: number): AfterWindows {
  const v = verdicts[index];
  if (!v || v.kind === "severe") return "breach";
  if (index + 1 < windows) return "continue";
  const prevSoft = verdicts.slice(0, index).some((x) => x.kind === "soft");
  if (v.kind === "soft") return prevSoft ? "breach" : "live_warn";
  return prevSoft ? "live_warn" : "live";
}

/** Recent pinned container health for a recorded deploy. Generic health does not prove a task's behavior. */
export function observedPinnedHealth(samples: HealthSample[] | undefined, manifest: DeployManifest,
  startedAt: number, now: number): "unknown" | "observed" | "failed" {
  if (!samples?.length || !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(now)) return "unknown";
  const window = manifest.verify.windowMs;
  if (!Number.isSafeInteger(window) || window <= 0) return "unknown";
  const latest = samples.reduce((a, b) => b.at >= a.at ? b : a);
  if (!Number.isSafeInteger(latest.at) || latest.at < startedAt || latest.at > now || now - latest.at >= window ||
      samples.filter(sample => sample.at === latest.at).length !== 1) return "unknown";
  if (!latest.reached || failingSubjects(latest, manifest.services).length) return "failed";
  return manifest.services.every(name => {
    const matches = latest.services.filter(s => s.service === name);
    return matches.length === 1 && matches[0]?.state === RUNNING_STATE && matches[0].image === manifest.images[name];
  }) ? "observed" : "unknown";
}
