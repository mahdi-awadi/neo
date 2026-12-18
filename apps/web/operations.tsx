import { useEffect, useRef, useState } from "react";
import { Activity, Cable, Clock3, Plus, Settings2, ShieldCheck, X } from "lucide-react";
import type { Operations } from "../../src/engine/workspace-operations";
import type en from "./en.json";

type Props = { disabled:boolean; project:string; environment:"dev"|"staging"|"prod"; csrf:string; lang:string; t:typeof en };
type Label = Exclude<keyof typeof en.ops,"rollout">;
const api = "/api/workspace/operations";
export function OperationsPanel({ disabled, project, environment, csrf, lang, t }: Props) {
  const o = t.ops;
  const dialog = useRef<HTMLDialogElement>(null);
  const [data,setData] = useState<Operations>();
  // A dialog can stay open longer than the canary reading or the underlying grant.
  useEffect(() => {
    const trial = data?.trial;
    if (!trial) return;
    const until = Math.min(trial.at + 300_000, trial.releaseUntil ?? Infinity);
    const expire = () => setData(current => current?.trial === trial ? { ...current, trial:null } : current);
    const check = () => { if (Date.now() >= until) expire(); };
    const timer = window.setTimeout(expire, Math.max(0, Math.min(300_000, until - Date.now())));
    document.addEventListener("visibilitychange",check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",check);
    };
  },[data?.trial]);
  const [status,setStatus] = useState<Label>();
  const [adding,setAdding] = useState(false);
  const [method,setMethod] = useState("GET");
  const [confirm,setConfirm] = useState("");
  const [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const format = new Intl.NumberFormat(lang,{maximumFractionDigits:1});
  const clock = (ms:number) => new Intl.NumberFormat(lang,{style:"unit",unit:ms<60000?"second":"minute",unitDisplay:"short",maximumFractionDigits:1})
    .format(ms/(ms<60000?1000:60000));
  const load = async () => {
    const r = await fetch(api + "?" + new URLSearchParams({project,environment}), {cache:"no-store",credentials:"same-origin"});
    if (!r.ok) throw Error();
    const v = await r.json() as Operations;
    if (v.project !== project || v.environment !== environment) throw Error();
    setData(v);
  };
  const run = async (command?:Record<string,unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setStatus(undefined);
    try {
      if (command) {
        const r = await fetch(api,{method:"POST",cache:"no-store",credentials:"same-origin",body:JSON.stringify({...command,project,environment}),
          headers:{"content-type":"application/json","x-neo-csrf":csrf}});
        if (r.status === 400) { setStatus("invalid"); return; }
        if (!r.ok && r.status !== 409) throw Error();
        setStatus(r.ok ? command.kind === "create" ? "added" : "removed" : "conflict");
      }
      setAdding(false);
      setConfirm("");
      await load();
    } catch { setData(undefined); setStatus("error"); }
    finally { lock.current = false; setBusy(false); }
  };
  const save = (form:HTMLFormElement) => {
    const input = new FormData(form);
    const get = (key:string) => String(input.get(key) ?? "").trim();
    void run({kind:"create",descriptor:{
      project,environment,provider:get("provider"),name:get("name"),account:get("account"),endpoint:get("endpoint"),
      version:get("version"),credentialRef:get("credentialRef"),scopes:[get("scope")],maxCallsPerMinute:Number(get("rate")),maxCostMicros:0,
      actions:[{method,name:get("action"),scope:get("scope"),path:get("path"),schemaHash:get("schemaHash"),costMicros:0,
        ...(method === "MCP" ? {access:"read"} : {})}],
    }});
  };
  const input = (key:Label, placeholder:string, label:Label = key) =>
    <label>{o[label]}<input dir="ltr" required autoComplete="off" spellCheck={false} name={key} placeholder={placeholder}
      pattern={key === "schemaHash" ? "[a-f0-9]{64}" : undefined} maxLength={key === "path" ? 512 : 261}/></label>;
  return <>
    <button className="refresh opsToggle" id="operations" aria-label={o.title} title={o.title} disabled={disabled || busy} onClick={()=>{
      setData(undefined); setMethod("GET"); dialog.current?.showModal(); void run();
    }}><Settings2/><span>{o.title}</span></button>
    <dialog className="opsDialog" ref={dialog} aria-labelledby="ops-title" onCancel={e=>{if (busy) e.preventDefault();}}>
      <div className="opsHead">
        <div><h2 id="ops-title">{o.title}</h2><small><bdi>{project}</bdi> · {t[environment]}</small></div>
        <button aria-label={o.close} disabled={busy} onClick={()=>dialog.current?.close()}><X/></button>
      </div>
      <div className="opsBody">
        {!data && busy && <p role="status">{t.loading}</p>}
        {data && !adding && <>
          <section aria-label={o.queue}><h3><Clock3/>{o.queue}</h3>
            <div className="opsRow"><span>{o.queued}</span><strong>{format.format(data.queue.queued)}</strong></div>
            <div className="opsRow"><span>{o.oldest}</span><strong>{clock(data.queue.oldestMs)}</strong></div>
            {data.queue.alerts.length ? <p className="red">{o.owner} · {data.queue.alerts.map(key=>o[key]).join(" · ")}</p> : <p>{o.limits}</p>}
          </section>
          <section><h3><ShieldCheck/>{o.plans}</h3><p>{data.solo?o.solo:o.standard}</p>
            {data.solo && (["subscription","codex"] as const).map(p=><div key={p} className="opsRow">
              <span>{p==="subscription"?o.claude:o.codex}</span><small>{data[p]?o.confirmed:o.unknown}</small></div>)}
          </section>
          <section><h3><Activity/>{o.trial}</h3>
            {data.trial ? <>
              <div className="opsRow"><span>{o.pairs}</span><strong>{format.format(data.trial.pairs)} · {o[data.trial.decision]}</strong></div>
              <p data-rollout={data.trial.release} role={data.trial.release === "revert" ? "alert" : undefined}
                className={data.trial.release === "revert" ? "red" : undefined}>{o.rollout[data.trial.release]}</p>
              {data.trial.byProvider && (["subscription","codex"] as const).map(p=>{
                const row = data.trial!.byProvider![p];
                if (!row.pairs) return null;
                const count = row.timedJointPasses;
                return <div key={p} data-trial-provider={p}>
                  <div className="opsRow"><span>{p==="subscription"?o.claude:o.codex}</span>
                    <small>{count === undefined ? o.timingUnknown : count ? o.timed + " · " + format.format(count) : o.untimed}</small>
                  </div>
                  {!!count && row.direct.activeMedian !== null && row.neo.activeMedian !== null &&
                    <div className="opsRow"><span>{o.active}</span>
                      <strong>{o.direct} {format.format(row.direct.activeMedian)} · {o.neo} {format.format(row.neo.activeMedian)}</strong></div>}
                </div>;
              })}
              <div className="opsRow"><span>{o.saved}</span><strong>{data.trial.savings === null?o.noBill:
                new Intl.NumberFormat(lang,{style:"currency",currency:"USD",maximumFractionDigits:6}).format(data.trial.savings)}</strong></div>
              <p>{o.at} · {new Date(data.trial.at).toLocaleString(lang)}</p>
            </>:<p>{o.waiting}</p>}
          </section>
        </>}
        {data && <section className="opsConnections"><h3><Cable/>{o.connections}</h3>
          {data.connections.status !== "configured" ? <p>{data.connections.status==="disabled"?o.off:o.error}</p>:
          adding ? <form onSubmit={e=>{e.preventDefault();save(e.currentTarget);}} autoComplete="off">
            <p>{o.private}</p>
            <fieldset disabled={busy}>
              {input("name","checks")}{input("provider","github")}
              {input("account","dev-team")}{input("credentialRef","SHOP_READ")}
              {input("endpoint","https://api.example.com")}{input("version","1.0")}
              <label>{o.method}<select value={method} onChange={e=>setMethod(e.target.value)}><option>GET</option><option>MCP</option></select></label>
              {input("scope","checks:read")}{input("action","status")}{input("path",method==="GET"?"/v1/checks":"list_checks",method==="GET"?"path":"tool")}
              {input("schemaHash","") }<label>{o.rate}<input required name="rate" type="number" min={1} max={60} defaultValue={1}/></label>
            </fieldset>
            <p>{o.policy}</p>
            <div className="opsButtons"><button type="button" disabled={busy} onClick={()=>{setAdding(false);setStatus(undefined);}}>{o.cancel}</button>
              <button className="opsPrimary" disabled={busy} type="submit">{o.create}</button></div>
          </form> : <>
            {!data.connections.rows.length && <p>{o.empty}</p>}
            {data.connections.rows.map(c=><div className="opsRow" data-connection={c.name} key={c.name}>
              <div><strong><bdi>{c.name}</bdi></strong> · <bdi>{c.provider}</bdi>
                <small>{c.methods.join(" / ")} · {o.versionLabel} {format.format(c.revision)} · {o.rate} {format.format(c.rate)}</small></div>
              {environment === "dev" && (c.name===confirm ? <div className="opsButtons"><small>{o.stop}</small>
                <button disabled={busy} onClick={()=>setConfirm("")}>{o.cancel}</button>
                <button className="red" data-confirm-revoke disabled={busy} onClick={()=>void run({kind:"revoke",name:c.name,revision:c.revision})}>{o.confirm}</button></div>
                : <button data-revoke className="red" disabled={busy} onClick={()=>{setConfirm(c.name);setStatus(undefined);}}>{o.remove}</button>)}
            </div>)}
            {environment === "dev"? <button className="opsPrimary" data-add-connection disabled={busy}
              onClick={()=>{setAdding(true);setStatus(undefined);setConfirm("");dialog.current?.scrollTo(0,0);}}><Plus/>{o.add}</button> : <p>{o.onlyDev}</p>}
          </>}
        </section>}
        {status && <p role="status" className="opsFeedback">{o[status]}</p>}
      </div>
    </dialog>
  </>;
}
