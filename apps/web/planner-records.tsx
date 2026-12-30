import { useState, type FormEvent, type ReactNode } from "react";
import type { PlannerFact, PlannerScope, PlannerView } from "../../src/engine/planner-types";
import type en from "./en.json";
import { plannerDecimal, type PlannerFormats } from "./planner-format";

export type PlannerLabels = typeof en.planner;
export type PlannerSubmit = (command: Record<string, unknown>, idField?: "id" | "opId") => Promise<boolean>;
export const plannerScopeKey = (scope: PlannerScope) => scope.kind === "company" ? "" : scope.stamp;
const inScope = (a: PlannerScope, b: PlannerScope) => a.kind === b.kind && plannerScopeKey(a) === plannerScopeKey(b);
const opaquePattern = "[A-Za-z0-9][A-Za-z0-9._:\\-]*";
const decimalPattern = "[0-9٠-٩۰-۹]{1,8}([.٫][0-9٠-٩۰-۹]{1,4})?";

function OpaqueField({ label, name, maxLength, required }: {
  label: string; name: string; maxLength: number; required?: boolean;
}) {
  return <label>{label}<input name={name} dir="ltr" maxLength={maxLength} pattern={opaquePattern} required={required}/></label>;
}

function MoneyFields({ t, currencies, required }: { t: PlannerLabels; currencies: PlannerView["currencies"]; required?: boolean }) {
  return <>
    <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" pattern={decimalPattern} required={required}/></label>
    <label>{t.currency}<select name="currency">
      {Object.keys(currencies).map(currency => <option key={currency}>{currency}</option>)}
    </select></label>
  </>;
}

function formSubmit(submit: PlannerSubmit, command: (fields: FormData) => Record<string, unknown>, idField: "id" | "opId") {
  return async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (await submit(command(new FormData(form)), idField)) form.reset();
  };
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

type Shared = { data: PlannerView; scope: PlannerScope; t: PlannerLabels; format: PlannerFormats; busy: boolean; submit: PlannerSubmit };

