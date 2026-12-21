import { useState } from "react";
import { Activity, ArrowUpRight, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CirclePause, SquarePen,
  CircleX, Clock3, FilePenLine, FileSearch, History, ListTodo, MessageCircleQuestion, RefreshCw, Rows3, Terminal, Users } from "lucide-react";
import type { WorkspaceProject as Project } from "../../src/engine/workspace";
import type { WorkspaceTask } from "../../src/engine/workspace-activity";
import { lang, stamp, t, time } from "./locale";

const a = t.activity;
const filters = { active: Activity, needs: MessageCircleQuestion, queued: ListTodo };
const operations = { command: Terminal, read: FileSearch, edit: FilePenLine, search: FileSearch,
  agent: Users, approval: MessageCircleQuestion, decision: MessageCircleQuestion };
export type Filter = keyof typeof filters;
type Category = Filter | "recent";
const count = new Intl.NumberFormat(lang);
const relative = new Intl.RelativeTimeFormat(lang, { style: "short" });

function age(at: number, now: number) {
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 10) return a.recently;
  const [scale, unit] = abs < 60 ? [1, "second"] as const : abs < 3600 ? [60, "minute"] as const :
    abs < 86400 ? [3600, "hour"] as const : [86400, "day"] as const;
  return relative.format(Math.trunc(seconds / scale), unit);
}

const latest = (p: Project) => p.activity.lastActivityAt ?? p.activity.startedAt ??
  Math.max(p.activity.tasks[0]?.since ?? 0, p.verification?.endedAt ?? 0, p.lastOrderAt ?? 0, p.recent[0]?.endedAt ?? 0);
const failed = (p: Project) => p.failed > 0 || p.health === "down" || p.verification?.result === "fail";
const needs = (p: Project) => p.activity.needsInput || p.needs > 0 || !!p.decisions.length ||
  failed(p) || p.health === "attention" || p.verification?.result === "blocked";
const attentionRank = (p: Project) => p.decisions.length || p.consoleDecisionAt ? 0 : p.activity.needsInput ? 1 : p.needs ? 2 : 3;

export function overview(projects: Project[], filter?: Filter) {
  const recent = [...projects].sort((x, y) => latest(y) - latest(x));
  const groups = {
    active: recent.filter(p => p.activity.active),
    needs: recent.filter(needs).sort((x, y) => attentionRank(x) - attentionRank(y)),
    queued: recent.filter(p => p.queued > 0 || p.activity.tasks.some(j => j.status === "retry")),
    recent,
  };
  const category: Category = filter ?? (groups.active.length ? "active" : groups.needs.length ? "needs"
    : groups.queued.length ? "queued" : "recent");
  const rows = groups[category];
  // When work has settled, a lone decision need not hide the last
  // projects the operator used. Keep explicit filters exact.
  const suggestions = filter || groups.active.length || category === "recent" || rows.length >= 3 ? []
    : recent.filter(p => !rows.includes(p) && !groups.queued.includes(p) && p.recent.length > 0).slice(0, 3 - rows.length);
  return { category, groups, rows, suggestions };
}

type Overview = ReturnType<typeof overview>;
export function Filters({ model, choose }: { model: Overview; choose: (key: Filter) => void }) {
  return <div className="overview" id="overview">
    <h2 tabIndex={-1}>{a.title}</h2>
    <div className="filters" role="group" aria-label={a.title}>
      {(Object.keys(filters) as Filter[]).map(key => {
        const Icon = filters[key], n = model.groups[key].length;
        return <button key={key} type="button" aria-pressed={model.category === key} aria-controls="activity-list"
          data-filter={key} data-count={n} onClick={() => choose(key)}>
          <strong>{count.format(n)}</strong><Icon aria-hidden="true"/><span>{a[key]}</span>
        </button>;
      })}
    </div>
  </div>;
}

function initials(name: string) {
  const parts = name.split(/[-._]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? name[0] ?? "") + (parts[1]?.[0] ?? parts[0]?.[1] ?? "")).toUpperCase();
}

function Mark({ p }: { p: Project }) {
  const color = Array.from(p.name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 6, 0);
  return <span aria-hidden="true" className={"mark tone-" + color} dir="ltr">{initials(p.name)}</span>;
}

export function ProjectSignal({ p }: { p: Project }) {
  if (p.activity.active) return <span className="signal" role="img" aria-label={a.state[p.activity.state]}/>;
  if (p.activity.needsInput || p.decisions.length) return <MessageCircleQuestion className="amber" aria-label={a.needs}/>;
  if (p.queued) return <span className="rail-count"><span className="sr">{t.queued} </span>{count.format(p.queued)}</span>;
  if (failed(p)) return <CircleX className="red" aria-label={t.failed}/>;
  if (needs(p)) return <MessageCircleQuestion className="amber" aria-label={t.needs}/>;
  if (p.verification?.result === "pass") return <CircleCheck className="green" aria-label={t.passed}/>;
  return <CircleDashed aria-label={a.state[p.activity.state]}/>;
}

