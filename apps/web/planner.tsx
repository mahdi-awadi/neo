import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarClock, X } from "lucide-react";
import type { PlannerView } from "../../src/engine/planner-types";
import type { FinopsDashboard } from "../../src/engine/finops-dashboard";
import { PlannerDashboard } from "./planner-dashboard";
import { plannerFormats } from "./planner-format";
import { PlannerFinancial, PlannerFollowups, PlannerHandsOn, plannerScopeKey, type PlannerSubmit } from "./planner-records";
import type en from "./en.json";

function today() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
}

export function PlannerPanel({csrf,lang,t}:{csrf:string;lang:string;t:typeof en.planner}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data,setData] = useState<PlannerView<FinopsDashboard>>();
  const [section, setSection] = useState<keyof typeof t.tabs>("legacy");
  const [scopeKey, setScopeKey] = useState("");
  const [day,setDay] = useState(today);
  const [kind,setKind] = useState("reminder");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const saving = useRef(false);
  const sequence = useRef(0);
  const submission = useRef<{key:string;id:string}|undefined>(undefined);
  const format = plannerFormats(lang);
  const scope = data?.scopes.find(item => plannerScopeKey(item) === scopeKey) ?? data?.scopes[0];
  const pending = useRef(new Map<string, string>());
  const amount = (currency: string, minor: number) => format.money({ currency, minor, exponent: 2 });

  async function load(command?:object) {
    if (saving.current) return false;
    const seq = ++sequence.current;
    if (command) { saving.current = true; setBusy(true); }
    try {
      const result = await fetch("/api/workspace/planner", {
        cache:"no-store",credentials:"same-origin",signal:AbortSignal.timeout(15000),
        ...(command ? {method:"POST", headers:{"content-type":"application/json","x-neo-csrf":csrf}, body:JSON.stringify(command)} : {}),
      });
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) setData(undefined);
        if (result.status === 409 && command) {
          const refreshed = await fetch("/api/workspace/planner", {
            cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(15000),
          });
          const next = refreshed.ok ? await refreshed.json() as PlannerView<FinopsDashboard> : undefined;
          if (seq === sequence.current && !document.hidden) {
            setData(next);
            setError(t.conflict);
          }
          return false;
        }
        throw Error();
      }
      const next = await result.json() as PlannerView<FinopsDashboard>;
      if (seq === sequence.current && !document.hidden) {
        setData(next); setDay(today()); setError("");
      }
      return true;
    } catch {
      if (seq === sequence.current) { if (!command) setData(undefined); setError(command ? t.check : t.unavailable); }
      return false;
    } finally {
      if (command) { saving.current = false; setBusy(false); }
    }
  }
  const submit: PlannerSubmit = async (command, idField) => {
    if (!idField) return load(command);
    const key = JSON.stringify(command);
    let id = pending.current.get(key);
    if (!id) {
      id = crypto.randomUUID();
      if (pending.current.size >= 32) pending.current.delete(pending.current.keys().next().value!);
      pending.current.set(key, id);
    }
    const ok = await load({ ...command, [idField]: id });
    if (ok) pending.current.delete(key);
    return ok;
  };
  useEffect(() => {
    const refresh = () => {
      if (document.hidden) { sequence.current++; dialog.current?.close(); setData(undefined); }
      else void load();
    };
    refresh();
    const timer = setInterval(() => { if (!document.hidden && !dialog.current?.open) refresh(); },60000);
    document.addEventListener("visibilitychange",refresh);
    return () => { sequence.current++; clearInterval(timer); document.removeEventListener("visibilitychange",refresh); };
  },[]);
  const legacyDue = data?.items.filter(item => item.due <= day).length ?? 0;
  const due = legacyDue + (data?.notices.length ?? 0);
  return <>
    <button id="planner-open" title={t.title} aria-label={t.title + " · " + (error || format.number(due))}
      onClick={() => {dialog.current?.showModal(); void load();}}>
      <CalendarClock/><span>{t.title}</span>{due > 0 && <b data-due={due}>{format.number(due)}</b>}{error && "!"}
    </button>
    {createPortal(<dialog className="opsDialog planner" ref={dialog} aria-labelledby="planner-title">
      <div className="opsHead"><h2 id="planner-title">{t.title}</h2>
        <button aria-label={t.close} onClick={() => dialog.current?.close()}><X/></button></div>
      <div className="opsBody">
        <nav className="plannerNav" aria-label={t.title}>
          {Object.entries(t.tabs).map(([key, title]) => <button key={key} aria-pressed={section === key}
            onClick={() => setSection(key as typeof section)}>{title}</button>)}
        </nav>
        {error && <div role="alert">{error}<button onClick={() => void load()}>{t.refresh}</button></div>}
        {data && section === "dashboard" && <PlannerDashboard dashboard={data.dashboard} t={t} format={format}/>}
        {data && scope && section !== "legacy" && section !== "dashboard" && <>
          <label>{t.scopePicker}<select value={plannerScopeKey(scope)} onChange={event => setScopeKey(event.target.value)} disabled={busy}>
            {data.scopes.map(item => <option key={plannerScopeKey(item)} value={plannerScopeKey(item)}>
              {item.kind === "company" ? t.company : item.project}
            </option>)}
          </select></label>
          {section === "followups" && <PlannerFollowups key={plannerScopeKey(scope)} {...{ data, scope, t, format, busy, submit }}/>}
          {section === "financial" && <PlannerFinancial key={plannerScopeKey(scope)} {...{ data, scope, t, format, busy, submit }}/>}
          {section === "active" && <PlannerHandsOn key={plannerScopeKey(scope)} {...{ data, scope, t, format, busy, submit }}/>}
        </>}
        {section === "legacy" && <>
        <small>{t.scope}</small>
        {data && <>
          {Object.entries(data.totals).map(([currency,row]) => <div key={currency} className="planTotals">
            <div>{t.payable}<bdi>{amount(currency,row.payable)}</bdi></div>
            <div>{t.receivable}<bdi>{amount(currency,row.receivable)}</bdi></div>
          </div>)}
          <div role="status">{t.dueCount} <bdi>{format.number(legacyDue)}</bdi></div>
          {!data.items.length && <p>{t.empty}</p>}
          {data.items.map(item => <div className="opsRow" key={item.id} data-overdue={item.due < day || undefined}>
            <div><bdi>{item.title}</bdi>
              <small>{t[item.kind]} · <time dateTime={item.due}>{format.day(item.due)}</time>
              {item.due <= day && <strong className="red"> · {item.due < day ? t.overdue : t.today}</strong>}</small></div>
            {item.currency && item.cents !== null && <bdi>{amount(item.currency,item.cents)}</bdi>}
            <button data-complete disabled={busy} onClick={() => void load({action:"complete",id:item.id})}>{t.done}</button>
          </div>)}
        </>}
        <form onSubmit={async e => {
          e.preventDefault();
          const form = e.currentTarget;
          const fields = Object.fromEntries(new FormData(form));
          const key = JSON.stringify(fields);
          if (submission.current?.key !== key) submission.current = {key,id:crypto.randomUUID()};
          if (await load({action:"add",id:submission.current.id,...fields})) {
            submission.current = undefined; form.reset(); setKind("reminder");
          }
        }}>
          <fieldset disabled={busy || !data}>
            <label>{t.kind}<select name="kind" value={kind} onChange={e => setKind(e.target.value)}>
              {(["reminder","payable","receivable"] as const).map(k => <option key={k} value={k}>{t[k]}</option>)}
            </select></label>
            <label>{t.due}<input name="due" type="date" defaultValue={day} required/></label>
            <label className="planTitle">{t.label}<input name="title" dir="auto" maxLength={120} required pattern={/.*\S.*/.source}/></label>
            {kind !== "reminder" && <>
              <label>{t.amount}<input name="amount" type="number" step="0.01" min="0.01" max="99999999.99" required/></label>
              <label>{t.currency}<select name="currency">{["USD","EUR","GBP"].map(c => <option key={c}>{c}</option>)}</select></label>
            </>}
            <button type="submit">{t.add}</button>
          </fieldset>
        </form>
        </>}
      </div>
    </dialog>,document.body)}
  </>;
}
