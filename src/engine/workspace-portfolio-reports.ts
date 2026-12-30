/** Durable cuts of the same scoped task facts shown in Workspace. Uses the existing digest schedule. */
import type { Ledger } from "./ledger";
import type { PortfolioReport } from "./workspace-portfolio-types";
import { PORTFOLIO_DAY } from "./workspace-portfolio";
import { portfolioReport, type portfolioFacts } from "./workspace-portfolio-view";

type Facts = ReturnType<typeof portfolioFacts>;
type Period = "daily" | "weekly";
type Delivery = "local" | "attempted" | "delivered" | "no_sink" | "failed";
export interface ScheduledPortfolioReport {
  period: Period;
  report: PortfolioReport;
  partial: boolean;
  delivery: Delivery;
  lines: string[];
}
const key = (period: Period) => "workspace:portfolio:report:" + period;
const lineLimit = 3;

export function latestPortfolioReport(ledger: Ledger, period: Period): ScheduledPortfolioReport | undefined {
  return ledger.getMeta(key(period))?.value as ScheduledPortfolioReport | undefined;
}

function reportLines(period: Period, report: PortfolioReport, snapshot: Facts): string[] {
  const overview = report.rows.reduce((sum, p) => ({
    verified: sum.verified + p.verified, failed: sum.failed + p.failed,
    unverified: sum.unverified + p.unverified, blocked: sum.blocked + p.blocked, atRisk: sum.atRisk + p.atRisk,
  }), { verified: 0, failed: 0, unverified: 0, blocked: 0, atRisk: 0 });
  const active = snapshot.facts.filter(p => p.row.roadmap.tasks.length > 0);
  const title = period === "daily" ? "Daily engineering" : "Weekly portfolio";
  const progress = (p: typeof active[number]) => {
    const row = report.rows.find(r => r.project === p.row.project)!;
    const next = p.row.next;
    const ref = next.taskId ? `#${next.taskId} ` : "";
    const action = next.action === "none" ? "" :
      ` · ${ref}${next.action} (${next.owner})${next.due ? " by " + next.due : ""}`;
    const status = `${row.verified} verified, ${row.failed} failed, ${row.unverified} unverified`;
    if (period === "daily") return `${p.row.project}: ${status}${action}`;
    const milestones = new Map(p.row.roadmap.epics.map(e => [e.id, e.milestoneId]));
    const atRisk = new Set(p.row.items.filter(i => i.risk !== "none").map(i => i.taskId));
    const releases = new Set(p.row.roadmap.tasks.filter(t => atRisk.has(t.id)).map(t => milestones.get(t.epicId)));
    const verified = p.row.items.filter(i => i.state === "verified").length;
    const dated = p.row.roadmap.milestones.filter(m => m.release && releases.has(m.id)).length;
    return `${p.row.project}: ${status} · roadmap ${verified}/${p.row.items.length} verified · ${dated} releases at risk${action}`;
  };
  return [
    `${title} · ${overview.verified} verified, ${overview.failed} failed, ${overview.unverified} unverified · ${overview.blocked} blocked, ${overview.atRisk} due or overdue · ${active.length} tracked projects${snapshot.partial ? " (partial coverage)" : ""}`,
    ...active.slice(0, lineLimit).map(progress),
    ...(active.length > lineLimit ? [`See Workspace for ${active.length - lineLimit} more tracked projects.`] : []),
  ];
}

export function preparePortfolioReports(ledger: Ledger, snapshot: Facts, now: number, weeklyDay: number) {
  const periods: Period[] = new Date(now).getDay() === weeklyDay ? ["daily", "weekly"] : ["daily"];
  const prepared: ScheduledPortfolioReport[] = [];
  for (const period of periods) {
    const previous = latestPortfolioReport(ledger, period);
    // Compare the server-local calendar day, which also handles a repeated DST hour.
    if (previous && (previous.report.at >= now || new Date(previous.report.at).toDateString() === new Date(now).toDateString())) continue;
    const window = (period === "daily" ? 1 : 7) * PORTFOLIO_DAY;
    const report = portfolioReport(snapshot.facts, previous?.report.at ?? now - window, now);
    const draft: ScheduledPortfolioReport = { period, report, partial: snapshot.partial, delivery: "local", lines: reportLines(period, report, snapshot) };
    ledger.setMeta(key(period), draft, now);
    prepared.push(draft);
  }
  return prepared;
}

export function recordPortfolioDelivery(ledger: Ledger, reports: ScheduledPortfolioReport[], delivery: Delivery, now: number) {
  ledger.transaction(() => {
    for (const report of reports) {
      const current = latestPortfolioReport(ledger, report.period);
      if (current?.report.at === report.report.at) ledger.setMeta(key(report.period), { ...current, delivery }, now);
    }
  });
}
