import type { openServiceMonitor } from "./service-monitor";
import type { FinopsMonitorPolicy, MonitorSample } from "./service-monitor-samples";
import type { PlannerConfirmedFact, PlannerMoney, PlannerPeriod } from "./planner-types";

export type FinopsMonitor = ReturnType<ReturnType<typeof openServiceMonitor>["finops"]>;
type Series = FinopsMonitor["series"][number];
export type FinopsCoverage = {
  windowStart: number;
  first: number;
  last: number;
  count: number;
  maxGapMs: number;
  proofs: string[];
};
export type FinopsMetric = { signal: Series["signal"]; coverage: FinopsCoverage } &
  ({ unit: "percent"; average: number; peak: number } | { unit: "binary"; healthy: number });
export type FinopsResource = {
  key: string;
  resource: string;
  metrics: FinopsMetric[];
  reasons: ("duplicate-signal" | "no-current-sample" | "insufficient-coverage")[];
};
type QuoteBasis = {
  period: PlannerPeriod;
  cost: PlannerMoney;
  quote: PlannerMoney;
  fees: PlannerMoney;
  netDifference: PlannerMoney;
  costId: string;
  quoteId: string;
};
export type FinopsProposal = {
  kind: "resize-down" | "resize-up" | "consolidate";
  resources: { key: string; resource: string }[];
  window: { start: number; end: number };
  peaks: number[];
  threshold: number;
  expiresAt: number;
  costIds: string[];
  comparison: QuoteBasis | null;
};

function coverage(samples: MonitorSample[], windowStart: number): FinopsCoverage | undefined {
  const first = samples[0], last = samples.at(-1);
  if (!first || !last) return;
  const maxGapMs = samples.reduce((max, point, index) => index ? Math.max(max, point.at - samples[index - 1]!.at) : max, 0);
  const peak = samples.reduce((best, sample) => sample.value > best.value ? sample : best);
  return { windowStart, first: first.at, last: last.at, count: samples.length, maxGapMs,
    proofs: [...new Set([first.digest, last.digest, peak.digest])] };
}

function sufficient(value: FinopsCoverage | undefined, at: number, policy: FinopsMonitorPolicy) {
  return !!value && value.count >= policy.minimumSamples && value.last - value.first >= policy.minimumSpanMs &&
    value.maxGapMs <= policy.maximumGapMs && at - value.last <= policy.maximumGapMs;
}

function sharedWindow(rows: Series[], policy: FinopsMonitorPolicy) {
  const start = Math.max(...rows.map(row => row.samples[0]!.at));
  const end = Math.min(...rows.map(row => row.samples.at(-1)!.at));
  const samples = new Map(rows.map(row => [row, row.samples.filter(sample => sample.at >= start && sample.at <= end)]));
  if (![...samples.values()].every(points => {
    const evidence = coverage(points, start);
    return sufficient(evidence, end, policy) && evidence!.first - start <= policy.maximumGapMs;
  })) return;
  return { window: { start, end }, samples };
}

function comparison(costs: PlannerConfirmedFact[], quotes: PlannerConfirmedFact[], now: number, policy: FinopsMonitorPolicy): QuoteBasis | null {
  const dayMs = 86_400_000;
  const quoteCutoff = Math.floor((now - policy.windowMs) / dayMs) * dayMs;
  const matches = costs.flatMap(cost => quotes.flatMap(quote => {
    const { fees, period } = quote;
    if (!fees || !period || !cost.period || quote.resource !== cost.resource ||
        Date.parse(quote.observed) < quoteCutoff ||
        period.start !== cost.period.start || period.end !== cost.period.end ||
        quote.money.currency !== cost.money.currency || quote.money.exponent !== cost.money.exponent ||
        fees.currency !== cost.money.currency || fees.exponent !== cost.money.exponent) return [];
    // Planner validates the exact UTC dates. Both rates must apply to the entire current period.
    const start = Date.parse(period.start), end = Date.parse(period.end);
    if (!(start <= now && now < end && Date.parse(cost.effective) <= start && Date.parse(quote.effective) <= start)) return [];
    const netDifference = cost.money.minor - quote.money.minor - fees.minor;
    if (!Number.isSafeInteger(netDifference)) return [];
    return [{ period, cost: cost.money, quote: quote.money, fees, netDifference: { ...cost.money, minor: netDifference },
      costId: cost.id, quoteId: quote.id }];
  }));
  return matches.length === 1 ? matches[0]! : null;
}

