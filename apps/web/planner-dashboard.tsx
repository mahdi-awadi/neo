import type { FinopsDashboard, FinopsMoney, FinopsRow } from "../../src/engine/finops-dashboard";
import type { FinopsProposal, FinopsResource } from "../../src/engine/finops-opportunities";
import type { PlannerFormats } from "./planner-format";
import type { PlannerLabels } from "./planner-records";

type Labels = { t: PlannerLabels; format: PlannerFormats };

function amounts(rows: FinopsMoney[], t: PlannerLabels, format: PlannerFormats) {
  if (!rows.length) return <p>{t.noFinancial}</p>;
  return <ul className="plannerMoney">
    {rows.map(row => <li key={row.facts[0]}>
      {t.financialKinds[row.kind]} <strong><bdi>{format.money(row.money)}</bdi></strong>
      <small>{row.period
        ? <><bdi>{format.day(row.period.start)}</bdi> – <bdi>{format.day(row.period.end)}</bdi> ({t.endExclusive})</>
        : <bdi>{format.day(row.effective!)}</bdi>}</small>
    </li>)}
  </ul>;
}

function Resource({ resource, t, format }: { resource: FinopsResource } & Labels) {
  return <section className="plannerResource">
    <h4><bdi>{resource.resource}</bdi></h4>
    <details>
      <summary>{t.resource}</summary>
      <div className="plannerRef"><bdi>{resource.key}</bdi></div>
    </details>
    {resource.reasons.map(reason => <p key={reason}>{t.evidenceReasons[reason]}</p>)}
    {resource.metrics.map(metric => <details key={metric.signal}>
      <summary>{t.signals[metric.signal]} · {metric.unit === "percent"
        ? <bdi>{format.percent(metric.average)} · {t.peak} {format.percent(metric.peak)}</bdi>
        : <bdi>{format.number(metric.healthy)} / {format.number(metric.coverage.count)}</bdi>}</summary>
      <dl className="plannerFacts">
        <dt>{t.sampleWindow}</dt><dd><bdi>{format.at(metric.coverage.windowStart)}</bdi></dd>
        <dt>{t.firstSample}</dt><dd><bdi>{format.at(metric.coverage.first)}</bdi></dd>
        <dt>{t.latestSample}</dt><dd><bdi>{format.at(metric.coverage.last)}</bdi></dd>
        <dt>{t.sampleCount}</dt><dd><bdi>{format.number(metric.coverage.count)}</bdi></dd>
        <dt>{t.maxGap}</dt><dd><bdi>{format.decimal(metric.coverage.maxGapMs / 60000)}</bdi> {t.minutes}</dd>
        <dt>{t.proofs}</dt><dd>{metric.coverage.proofs.map(ref => <div key={ref}><bdi>{ref}</bdi></div>)}</dd>
      </dl>
    </details>)}
  </section>;
}

function Proposal({ proposal, t, format }: { proposal: FinopsProposal } & Labels) {
  return <details className="plannerCard">
    <summary>{t.proposals[proposal.kind]} · {proposal.resources.map(row => <bdi key={row.key}>{row.resource} </bdi>)}</summary>
    <p>{t.proposalRationale[proposal.kind]}</p>
    <p>{t.proposalRisk[proposal.kind]} {t.reviewOnly}</p>
    <dl className="plannerFacts">
      <dt>{t.comparisonWindow}</dt><dd><bdi>{format.at(proposal.window.start)}</bdi> – <bdi>{format.at(proposal.window.end)}</bdi></dd>
      <dt>{t.peak}</dt><dd>{proposal.peaks.map((peak, index) => <div key={proposal.resources[index]!.key}>
        <bdi>{proposal.resources[index]!.resource} · {format.percent(peak)}</bdi>
      </div>)}</dd>
      <dt>{t.threshold}</dt><dd><bdi>{format.percent(proposal.threshold)}</bdi></dd>
      <dt>{t.evidenceExpires}</dt><dd><bdi>{format.at(proposal.expiresAt)}</bdi></dd>
      <dt>{t.costReferences}</dt><dd>{proposal.costIds.length ? proposal.costIds.map(id => <div key={id}><bdi>{id}</bdi></div>) : t.unknown}</dd>
    </dl>
    {proposal.comparison ? <dl className="plannerFacts">
      <dt>{t.quoteDifference}</dt><dd><bdi>{format.money(proposal.comparison.netDifference)}</bdi></dd>
      <dt>{t.financialKinds["infrastructure-cost"]}</dt><dd><bdi>{format.money(proposal.comparison.cost)}</bdi></dd>
      <dt>{t.financialKinds["alternative-quote"]}</dt><dd><bdi>{format.money(proposal.comparison.quote)}</bdi></dd>
      <dt>{t.fees}</dt><dd><bdi>{format.money(proposal.comparison.fees)}</bdi></dd>
      <dt>{t.periodStart}</dt><dd><bdi>{format.day(proposal.comparison.period.start)}</bdi></dd>
      <dt>{t.periodEnd}</dt><dd><bdi>{format.day(proposal.comparison.period.end)}</bdi></dd>
      <dt>{t.quoteReference}</dt><dd><bdi>{proposal.comparison.quoteId}</bdi></dd>
    </dl> : <p>{t.savingsUnknown}</p>}
  </details>;
}