export function State({ p, category }: { p: Project; category?: Category }) {
  let label = a.state[p.activity.state];
  let tone = p.activity.active ? "verified" : "idle";
  if (category === "queued") {
    const paused = p.activity.tasks.some(x => x.hold === "paused");
    tone = paused ? "needs" : "in-queue";
    label = paused ? a.state.paused : p.queued ? t.queued : a.state.retry;
  } else if (p.activity.state === "wedged") tone = "failed";
  else if (category === "needs" || (!p.activity.active && needs(p))) {
    tone = "needs";
    if (p.decisions.length || p.consoleDecisionAt) label = a.state["awaiting-operator"];
    else if (p.activity.needsInput) label = a.state["awaiting-operator"];
    else if (failed(p)) { label = t.failed; tone = "failed"; }
    else label = t.needs;
  } else if (p.activity.state === "paused") tone = "needs";
  else if (p.queued && !p.activity.active) tone = "in-queue";
  else if (p.activity.state === "idle" && p.verification?.result === "pass") { tone = "verified"; label = t.verified; }
  return <span className={"status " + tone}><i/>{label}</span>;
}

function JobName({ job }: { job: WorkspaceTask }) {
  return <><bdi dir="ltr">#{job.id}</bdi> · {a.kind[job.kind]}</>;
}

function Subtitle({ p, category, now }: { p: Project; category: Category; now: number }) {
  const { tasks, lastActivityAt, worker } = p.activity;
  const running = tasks.find(j => j.status === "running");
  if (category === "queued") {
    const next = tasks.find(j => j.status === "queued" || j.status === "retry");
    if (!next) return <>{a.hasQueued} · {count.format(p.queued)}</>;
    if (next.hold) return <><bdi dir="ltr">#{next.id}</bdi> · {a.hold[next.hold]}</>;
    if (next.status === "retry") return <><bdi dir="ltr">#{next.id}</bdi> · {a.retry}</>;
    return <><JobName job={next}/>{p.queued > 1 && <> · <bdi>+{count.format(p.queued - 1)}</bdi></>}</>;
  }
  if (category === "needs") {
    if (p.decisions.length) return <>{t.waiting} · {age(p.decisions[0]!.createdAt, now)}</>;
    if (p.consoleDecisionAt) return <>{t.waiting} · {age(p.consoleDecisionAt, now)}</>;
    if (p.activity.needsInput) return <>{a.review}</>;
    if (p.failed) return <>{a.checksFailed} · {count.format(p.failed)}</>;
    return <>{a.review}</>;
  }
  if (category === "recent") {
    const last = p.recent[0];
    return <>{last && last.endedAt === latest(p) && <>{a.outcome[last.status]} · </>}
      {latest(p) ? age(latest(p), now) : p.product ?? t.projects}</>;
  }
  return <>{running ? <JobName job={running}/> : worker ? <bdi>{a.worker[worker]}</bdi> : a.direct}
    {lastActivityAt && <> · {age(lastActivityAt, now)}</>}</>;
}

type ListProps = {
  model: Overview; now: number; project?: string; select: (name: string) => void;
  busy: boolean; refresh: () => void; reset: () => void; stale: boolean;
};
export function ProjectActivity({ model, now, project, select, busy, refresh, reset, stale }: ListProps) {
  const { category, rows } = model;
  const [showAll, setShowAll] = useState(false);
  const preview = 4;
  const row = (p: Project, group: Category) => (
    <button type="button" className="activity-row" key={p.name} data-activity-project={p.name}
      aria-current={p.name === project ? "true" : undefined} onClick={() => select(p.name)}>
      <Mark p={p}/>
      <span className="row-label"><bdi title={p.name}>{p.name}</bdi><small><Subtitle p={p} category={group} now={now}/></small></span>
      <State p={p} category={group}/><ChevronRight className="go"/>
    </button>
  );
  return <section className="activity-list" id="activity-list" aria-labelledby="activity-title">
    <div className="list-head">
      <h2 id="activity-title">{a.list[category]}</h2>
      <small title={stamp(now)}>{a.refreshAt} <time dateTime={new Date(now).toISOString()}>{time(now)}</time></small>
      <button className="refresh" disabled={busy} aria-label={t.refresh} title={t.refresh} onClick={refresh}><RefreshCw/></button>
    </div>
    {stale && <p className="sync-error" role="alert">{a.stale}</p>}
    {rows.slice(0, showAll ? rows.length : preview).map(p => row(p,category))}
    {model.suggestions.length > 0 && <div className="recent-projects">
      <h2><History/>{a.list.recent}</h2>
      {model.suggestions.map(p => row(p,"recent"))}
    </div>}
    {!rows.length && category !== "recent" && <>
      <p className="all-clear"><CircleCheck/>{a.empty[category]}</p>
      <button type="button" className="expand-list" data-reset-filter onClick={reset}>{a.reset}</button>
    </>}
    {rows.length > preview && <button className="expand-list" type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
      {showAll ? a.showLess : a.showAll + " (" + count.format(rows.length) + ")"}<ChevronDown/></button>}
  </section>;
}

