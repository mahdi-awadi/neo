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

function recordedCosts(money: PlannerConfirmedFact[], resource: string) {
  return money.filter(fact => fact.resource === resource && fact.kind === "infrastructure-cost");
}

function comparison(costs: PlannerConfirmedFact[], money: PlannerConfirmedFact[], now: number, policy: FinopsMonitorPolicy): QuoteBasis | null {
  const quotes = money.filter(row => row.kind === "alternative-quote");
  const matches = costs.flatMap(cost => quotes.flatMap(quote => {
    const { fees, period } = quote;
    if (!fees || !period || !cost.period || quote.resource !== cost.resource ||
        Date.parse(quote.observed) < Math.floor((now - policy.windowMs) / 86_400_000) * 86_400_000 ||
        Date.parse(period.end) <= now || quote.money.currency !== cost.money.currency || quote.money.exponent !== cost.money.exponent ||
        fees.currency !== cost.money.currency || fees.exponent !== cost.money.exponent ||
        period.start !== cost.period.start || period.end !== cost.period.end) return [];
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
  const eligible: { row: Series; health: Series; peak: number; costs: PlannerConfirmedFact[] }[] = [];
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
    const start = Math.max(cpu.samples[0]!.at, health.samples[0]!.at);
    const end = Math.min(cpu.samples.at(-1)!.at, health.samples.at(-1)!.at);
    const inCommon = (row: Series) => row.samples.filter(sample => sample.at >= start && sample.at <= end);
    if (!sufficient(coverage(inCommon(cpu), start), end, policy) || !sufficient(coverage(inCommon(health), start), end, policy) ||
        unique.some(row => row.signal !== "cpuPercent" && (!sufficient(coverage(inCommon(row), start), end, policy) ||
          row.samples.some(sample => sample.value !== 1)))) continue;
    const costs = recordedCosts(money, key);
    const limit = 100 - policy.headroomPercent;
    const low = usage.peak <= Math.min(policy.lowPeakPercent, limit);
    const high = cpu.samples.filter(sample => sample.value > limit).length >= 2;
    const expiresAt = Math.min(...unique.map(row => Math.min(row.expiresAt,
      row.samples.at(-1)!.at + policy.maximumGapMs + 1, row.samples[0]!.at + policy.windowMs + 1)));
    if (low || high) {
      proposals.push({ kind: low ? "resize-down" : "resize-up", resources: [{ key, resource }],
        window: { start, end }, peaks: [usage.peak], threshold: low ? Math.min(policy.lowPeakPercent, limit) : limit,
        expiresAt, costIds: costs.map(item => item.id), comparison: comparison(costs, money, at, policy) });
    }
    if (low && cpu.compatible) eligible.push({ row: { ...cpu, expiresAt }, health, peak: usage.peak, costs });
  }
  for (const [index, a] of eligible.entries()) {
    for (const b of eligible.slice(index + 1)) {
      if (a.row.account !== b.row.account || a.row.compatible !== b.row.compatible || a.health.signal !== b.health.signal ||
          a.peak + b.peak > 100 - policy.headroomPercent) continue;
      const comparisonRows = [a.row, a.health, b.row, b.health];
      const start = Math.max(...comparisonRows.map(row => row.samples[0]!.at));
      const end = Math.min(...comparisonRows.map(row => row.samples.at(-1)!.at));
      if (!comparisonRows.every(row => sufficient(coverage(row.samples.filter(sample => sample.at >= start && sample.at <= end), start), end, policy))) continue;
      proposals.push({ kind: "consolidate", resources: [a.row, b.row].map(({ resourceKey, resource }) => ({ key: resourceKey, resource })),
        window: { start, end }, peaks: [a.peak, b.peak], threshold: 100 - policy.headroomPercent,
        expiresAt: Math.min(a.row.expiresAt, b.row.expiresAt), costIds: [...a.costs, ...b.costs].map(item => item.id), comparison: null });
    }
  }
  return { resources, proposals };
}