export function finopsOpportunities(series: Series[], money: PlannerConfirmedFact[], at: number, policy?: FinopsMonitorPolicy) {
  const resources: FinopsResource[] = [];
  const proposals: FinopsProposal[] = [];
  if (!policy) return { resources, proposals };
  const perResource = new Map<string, Series[]>();
  for (const row of series) {
    const key = row.resourceKey;
    const siblings = perResource.get(key) ?? [];
    siblings.push(row);
    perResource.set(key, siblings);
  }
  const eligible: { row: Series; signals: Series[]; fullPeak: number; expiresAt: number; costs: PlannerConfirmedFact[] }[] = [];
  const windowStart = at - policy.windowMs;
  for (const [key, rows] of perResource) {
    const { resource } = rows[0]!;
    const unique = rows.filter(row => rows.filter(other => other.signal === row.signal).length === 1);
    const metrics = unique.flatMap((row): FinopsMetric[] => {
      const covered = coverage(row.samples, windowStart);
      if (!covered) return [];
      const sum = row.samples.reduce((total, sample) => total + sample.value, 0);
      return row.signal === "cpuPercent"
        ? [{ signal: row.signal, unit: "percent", coverage: covered, average: sum / covered.count,
            peak: Math.max(...row.samples.map(sample => sample.value)) }]
        : [{ signal: row.signal, unit: "binary", coverage: covered, healthy: sum }];
    });
    const reasons: FinopsResource["reasons"] = [];
    if (rows.length !== unique.length) reasons.push("duplicate-signal");
    if (metrics.length !== unique.length) reasons.push("no-current-sample");
    if (metrics.some(metric => !sufficient(metric.coverage, at, policy))) reasons.push("insufficient-coverage");
    resources.push({ key, resource, metrics, reasons });
    const cpu = unique.find(row => row.signal === "cpuPercent");
    const health = unique.find(row => row.signal === "behavior") ?? unique.find(row => row.signal === "containerHealth");
    const usage = metrics.find(metric => metric.unit === "percent");
    if (rows.length !== unique.length || metrics.length !== rows.length || !cpu || !health || !usage ||
        !sufficient(usage.coverage, at, policy) ||
        !sufficient(coverage(health.samples, windowStart), at, policy)) continue;
    const shared = sharedWindow(unique, policy);
    if (!shared || unique.some(row => row.signal !== "cpuPercent" && row.samples.some(sample => sample.value !== 1))) continue;
    const scopedMoney = money.filter(fact => fact.scope.kind === "project" && fact.scope.environment === "dev" &&
      fact.scope.project === cpu.project && fact.scope.stamp === cpu.stamp && fact.resource === key &&
      fact.confirmedAt <= at && Date.parse(fact.observed) <= at);
    const costs = scopedMoney.filter(fact => fact.kind === "infrastructure-cost");
    const quotes = scopedMoney.filter(fact => fact.kind === "alternative-quote");
    const limit = 100 - policy.headroomPercent;
    const sharedCpu = shared.samples.get(cpu)!;
    const peak = Math.max(...sharedCpu.map(sample => sample.value));
    const low = usage.peak <= Math.min(policy.lowPeakPercent, limit);
    const high = sharedCpu.filter(sample => sample.value > limit).length >= 2;
    const expiresAt = Math.min(...unique.map(row => Math.min(row.expiresAt,
      row.samples.at(-1)!.at + policy.maximumGapMs + 1, row.samples[0]!.at + policy.windowMs + 1)));
    if (low || high) {
      proposals.push({ kind: low ? "resize-down" : "resize-up", resources: [{ key, resource }],
        window: shared.window, peaks: [peak], threshold: low ? Math.min(policy.lowPeakPercent, limit) : limit,
        expiresAt, costIds: costs.map(item => item.id), comparison: comparison(costs, quotes, at, policy) });
    }
    if (low && cpu.compatible) eligible.push({ row: cpu, signals: unique, expiresAt, fullPeak: usage.peak, costs });
  }
  for (const [index, a] of eligible.entries()) {
    for (const b of eligible.slice(index + 1)) {
      if (a.row.account !== b.row.account || a.row.compatible !== b.row.compatible ||
          a.signals.length !== b.signals.length || a.signals.some(row => !b.signals.some(other => other.signal === row.signal)) ||
          a.fullPeak + b.fullPeak > 100 - policy.headroomPercent) continue;
      const shared = sharedWindow([...a.signals, ...b.signals], policy);
      if (!shared) continue;
      const peaks = [a.row, b.row].map(row => Math.max(...shared.samples.get(row)!.map(sample => sample.value)));
      proposals.push({ kind: "consolidate", resources: [a.row, b.row].map(({ resourceKey, resource }) => ({ key: resourceKey, resource })),
        window: shared.window, peaks, threshold: 100 - policy.headroomPercent,
        expiresAt: Math.min(a.expiresAt, b.expiresAt), costIds: [...a.costs, ...b.costs].map(item => item.id), comparison: null });
    }
  }
  return { resources, proposals };
}
