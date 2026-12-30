// The private Planner is the only consumer of this read-only projection.
import { finopsOpportunities, type FinopsMonitor, type FinopsProposal, type FinopsResource } from "./finops-opportunities";
import type { Ledger } from "./ledger";
import { plannerContext } from "./planner-scope";
import type { PlannerConfirmedFact, PlannerFactKind, PlannerFacts, PlannerMoney, PlannerPeriod, PlannerScope } from "./planner-types";
import { openServiceMonitor } from "./service-monitor";
import type { workspaceSources } from "./workspace";
import { portfolioFacts } from "./workspace-portfolio-view";

export type FinopsMoney = {
  kind: Exclude<PlannerFactKind, "alternative-quote">;
  money: PlannerMoney;
  effective?: string;
  period?: PlannerPeriod;
  facts: string[];
};

export type FinopsRow = {
  project: string;
  stamp: string;
  money: FinopsMoney[];
  delivery: { verified: number; total: number } | null;
  backlog: { count: number; oldestMs: number | null };
  activeMs: number | null;
  intervalCount: number;
  incidents: { count: number; refs: number[] } | null;
  resources: FinopsResource[];
  proposals: FinopsProposal[];
  unavailable: {
    delivery?: "delivery-unavailable";
    activeTime?: "no-recorded-intervals";
    incidents?: "incident-coverage-unavailable";
    resources?: "monitoring-unavailable";
  };
};

export type FinopsDashboard = {
  asOf: number;
  since: number;
  partial: boolean;
  company: { money: FinopsMoney[] };
  rows: FinopsRow[];
};

type Input = {
  ledger: Ledger;
  sources: ReturnType<typeof workspaceSources>;
  workRoot: string | undefined;
  now: number;
  facts: PlannerFacts;
};

function moneyByPeriod(rows: PlannerConfirmedFact[], since: number, now: number) {
  const result = new Map<string, FinopsMoney>();
  for (const { id, kind, money, effective, period } of rows) {
    if (kind === "alternative-quote" || (period
      ? Date.parse(period.end) <= since || Date.parse(period.start) > now
      : Date.parse(effective) < since || Date.parse(effective) > now)) continue;
    const key = JSON.stringify([kind, money.currency, money.exponent, period?.start, period?.end ?? effective]);
    const entry = result.get(key);
    if (entry) {
      entry.money.minor += money.minor;
      entry.facts.push(id);
    } else result.set(key, { kind, money: { ...money }, ...(period ? { period } : { effective }), facts: [id] });
  }
  return [...result.values()];
}

const scopeKey = (scope: PlannerScope) => scope.kind === "company" ? "" : JSON.stringify([scope.project, scope.stamp]);

export function finopsDashboard({ ledger, sources, workRoot, now, facts }: Input,
  monitor?: { manifest: string; ledgerPath: string }): FinopsDashboard {
  const context = plannerContext(sources, workRoot, now);
  const projects = new Map(context.scopes.map(scope => [scope.project, { folder: sources.byName.get(scope.project)!, stamp: scope.stamp }]));
  const selected = new Map(sources.selected.map(row => [row.p.name, row.p]));
  const tasks = sources.work;
  const delivery = portfolioFacts(ledger, [...projects].map(([name, { folder }]) =>
    selected.get(name) ?? { name, folder, health: "unknown", needs: 0 }), tasks, now, {});
  const byStamp = new Map(delivery.facts.map(({ row }) => [row.stamp, row.items]));
  let observed: FinopsMonitor | undefined;
  if (monitor) {
    try {
      const reader = openServiceMonitor(monitor.manifest, { readOnly: true, ledgerPath: monitor.ledgerPath });
      try { observed = reader.finops(now, projects); }
      finally { reader.close(); }
    } catch { /* Missing or revoked evidence is unavailable. */ }
  }
  const money = Map.groupBy(facts.money, item => scopeKey(item.scope));
  const intervals = Map.groupBy(facts.intervals.filter(row => row.start >= facts.since && row.end <= now && row.end > row.start),
    row => scopeKey(row.scope));
  const open = Map.groupBy(tasks.filter(row => row.status === "queued" || row.status === "waiting" || row.status === "retry"),
    row => row.project);
  const rows = context.scopes.map(scope => {
    const { project, stamp } = scope;
    const key = scopeKey(scope);
    const savedMoney = money.get(key) ?? [];
    const savedIntervals = intervals.get(key) ?? [];
    const items = byStamp.get(stamp);
    const backlog = (open.get(project) ?? []).filter(task => task.folder === projects.get(project)!.folder);
    const oldest = backlog.reduce((old, task) => Math.min(old, task.createdAt), Infinity);
    const incidents = observed?.eligible.has(stamp) ? observed.incidents.filter(row => row.checkout === stamp) : undefined;
    const usage = finopsOpportunities(observed?.series.filter(row => row.project === project && row.stamp === stamp) ?? [],
      facts.partial ? [] : savedMoney, now, observed?.policy);
    return {
      project, stamp, money: moneyByPeriod(savedMoney, facts.since, now),
      delivery: items ? { verified: items.filter(item => item.state === "verified").length, total: items.length } : null,
      backlog: { count: backlog.length, oldestMs: Number.isFinite(oldest) && oldest <= now ? now - oldest : null },
      activeMs: savedIntervals.length ? savedIntervals.reduce((sum, item) => sum + item.end - item.start, 0) : null,
      intervalCount: savedIntervals.length,
      incidents: incidents ? { count: incidents.length, refs: incidents.map(row => row.id) } : null,
      ...usage,
      unavailable: {
        ...(!items && { delivery: "delivery-unavailable" as const }),
        ...(!savedIntervals.length && { activeTime: "no-recorded-intervals" as const }),
        ...(!incidents && { incidents: "incident-coverage-unavailable" as const }),
        ...(!usage.resources.length && { resources: "monitoring-unavailable" as const }),
      },
    };
  });
  return { asOf: now, since: facts.since, partial: facts.partial || delivery.partial || !!context.partial ||
    rows.some(row => row.money.length === 0 || row.activeMs === null || row.incidents === null ||
      !row.resources.length || row.resources.some(resource => resource.reasons.length > 0)),
    company: { money: moneyByPeriod(money.get("") ?? [], facts.since, now) }, rows };
}