function Project({ row, t, format }: { row: FinopsRow } & Labels) {
  return <article className="plannerCard">
    <h3><bdi>{row.project}</bdi> <small>{t.dev}</small></h3>
    <dl className="plannerFacts">
      <dt>{t.delivery}</dt><dd>{row.delivery
        ? <bdi>{format.number(row.delivery.verified)} / {format.number(row.delivery.total)}</bdi> : t.evidenceReasons[row.unavailable.delivery!]}</dd>
      <dt>{t.backlog}</dt><dd><bdi>{format.number(row.backlog.count)}</bdi></dd>
      <dt>{t.backlogAge}</dt><dd>{row.backlog.oldestMs === null
        ? row.backlog.count === 0 ? t.empty : t.unknown
        : <><bdi>{format.decimal(row.backlog.oldestMs / 3600000)}</bdi> {t.hours}</>}</dd>
      <dt>{t.activeTime}</dt><dd>{row.activeMs === null ? t.evidenceReasons[row.unavailable.activeTime!]
        : <><bdi>{format.decimal(row.activeMs / 60000)}</bdi> {t.minutes} · {t.intervals} <bdi>{format.number(row.intervalCount)}</bdi></>}</dd>
      <dt>{t.incidents}</dt><dd>{row.incidents ? <bdi>{format.number(row.incidents.count)}</bdi> : t.evidenceReasons[row.unavailable.incidents!]}</dd>
    </dl>
    {amounts(row.money, t, format)}
    <div>
      <h4>{t.monitoring}</h4>
      <p>{t.sampleMeaning}</p>
      {row.unavailable.resources && <p>{t.evidenceReasons[row.unavailable.resources]}</p>}
      {row.resources.map(resource => <Resource key={resource.key} resource={resource} format={format} t={t}/>)}
    </div>
    {row.proposals.length > 0 && <div>
      <h4>{t.opportunities}</h4>
      {row.proposals.map(proposal => <Proposal key={proposal.kind + proposal.resources.map(item => item.key).join(",")}
        proposal={proposal} format={format} t={t}/>)}
    </div>}
  </article>;
}

export function PlannerDashboard({ dashboard, t, format }: { dashboard?: FinopsDashboard } & Labels) {
  if (!dashboard) return <p>{t.unavailable}</p>;
  return <section className="plannerSection" aria-label={t.tabs.dashboard}>
    <p>{t.confirmedWindow} <bdi>{format.day(dashboard.since)}</bdi> – <bdi>{format.at(dashboard.asOf)}</bdi> ({t.utc})</p>
    {dashboard.partial && <p role="status">{t.partial}</p>}
    <article className="plannerCard">
      <h3>{t.company}</h3>
      {amounts(dashboard.company.money, t, format)}
    </article>
    {dashboard.rows.map(row => <Project key={row.stamp} row={row} t={t} format={format}/>)}
  </section>;
}
