import { useEffect, useRef, useState } from "react";
import { PlannerPanel } from "./planner";
import { OperationsPanel } from "./operations";
import { createRoot } from "react-dom/client";
import { ArrowUpRight, Box, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX, GitBranch,
  GitCommitHorizontal, Layers, ListChecks, MessageCircleQuestion, PanelLeft, RefreshCw, Search, Smartphone, X } from "lucide-react";
import type { WorkspaceProject, WorkspaceView } from "../../src/engine/workspace";
import en from "./en.json";
import ar from "./ar.json";

const lang = document.documentElement.lang === "ar" ? "ar" : "en";
const t: typeof en = lang === "ar" ? ar : en;
const csrf = document.querySelector<HTMLMetaElement>('meta[name="neo-csrf"]')!.content;
const time = (at: number) => new Date(at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
const percent = new Intl.NumberFormat(lang, { style:"percent", maximumFractionDigits:6 });
const stamp = (at: number) => new Date(at).toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const revision = (sha: string) => <code dir="ltr" title={sha}>{sha.slice(0, 9)}</code>;
const language = () => {
  document.cookie = "neo_lang=" + (lang === "ar" ? "en" : "ar") + "; Path=/; SameSite=Lax; Max-Age=31536000";
  location.reload();
};
document.title = t.workspace + " · Neo";

function Status({ p }: { p: WorkspaceProject }) {
  const failed = p.failed || p.verification?.result === "fail" || p.health === "down";
  const needs = p.needs || p.health === "attention" || p.verification?.result === "blocked";
  const state = failed ? "failed" : needs ? "needs" : p.verification?.result === "pass" ? "verified" : "unverified";
  return <span className={"status " + state}><i/>{t[state]}</span>;
}

function Verification({ p }: { p: WorkspaceProject }) {
  const v = p.verification;
  return <section className="card">
    <div className="cardHead"><h2><ListChecks/>{t.tests}</h2>{v && <span className="hash" dir="ltr">#{v.id}</span>}</div>
    <div className="checks">
      {p.tests.map((check, i) =>
        <div className="check" key={i} data-check={check.ok ? "pass" : "fail"}>
          {check.ok ? <CircleCheck className="green"/> : <CircleX className="red"/>}
          <bdi>{check.name || t.missing}</bdi>
          {check.durationMs !== undefined && <small>{check.durationMs} {t.ms}</small>}
          <span className="sr">{check.ok ? t.passed : t.failed}</span>
        </div>)}
      {!p.tests.length && <p>{t.noTests}</p>}
      {p.passed + p.failed > p.tests.length && <p>{t.partial}</p>}
    </div>
  </section>;
}

type Notice = "saved" | "stale" | "blocked" | "revoked";
type Pair = { code: string; expiresAt: number };
function Workspace() {
  const [view, setView] = useState<WorkspaceView>();
  const [failedTarget, setFailedTarget] = useState<WorkspaceView["environment"]>();
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [pair, setPair] = useState<Pair>();
  const [acting, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const busy = acting || loading;
  const visibility = useRef(0);
  const lock = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = useRef(0);
  const load = async (environment: WorkspaceView["environment"] = "dev") => {
    const seq = ++current.current;
    setLoading(true);
    setFailedTarget(undefined);
    setPair(undefined);
    try {
      const r = await fetch("/api/workspace?environment=" + environment, { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) throw Error();
      const data = await r.json() as WorkspaceView;
      if (seq !== current.current) return;
      if (data.version !== 1 || data.environment !== environment) throw Error();
      setView(data);
    } catch {
      if (seq === current.current) { setView(undefined); setFailedTarget(environment); }
    } finally {
      if (seq === current.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    const clear = () => {
      if (document.hidden) {
        visibility.current++;
        setPair(undefined);
      }
    };
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, []);
  useEffect(() => {
    if (!pair) return;
    const id = setTimeout(() => setPair(undefined), Math.max(0, pair.expiresAt - Date.now()));
    return () => clearTimeout(id);
  }, [pair]);

  const projects = view?.projects ?? [];
  const p = projects.find(row => row.name === project) ?? projects.find(row => row.failed && row.needs)
    ?? projects.find(row => row.failed) ?? projects[0];
  const select = (name: string) => {
    if (lock.current) return;
    setProject(name);
    setExpanded(false);
    setNotice(undefined);
    setPair(undefined);
    requestAnimationFrame(() => { heading.current?.focus({ preventScroll: true }); window.scrollTo(0, 0); });
  };
  const act = async (path: "card-action" | "companion/code" | "companion/revoke", body: object) => {
    if (lock.current || loading) return;
    const visibleAtStart = visibility.current;
    lock.current = true;
    setBusy(true);
    setPair(undefined);
    setNotice(undefined);
    try {
      const response = await fetch("/api/" + path, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json", "x-neo-csrf": csrf }, body: JSON.stringify(body),
      });
      if (path === "card-action") {
        const data = await response.json() as { outcome: string };
        setNotice(response.ok && data.outcome === "applied" ? "saved" :
          ["already", "changed", "gone"].includes(data.outcome) ? "stale" : "blocked");
        await load(view?.environment);
      } else if (!response.ok) throw Error();
      else if (path === "companion/code") {
        const code = await response.json() as Pair;
        if (!document.hidden && visibility.current === visibleAtStart && code.expiresAt > Date.now()) setPair(code);
      } else setNotice("revoked");
    } catch { setNotice("blocked"); }
    finally { lock.current = false; setBusy(false); }
  };

  const groups = new Map<string, WorkspaceProject[]>();
  for (const row of projects) {
    const product = row.product ?? t.other;
    if (!(product + " " + row.name).toLowerCase().includes(query.trim().toLowerCase())) continue;
    if (!groups.has(product)) groups.set(product, []);
    groups.get(product)!.push(row);
  }
  const decisions = p?.decisions ?? [];
  return <>
    <header><div className="logo">
      <svg aria-hidden="true" viewBox="2 8 100 42"><g fill="none" stroke="currentColor" strokeWidth="7">
        <path d="M10 42V29A11 11 0 0 1 32 29V42"/><path d="M41 29H63A11 11 0 1 0 59.8 36.8"/><circle cx="83" cy="29" r="11"/>
      </g><circle cx="83" cy="29" r="3.6" fill="#3fe0a2"/></svg><strong>{t.workspace}</strong>
      {view?.plannerEnabled && <PlannerPanel lang={lang} csrf={csrf} t={t.planner}/>}
      <button onClick={language}>{t.language}</button>
      <a href="/">{t.console}<ArrowUpRight/></a>
    </div></header>
    <div className={"layout" + (expanded ? " open" : "")}>
      <button type="button" id="show-projects" aria-expanded={expanded} aria-controls="project-list" onClick={() => setExpanded(!expanded)}>
        <PanelLeft/>{t.projects} <span>{projects.length}</span><ChevronDown/>
      </button>
      <aside id="project-list" aria-label={t.projects}>
        <div className="rail-title"><strong>{t.projects}</strong><span>{projects.length}</span></div>
        <label className="search"><Search/><input type="search" value={query} placeholder={t.search} aria-label={t.search}
          onChange={e => setQuery(e.target.value)}/></label>
        {Array.from(groups, ([product, rows]) => <div key={product}>
          <h2 className="product"><Box/>{product}</h2>
          {rows.map(row => <button className="project" key={row.name} data-project={row.name} aria-current={p === row ? "page" : undefined}
            onClick={() => select(row.name)}><bdi>{row.name}</bdi>
            {row.failed ? <CircleX className="red" aria-label={t.failed}/> : row.needs ? <MessageCircleQuestion aria-label={t.needs}/> :
              row.verification?.result === "pass" ? <CircleCheck className="green" aria-label={t.passed}/> : <CircleDashed aria-label={t.unverified}/>}</button>)}
        </div>)}
        {view && !groups.size && <p>{t.empty}</p>}
        {view && view.total > projects.length && <p>{t.incomplete}</p>}
      </aside>
      <main aria-busy={loading}>
        {p && view ? <>
          <div className="toolbar">
            <div className="breadcrumbs"><Layers/><bdi>{p.product ?? t.projects}</bdi><ChevronRight/><bdi>{p.name}</bdi></div>
            <OperationsPanel disabled={busy} key={JSON.stringify([p.name,view.environment])} project={p.name} environment={view.environment} csrf={csrf} lang={lang} t={t}/>
            <button className="refresh" disabled={busy} aria-label={t.refresh} title={t.refresh} onClick={() => { setNotice(undefined); void load(view.environment); }}><RefreshCw/></button>
            <select aria-label={t.environment} disabled={busy} value={view.environment}
              onChange={e => void load(e.target.value as WorkspaceView["environment"])}>
              <option value="dev">{t.dev}</option><option value="staging">{t.staging}</option><option value="prod">{t.prod}</option>
            </select>
          </div>
          <div className="headline"><h1 tabIndex={-1} ref={heading}><bdi>{p.name}</bdi></h1><Status p={p}/></div>
          <div className="revision"><GitCommitHorizontal/>{p.revision ? <>{t.revision} {revision(p.revision)}</> : t.noRevision}
            {p.verification && <><span>·</span><time dateTime={new Date(p.verification.endedAt).toISOString()}>{stamp(p.verification.endedAt)}</time></>}
          </div>
          <div className="stats">
            <div><small>{t.passed}</small><strong className="green">{p.tests.length ? p.passed : "—"}</strong></div>
            <div><small>{t.failed}</small><strong className={p.failed ? "red" : ""}>{p.tests.length ? p.failed : "—"}</strong></div>
            <div><small>{t.clients}</small><strong>{p.mapped ? p.clients.length : "—"}</strong></div>
            <div><small>{t.queued}</small><strong>{p.queued}</strong></div>
          </div>
          {notice && <div className="notice" role="status" data-notice={notice}>{t[notice]}</div>}
          {decisions.map(d => <section key={d.id} className="decision">
            <div><h2><MessageCircleQuestion/>{t.waiting}</h2><strong dir="auto">{d.question}</strong></div>
            <div className="answers">{d.options.map((option, i) => <button key={i} data-option={i} disabled={busy}
              onClick={() => void act("card-action", { kind: "decision", id: d.id, answer: { option: i } })}><bdi>{option}</bdi></button>)}</div>
          </section>)}
          {p.needs > decisions.length && <a className="more" href="/">{t.more}<ArrowUpRight/></a>}
          <div className="results">
            <Verification p={p}/>
            <section className="card"><div className="cardHead"><h2><GitBranch/>{t.clients}</h2></div>
              {p.impacts.map(row => <button key={row.client + "/" + row.api} className="impact" data-client={row.client}
                disabled={!projects.some(q => q.name === row.client)} onClick={() => select(row.client)}>
                <span><bdi>{row.client}</bdi><small dir="ltr">{row.api}{row.version ? " " + row.version : ""} · {row.revision ? revision(row.revision) : "—"}</small></span>
                <span className={"chip " + row.result}>{row.result === "unavailable" ? t.missing : t[row.result]}</span><ChevronRight/>
              </button>)}
              {!p.impacts.length && <p>{view.graph === "invalid" ? t.invalidGraph : !p.product && !p.mapped ? t.noGraph :
                !p.mapped ? t.unknownEnv : t.noClients}</p>}
            </section>
          </div>
          {p.services.length > 0 && <section className="card secondary">
            <div className="cardHead"><h2>{t.services}</h2></div>
            {p.services.map((s, i) => <div key={i} className="check">
              <strong><bdi>{s.service}</bdi></strong>
              <span>{s.state === "open" ? t.openStatus : t[s.state]} · {s.count}</span>
              {s.issue && <bdi>{s.issue}</bdi>}
              {s.review && <span>{t.pullReview[s.review]}</span>}
              {s.checks !== undefined && <span>{t.failedChecks} {s.failedChecks}/{s.checks}</span>}
              {s.events !== undefined && <span>{t.eventCount} {s.events}</span>}
              {s.groups !== undefined && <span>{t.fingerprintGroups} {s.groups}</span>}
              {s.errors !== undefined && <span>{t.errorCount} {s.errors}</span>}
              {s.crashlytics && <>
                <span>{t.crashIssues} {s.crashlytics.issues}</span>
                <span>{t.crashFatal} {s.crashlytics.fatal}</span>
                <span>{t.crashNonfatal} {s.crashlytics.nonfatal}</span>
                <span>{t.crashAnr} {s.crashlytics.anr}</span>
              </>}
              {s.appleStage && <span>{t.appleStage[s.appleStage]}</span>}
              {s.appleAppMatched && <span>{t.appleAppMatched}</span>}
              {s.buildNumber && <span>{t.buildNumber} <bdi dir="ltr">{s.buildNumber}</bdi></span>}
              {s.versionCode && <span>{t.versionCode} <bdi dir="ltr">{s.versionCode}</bdi></span>}
              {s.rolloutFraction !== undefined && <span>{t.rolloutFraction} <bdi>{percent.format(s.rolloutFraction)}</bdi></span>}
              {s.track && <span>{t.playTrack} <bdi>{s.track}</bdi></span>}
              {s.bundleMatched && <span>{t.bundleMatched}</span>}
              {s.vitals && <>
                <span>{t.playVersion} <bdi>{s.vitals.versionCode}</bdi> · {stamp(s.vitals.through)}</span>
                {s.vitals.crashRate !== undefined && <span>{t.crashRate} <bdi>{percent.format(s.vitals.crashRate)}</bdi></span>}
                {s.vitals.anrRate !== undefined && <span>{t.anrRate} <bdi>{percent.format(s.vitals.anrRate)}</bdi></span>}
              </>}
              {s.betaGroups !== undefined && <span>{t.betaGroups} {s.betaGroups}</span>}
              {s.phasedDay !== undefined && <span>{t.releaseDay} {s.phasedDay}</span>}
              {s.graph && <bdi>{s.graph}</bdi>}
              {s.subscriptionActive !== undefined && <span>{s.subscriptionActive ? t.subscriptionActive : t.subscriptionInactive}</span>}
              {s.renewAt && <span>{s.renewAt <= view.at ? t.graphReviewDue : t.graphRenewal} {stamp(s.renewAt)}</span>}
              {revision(s.revision)}
              <small>{s.binding === "mapped" ? t.mapped : t.observed} · {t[s.source]} · {stamp(s.observedAt)}</small>
            </div>)}
          </section>}
          {p.goals.length > 0 && <section className="card secondary">
            <div className="cardHead"><h2>{t.responsibilities}</h2></div>
            {p.goals.map((g, i) => <div key={i} className="check">
              <strong><bdi>{g.name}</bdi></strong>
              <span>{g.held ? t.held : t.active}</span>
              <span>{t.owner} · <bdi>{g.owner}</bdi></span>
              <span>{t.outcome} · <bdi>{g.outcome}</bdi></span>
              <small>{t.dailyTasks} {g.tasks}/{g.limit} · {t.expires} {stamp(g.expiresAt)}</small>
              {g.recent.map(item => <span key={item.todoId} data-goal-grade={item.grade}>
                {t.goalRoles[item.workKind]} · {t.goalRun} <bdi>#{item.run}</bdi> · {t.goalTask} <bdi>#{item.todoId}</bdi>
                {" · "}{t[item.grade]}
                {item.verificationId && <> · {t.result} <bdi>#{item.verificationId}</bdi></>}
                {item.revision && <> · {revision(item.revision)}</>}
              </span>)}
              {g.needsReview && <strong>{t.goalReview}</strong>}
            </div>)}
          </section>}
          {p.changes.length > 0 && <section className="card secondary"><div className="cardHead"><h2>{t.changes}</h2></div>
            {p.changes.map(c => <div className="check" key={c.id + c.role}><bdi>#{c.id} · {t[c.role]} · {t[c.state]}</bdi>
              {c.revision && revision(c.revision)}{c.verificationId && <small>{t.result} #{c.verificationId}</small>}</div>)}</section>}
          {p.deploy && <section className="card secondary">
            <div className="cardHead"><h2>{t.deploy}</h2>{revision(p.deploy.revision)}</div>
            <div className="check">
              <strong>{t[p.deploy.state]}</strong>
              <span>{p.deploy.pinned ? t.pinned : t.notPinned}</span>
              {!p.deploy.sameRevision && <span>{t.changed}</span>}
              <small>{p.deploy.verificationId ? t.result + " #" + p.deploy.verificationId : t.checkUnavailable}</small>
            </div>
          </section>}
          {view.companion && <div className="devices">
            <button id="pair" disabled={busy} onClick={() => void act("companion/code", { project: p.name })}><Smartphone/>{t.pair}</button>
            <button id="revoke" disabled={busy} onClick={() => void act("companion/revoke", {})}>{t.revoke}</button>
            {pair && <div className="code" role="status"><span>{t.code}</span><code dir="ltr" id="pair-code">{pair.code}</code>
              <small>{t.expires} {time(pair.expiresAt)}</small><button onClick={() => setPair(undefined)} aria-label={t.dismiss}><X/></button></div>}
          </div>}
        </> : failedTarget ? <>
          <p role="alert">{t.unavailable}</p>
          <button type="button" className="refresh" onClick={() => void load(failedTarget)}><RefreshCw/>{t.refresh}</button>
        </> : <p role="status">{view ? t.empty : t.loading}</p>}
      </main>
    </div>
  </>;
}

createRoot(document.getElementById("workspace")!).render(<Workspace/>);