export function PlannerFollowups({ data, scope, t, format, busy, submit }: Shared) {
  const [kind, setKind] = useState<keyof PlannerLabels["obligationKinds"]>("reminder");
  const obligations = data.obligations.filter(row => inScope(row.scope, scope));
  const notices = data.notices.filter(row => inScope(row.scope, scope));
  return <section className="plannerSection" aria-label={t.tabs.followups}>
    <p>{data.followupsEnabled ? t.followupEnabled : t.followupPaused} {t.utc}</p>
    {notices.length > 0 && <div role="status">{t.pendingNotices} <bdi>{format.number(notices.length)}</bdi></div>}
    {!obligations.length && <p>{t.empty}</p>}
    {obligations.map(item => {
      const notice = notices.find(row => row.obligationId === item.id && row.revision === item.revision);
      const change = { id: item.id, scope, revision: item.revision };
      return <article className="plannerCard" key={item.id} data-overdue={item.due < data.today || undefined}>
        <h3><bdi>{item.title}</bdi></h3>
        <dl className="plannerFacts">
          <Detail label={t.kind}>{t.obligationKinds[item.kind]}</Detail>
          <Detail label={t.due}><time dateTime={item.due}>{format.day(item.due)}</time></Detail>
          <Detail label={t.followupDate}><time dateTime={item.followup}>{format.day(item.followup)}</time></Detail>
          {item.resource && <Detail label={t.resource}><bdi>{item.resource}</bdi></Detail>}
          {item.money && <Detail label={t.amount}><bdi>{format.money(item.money)}</bdi></Detail>}
          {notice && <Detail label={t.noticeRecorded}><bdi>{format.at(notice.createdAt)}</bdi></Detail>}
        </dl>
        <details>
          <summary>{t.reschedule}</summary>
          <form onSubmit={formSubmit(submit, fields => ({ action: "reschedule", ...change, followup: fields.get("followup") }), "opId")}>
            <fieldset disabled={busy}>
              <label>{t.newFollowupDate}<input name="followup" type="date" defaultValue={item.followup} min={data.today} required/></label>
              <button type="submit">{t.saveDate}</button>
            </fieldset>
          </form>
        </details>
        <button disabled={busy} onClick={() => void submit({ action: "complete-obligation", ...change }, "opId")}>{t.done}</button>
      </article>;
    })}
    <form onSubmit={formSubmit(submit, fields => {
      const amount = plannerDecimal(fields.get("amount"));
      const resource = fields.get("resource");
      return { action: "schedule", scope, kind, title: fields.get("title"), due: fields.get("due"), followup: fields.get("followup"),
        ...(amount && { amount, currency: fields.get("currency") }), ...(resource && { resource }) };
    }, "id")}>
      <fieldset disabled={busy}>
        <legend>{t.addFollowup}</legend>
        <label>{t.kind}<select name="kind" value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
          {Object.entries(t.obligationKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>{t.label}<input name="title" dir="auto" maxLength={120} required/></label>
        <label>{t.due}<input name="due" type="date" defaultValue={data.today} required/></label>
        <label>{t.followupDate}<input name="followup" type="date" defaultValue={data.today} required/></label>
        <OpaqueField label={t.resource} name="resource" maxLength={96}/>
        {kind !== "reminder" && <MoneyFields t={t} currencies={data.currencies}/>}
        <button type="submit">{t.addFollowup}</button>
      </fieldset>
    </form>
  </section>;
}

function FinancialDetails({ fact, t, format }: { fact: PlannerFact; t: PlannerLabels; format: PlannerFormats }) {
  return <dl className="plannerFacts">
    <Detail label={t.amount}><bdi>{format.money(fact.money)}</bdi></Detail>
    {fact.fees && <Detail label={t.fees}><bdi>{format.money(fact.fees)}</bdi></Detail>}
    <Detail label={t.source}><bdi>{fact.sourceId}</bdi></Detail>
    <Detail label={t.sourceLine}><bdi>{fact.sourceLine}</bdi></Detail>
    {fact.resource && <Detail label={t.resource}><bdi>{fact.resource}</bdi></Detail>}
    <Detail label={t.observed}><bdi>{format.day(fact.observed)}</bdi></Detail>
    <Detail label={t.effective}><bdi>{format.day(fact.effective)}</bdi></Detail>
    {fact.period && <>
      <Detail label={t.periodStart}><bdi>{format.day(fact.period.start)}</bdi></Detail>
      <Detail label={t.periodEnd}><bdi>{format.day(fact.period.end)}</bdi></Detail>
    </>}
    <Detail label={t.recordId}><bdi>{fact.id}</bdi></Detail>
    {fact.replaces && <Detail label={t.replaces}><bdi>{fact.replaces}</bdi></Detail>}
    {fact.confirmedAt !== undefined && <Detail label={t.confirmed}><bdi>{format.at(fact.confirmedAt)}</bdi></Detail>}
  </dl>;
}

export function PlannerFinancial({ data, scope, t, format, busy, submit }: Shared) {
  const [kind, setKind] = useState<keyof PlannerLabels["financialKinds"]>("infrastructure-cost");
  const [correction, setCorrection] = useState<PlannerFact>();
  const entries = data.financial.filter(row => inScope(row.scope, scope));
  const selectKind = correction?.kind ?? kind;
  return <section className="plannerSection" aria-label={t.tabs.financial}>
    <p>{t.attestation} {t.utc}</p>
    {!entries.length && <p>{t.noFinancial}</p>}
    {entries.map(fact => <details className="plannerCard" key={fact.id + fact.digest}>
      <summary>{t.financialKinds[fact.kind]} · <bdi>{format.money(fact.money)}</bdi> · {fact.confirmedAt === undefined ? t.pending : t.confirmed}</summary>
      <FinancialDetails fact={fact} t={t} format={format}/>
      {fact.confirmedAt === undefined ? <div className="opsButtons">
        {(["confirm-financial", "discard-financial"] as const).map(action => <button key={action} disabled={busy}
          onClick={() => void submit({ action, id: fact.id, scope, revision: fact.revision, digest: fact.digest }, "opId")}>
          {action === "confirm-financial" ? t.confirm : t.discard}</button>)}
      </div> : <button disabled={busy} onClick={() => setCorrection(fact)}>{t.correct}</button>}
    </details>)}
    <form key={correction?.id ?? "new"} onSubmit={formSubmit(async (command, idField) => {
      const done = await submit(command, idField);
      if (done) setCorrection(undefined);
      return done;
    }, fields => {
      const start = fields.get("periodStart"), end = fields.get("periodEnd"), resource = fields.get("resource");
      const fees = plannerDecimal(fields.get("fees"));
      return { action: "record-financial", scope, kind: selectKind,
        currency: fields.get("currency"), amount: plannerDecimal(fields.get("amount")),
        sourceId: fields.get("sourceId"), sourceLine: fields.get("sourceLine"),
        observed: fields.get("observed"), effective: fields.get("effective"),
        ...((start || end) && { period: { start, end } }), ...(resource && { resource }),
        ...(fees && { fees }), ...(correction && { replaces: correction.id }) };
    }, "id")}>
      <fieldset disabled={busy}>
        <legend>{correction ? t.correct : t.recordDraft}</legend>
        {correction ? <div className="planTitle">
          <bdi>{correction.id}</bdi> <button type="button" onClick={() => setCorrection(undefined)}>{t.cancelCorrection}</button>
        </div> : <label>{t.kind}<select name="kind" value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
          {Object.entries(t.financialKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>}
        <MoneyFields t={t} currencies={data.currencies} required/>
        {selectKind === "alternative-quote" && <label>{t.fees}<input name="fees" inputMode="decimal" dir="ltr" pattern={decimalPattern}/></label>}
        <OpaqueField label={t.source} name="sourceId" maxLength={96} required/>
        <OpaqueField label={t.sourceLine} name="sourceLine" maxLength={96} required/>
        <OpaqueField label={t.resource} name="resource" maxLength={96}/>
        <label>{t.observed}<input name="observed" type="date" max={data.today} defaultValue={data.today} required/></label>
        <label>{t.effective}<input name="effective" type="date" defaultValue={data.today} required/></label>
        <label>{t.periodStart}<input name="periodStart" type="date"/></label>
        <label>{t.periodEnd}<input name="periodEnd" type="date"/></label>
        <button type="submit">{t.recordDraft}</button>
      </fieldset>
    </form>
  </section>;
}

export function PlannerHandsOn({ data, scope, t, format, busy, submit }: Shared) {
  if (scope.kind !== "project") return <p>{t.chooseProject}</p>;
  const intervals = data.intervals.filter(row => inScope(row.scope, scope));
  return <section className="plannerSection" aria-label={t.tabs.active}>
    <p>{t.activeHelp} {t.utc}</p>
    {!intervals.length && <p>{t.noIntervals}</p>}
    {intervals.map(row => <dl className="plannerCard plannerFacts" key={row.id}>
      <Detail label={t.intervalStart}><bdi>{format.at(row.start)}</bdi></Detail>
      <Detail label={t.intervalEnd}><bdi>{format.at(row.end)}</bdi></Detail>
      <Detail label={t.source}><bdi>{row.sourceId}</bdi></Detail>
    </dl>)}
    <form onSubmit={formSubmit(submit, fields => ({
      action: "record-interval", scope, sourceId: fields.get("sourceId"),
      start: Date.parse(String(fields.get("start")) + "Z"), end: Date.parse(String(fields.get("end")) + "Z"),
    }), "id")}>
      <fieldset disabled={busy}>
        <legend>{t.recordTime}</legend>
        <OpaqueField label={t.source} name="sourceId" maxLength={96} required/>
        <label>{t.intervalStart}<input name="start" type="datetime-local" required/></label>
        <label>{t.intervalEnd}<input name="end" type="datetime-local" required/></label>
        <button type="submit">{t.recordTime}</button>
      </fieldset>
    </form>
  </section>;
}