export function RecentRuns({ p }: { p: Project }) {
  if (!p.recent.length) return null;
  return <section className="card recent-runs">
    <div className="cardHead"><h2><History/>{a.recentTitle}</h2></div>
    {p.recent.map((run, i) => <div key={i} className="job" data-run-status={run.status}>
      {run.status === "done" ? <CircleCheck/> : run.status === "failed" ? <CircleX/> : <CirclePause/>}
      <span><strong>
        {run.todoId && <><bdi dir="ltr">#{run.todoId}</bdi> · </>}{run.kind ? a.kind[run.kind] : a.direct}
      </strong>
      <small><time dateTime={new Date(run.endedAt).toISOString()}>{stamp(run.endedAt)}</time></small></span>
      <b>{a.outcome[run.status]}</b>
    </div>)}
  </section>;
}

export function WorkDetails({ p, now }: { p: Project; now: number }) {
  const { tasks, total, lastActivityAt, startedAt, background, worker, operation } = p.activity;
  const Icon = operation ? operations[operation.kind] : undefined;
  const target = encodeURIComponent(p.name);
  return <>
    {p.consoleDecisionAt !== undefined && <a className="decision console-decision" data-review-project href={"/#project-review=" + target}>
      <span><MessageCircleQuestion/>{t.waiting}<time title={stamp(p.consoleDecisionAt)}
        dateTime={new Date(p.consoleDecisionAt).toISOString()}>{age(p.consoleDecisionAt, now)}</time></span>
      <b>{a.review}<ArrowUpRight/></b>
    </a>}
    {operation && Icon && <div className="operation" data-operation={operation.kind}>
      <Icon/><strong>{a.operation[operation.kind]}</strong>
      {worker && <bdi>{a.worker[worker]}</bdi>}
      <time title={stamp(operation.since)}>{a.since} {time(operation.since)}</time>
    </div>}
    <div className="shortcuts">
      {p.canCompose && <a data-compose-project href={"/#task=" + target}><SquarePen/>{a.compose}</a>}
      <a data-console href={"/#project=" + target}>{p.canCompose ? t.console : a.projectLink}<ArrowUpRight/></a>
      <a href={"/#project-history=" + target}><History/>{a.history}</a>
    </div>
    {(lastActivityAt || startedAt || background > 0 || p.lastOrderAt) && <div className="timing">
      {lastActivityAt ? <span><Activity/>{a.activity} <time title={stamp(lastActivityAt)}>{age(lastActivityAt, now)}</time></span> :
        p.lastOrderAt && <span><History/>{a.lastOrder} <time title={stamp(p.lastOrderAt)}>{age(p.lastOrderAt, now)}</time></span>}
      {startedAt && <span><Clock3/>{a.started} <time title={stamp(startedAt)}>{age(startedAt, now)}</time></span>}
      {background > 0 && <span><Rows3/>{a.background} · {count.format(background)}</span>}
    </div>}
    {total > 0 && <section className="card jobs">
      <div className="cardHead"><h2><ListTodo/>{a.work}</h2><span className="hash">{count.format(total)}</span></div>
      {tasks.map(job => {
        const Icon = job.status === "running" ? Activity : job.hold === "paused" ? CirclePause :
          job.status === "waiting" || job.status === "awaiting-acceptance" ? MessageCircleQuestion : Clock3;
        return <div className="job" key={job.id} data-task={job.id}>
          <Icon aria-hidden="true"/>
          <span><strong><JobName job={job}/></strong>
            <small>{job.hold ? a.hold[job.hold] : a.state[job.status]}</small></span>
          <time title={stamp(job.since)}>{job.retryAt && job.retryAt > now ?
            a.nextRetry + " " + age(job.retryAt, now) : (job.status === "running" ? a.activeTime + " " : "") + age(job.since, now)}</time>
        </div>;
      })}
      {total > tasks.length && <a className="more" href={"/#project=" + target}>{a.pending}<ArrowUpRight/></a>}
    </section>}
    {!total && !p.activity.active && !p.lastOrderAt && !p.verification && !needs(p) && <p>{a.emptyProject}</p>}
  </>;
}
