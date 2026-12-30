import { deliverySpecialistFor } from "../../src/engine/delivery-specialists";
import type { TaskDelivery } from "../../src/engine/delivery-status";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, Layers3, Plus, X } from "lucide-react";
import {
  PORTFOLIO_LIMITS as limits,
  type PortfolioCommand, type PortfolioItem, type PortfolioNext, type PortfolioReport, type PortfolioRoadmap,
  type PortfolioRow, type PortfolioTask, type PortfolioView,
} from "../../src/engine/workspace-portfolio-types";
import type { WorkspaceProject } from "../../src/engine/workspace";
import { editTitle, number, RoadmapForm, type RoadmapEdit } from "./portfolio-editor";
import { lang, t } from "./locale";

const labels = t.portfolio;
const utcDay = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeZone: "UTC" });
const utcTime = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const utcDayText = (date: string) => utcDay.format(new Date(date + "T00:00:00Z"));
const reviewHref = (project: string) => "/#project-review=" + encodeURIComponent(project);

export type PortfolioOutcome = "saved" | "conflict" | "invalid" | "tooLarge" | "error";
type Feedback = PortfolioOutcome | "delegated";
type Modal = { row: PortfolioRow } & (
  | { kind: "edit"; edit: RoadmapEdit }
  | { kind: "delegate"; task: PortfolioTask; item: PortfolioItem }
);
type Props = {
  portfolio: PortfolioView;
  projects: WorkspaceProject[];
  projectName: string;
  busy: boolean;
  stale: boolean;
  selectProject: (name: string, focus?: boolean) => void;
  refresh: () => void;
  act: (command: PortfolioCommand) => Promise<PortfolioOutcome | undefined>;
};

function Risk({ risk, childrenOnly = false }: { risk: PortfolioNext["risk"]; childrenOnly?: boolean }) {
  return risk !== "none" && <span className="portfolio-chip" data-risk={risk}>
    {childrenOnly ? labels.childRisk[risk] : labels.risk[risk]}
  </span>;
}

function Day({ value }: { value: string }) {
  return <time dateTime={value}><bdi>{utcDayText(value)}</bdi></time>;
}

function At({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()}><bdi>{utcTime.format(value)}</bdi></time>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function NextOwner({ next, task }: { next: PortfolioNext; task?: PortfolioTask }) {
  if (task && next.owner === "assignee") return <bdi>{task.owner}</bdi>;
  if (task && next.owner === "specialist") return labels.kind[task.workKind];
  return labels.actor[next.owner];
}

const reportColumns = [
  ["verified", labels.verifiedCount], ["failed", labels.failedCount], ["unverified", labels.unverifiedCount],
  ["blocked", labels.blockedCount], ["atRisk", labels.atRisk],
] as const;

function Report({ title, report, select }: { title: string; report: PortfolioReport; select: (project: string) => void }) {
  const count = (metric: typeof reportColumns[number][0]) =>
    number.format(report.rows.reduce((total, row) => total + row[metric], 0));
  return <section className="portfolio-report">
    <h3>{title}</h3>
    <div className="portfolio-report-time" aria-label={labels.period}>
      <At value={report.since}/>
      <span aria-hidden="true">–</span>
      <At value={report.at}/>
      <span dir="ltr">UTC</span>
    </div>
    {report.rows.length ? <>
      <dl className="portfolio-totals">{reportColumns.map(([metric, label]) =>
        <Fact label={label} key={metric}>{count(metric)}</Fact>)}</dl>
      <details className="portfolio-breakdown">
        <summary>{labels.viewReport}</summary>
        <ul className="portfolio-report-projects">
          {report.rows.map(row => <li key={row.project}>
            <button className="portfolio-button" type="button" onClick={() => select(row.project)}><bdi>{row.project}</bdi></button>
            <dl className="portfolio-totals">{reportColumns.map(([metric, label]) =>
              <Fact label={label} key={metric}>{number.format(row[metric])}</Fact>)}</dl>
          </li>)}
        </ul>
      </details>
    </> : <p>{labels.noReport}</p>}
  </section>;
}

function Progress({ items }: { items: PortfolioItem[] }) {
  const verified = items.filter(item => item.state === "verified").length;
  const blocked = items.filter(item => item.state === "blocked").length;
  return <span className="portfolio-progress">{labels.progress} <bdi>{number.format(verified)} / {number.format(items.length)}</bdi>
    {blocked > 0 && <> · {labels.blockedCount} <bdi>{number.format(blocked)}</bdi></>}
  </span>;
}

function DeliveryFacts({ delivery }: { delivery: TaskDelivery }) {
  const d = labels.delivery;
  return <section aria-label={d.label} data-task-delivery>
    <dl className="portfolio-facts">
      <Fact label={d.local}>{d.state[delivery.local]}</Fact>
      <Fact label={d.pull}>{d.state[delivery.pull]}{delivery.pullNumber && <> <bdi>#{number.format(delivery.pullNumber)}</bdi></>}</Fact>
      <Fact label={d.feedback}>{d.state[delivery.feedback]}</Fact>
      <Fact label={d.ci}>{d.state[delivery.ci]}</Fact>
      {delivery.mergeSha && <Fact label={d.mergeProof}>{d.state[delivery.mergeProof]} <code dir="ltr">{delivery.mergeSha}</code></Fact>}
      <Fact label={d.release}>{d.state[delivery.release]}{delivery.releaseSha && <> <code dir="ltr">{delivery.releaseSha}</code></>}</Fact>
      {delivery.digests?.map(digest => <Fact key={digest} label={d.digest}><code dir="ltr">{digest}</code></Fact>)}
      <Fact label={d.health}>{d.state[delivery.health]}</Fact>
      <Fact label={d.behavior}>{d.state[delivery.behavior]}</Fact>
      <Fact label={d.next}>{d.check[delivery.next]}</Fact>
    </dl>
  </section>;
}

function TaskScope({ task, item, tasks }: { task: PortfolioTask; item: PortfolioItem; tasks: PortfolioTask[] }) {
  return <>
    <dl className="portfolio-facts">
      <Fact label={labels.owner}><bdi>{task.owner}</bdi></Fact>
      <Fact label={labels.kindLabel}>{labels.kind[task.workKind]}</Fact>
      <Fact label={labels.specialistLabel}>{labels.specialist[task.specialist ?? deliverySpecialistFor(task.workKind)]}</Fact>
      {task.requestedSize && <Fact label={labels.requestedSize}>{labels.size[task.requestedSize]}</Fact>}
      <Fact label={labels.priorityLabel}>{labels.priority[task.priority]}</Fact>
      {task.due && <Fact label={labels.deadline}><Day value={task.due}/></Fact>}
      {item.due && item.due !== task.due && <Fact label={labels.effectiveDeadline}><Day value={item.due}/></Fact>}
      {item.action !== "none" && <>
        <Fact label={labels.next}>{labels.action[item.action]}</Fact>
        <Fact label={labels.nextOwner}><NextOwner next={item} task={task}/></Fact>
      </>}
      {item.followUpAt !== undefined && <Fact label={labels.followUp}>
        <At value={item.followUpAt}/> <bdi dir="ltr">UTC</bdi>
      </Fact>}
      {item.todoId !== undefined && <Fact label={labels.taskReceipt}><bdi>#{number.format(item.todoId)}</bdi></Fact>}
      {item.planId !== undefined && <Fact label={labels.linkedPlan}>
        <bdi>#{number.format(item.planId)}</bdi>{item.planState && <> · {labels.planState[item.planState]}</>}
      </Fact>}
      {item.verificationId !== undefined && <Fact label={t.result}><bdi>#{number.format(item.verificationId)}</bdi></Fact>}
      {item.checkedRevision && <Fact label={labels.confirmedRevision}><code dir="ltr">{item.checkedRevision}</code></Fact>}
    </dl>
    {item.delivery && <DeliveryFacts delivery={item.delivery}/>}
    {task.dependsOn.length > 0 && <div className="portfolio-task-list">
      <strong>{labels.dependencies}</strong>
      <ul>{task.dependsOn.map(id => <li key={id}><bdi>{tasks.find(dependency => dependency.id === id)?.title ?? t.missing}</bdi></li>)}</ul>
    </div>}
    <div className="portfolio-task-list">
      <strong>{labels.criteria}</strong>
      <ul>{task.criteria.map((criterion, index) => <li key={index}><bdi>{criterion}</bdi></li>)}</ul>
    </div>
  </>;
}

function Roadmap({ row, disabled, open }: { row: PortfolioRow; disabled: boolean; open: (modal: Modal) => void }) {
  const { roadmap } = row;
  const itemById = new Map(row.items.map(item => [item.taskId, item]));
  const edit = (value: RoadmapEdit) => open({ kind: "edit", row, edit: value });
  return <section className="portfolio-roadmap" aria-label={labels.roadmap}>
    <div className="portfolio-heading">
      <h4>{labels.roadmap}</h4>
      <button type="button" className="portfolio-button" disabled={disabled || roadmap.milestones.length >= limits.milestones}
        onClick={() => edit({ kind: "milestone" })}><Plus/>{labels.addMilestone}</button>
    </div>
    {!roadmap.milestones.length && <p>{labels.noMilestones}</p>}
    {roadmap.milestones.map(milestone => {
      const epics = roadmap.epics.filter(epic => epic.milestoneId === milestone.id);
      const epicIds = new Set(epics.map(epic => epic.id));
      const milestoneItems = roadmap.tasks.filter(task => epicIds.has(task.epicId)).flatMap(task => itemById.get(task.id) ?? []);
      const risk = milestoneItems.some(item => item.risk === "overdue") ? "overdue" :
        milestoneItems.some(item => item.risk === "soon") ? "soon" : "none";
      return <section className="portfolio-milestone" key={milestone.id}>
        <div className="portfolio-heading">
          <div>
            <h5><bdi>{milestone.title}</bdi></h5>
            <div className="portfolio-meta">
              {milestone.release && <span>{labels.releaseTarget} <bdi>{milestone.release}</bdi></span>}
              {milestone.due && <span>{labels.deadline} <Day value={milestone.due}/></span>}
              <Progress items={milestoneItems}/><Risk risk={risk} childrenOnly/>
            </div>
          </div>
          <button type="button" className="portfolio-button" disabled={disabled}
            onClick={() => edit({ kind: "milestone", item: milestone })}>{labels.editMilestone}</button>
        </div>
        {epics.map(epic => {
          const tasks = roadmap.tasks.filter(task => task.epicId === epic.id);
          return <section className="portfolio-epic" key={epic.id}>
            <div className="portfolio-heading">
              <div><h6><bdi>{epic.title}</bdi></h6>
                <Progress items={tasks.flatMap(task => itemById.get(task.id) ?? [])}/></div>
              <button type="button" className="portfolio-button" disabled={disabled}
                onClick={() => edit({ kind: "epic", item: epic, milestoneId: milestone.id })}>{labels.editEpic}</button>
            </div>
            {!tasks.length && <p>{labels.noTasks}</p>}
            {tasks.map(task => {
              const item = itemById.get(task.id);
              if (!item) return null;
              const linked = item.todoId !== undefined || item.planId !== undefined;
              return <article key={task.id} className="portfolio-task" data-portfolio-task={task.id}>
                <details>
                  <summary>
                    <div className="portfolio-task-name">
                      <strong><bdi>{task.title}</bdi></strong>
                      <span className="portfolio-meta"><bdi>{task.owner}</bdi>{item.due && <Day value={item.due}/>}</span>
                    </div>
                    <span className="portfolio-chips"><span className="portfolio-chip" data-state={item.state}>{labels.state[item.state]}</span>
                      <Risk risk={item.risk}/></span>
                  </summary>
                  <TaskScope task={task} item={item} tasks={roadmap.tasks}/>
                </details>
                {item.reason && <small className="portfolio-reason">{labels.reason[item.reason]}</small>}
                {task.blocker && <div className="portfolio-reason"><bdi>{task.blocker}</bdi></div>}
                {linked && <small className="portfolio-reason">{labels.linkedContract}</small>}
                <div className="portfolio-task-actions">
                  {!linked && <button type="button" className="portfolio-button" disabled={disabled}
                    onClick={() => edit({ kind: "task", item: task, epicId: epic.id })}>{labels.editTask}</button>}
                  {item.canDelegate && !linked && <button type="button" className="portfolio-button" disabled={disabled}
                    onClick={() => open({ kind: "delegate", row, task, item })}>{labels.review}</button>}
                  {(item.action === "review" || item.planId !== undefined) &&
                    <a className="portfolio-button" href={reviewHref(row.project)}>{labels.reviewConsole}<ArrowUpRight/></a>}
                </div>
              </article>;
            })}
            <button type="button" className="portfolio-button" disabled={disabled || roadmap.tasks.length >= limits.tasks}
              onClick={() => edit({ kind: "task", epicId: epic.id })}><Plus/>{labels.addTask}</button>
          </section>;
        })}
        {!epics.length && <p>{labels.noEpics}</p>}
        <button type="button" className="portfolio-button" disabled={disabled || roadmap.epics.length >= limits.epics}
          onClick={() => edit({ kind: "epic", milestoneId: milestone.id })}><Plus/>{labels.addEpic}</button>
      </section>;
    })}
  </section>;
}

export function PortfolioPanel({ portfolio, projects, projectName, busy, stale, selectProject, refresh, act }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const [modalFeedback, setModalFeedback] = useState<PortfolioOutcome>();
  const [modal, setModal] = useState<Modal>();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  const row = projectName
    ? portfolio.rows.find(candidate => candidate.project === projectName)
    : portfolio.rows[0];
  const project = projects.find(candidate => candidate.name === row?.project);
  const nextTask = row?.roadmap.tasks.find(task => task.id === row.next.taskId);
  const nextItem = row?.items.find(item => item.taskId === row.next.taskId);
  const ready = row?.items.find(item => item.canDelegate && item.todoId === undefined && item.planId === undefined);
  const readyTask = row?.roadmap.tasks.find(task => task.id === ready?.taskId);
  const disabled = busy || stale || feedback === "error";
  const modalRow = portfolio.rows.find(candidate => candidate.project === modal?.row.project);
  const changed = modal && (modalRow?.revision !== modal.row.revision || modalRow.stamp !== modal.row.stamp);
  const frozen = stale || changed || modalFeedback === "conflict" || modalFeedback === "error";

  useLayoutEffect(() => {
    if (modal && !dialog.current?.open) dialog.current?.showModal();
  }, [modal]);

  const select = (name: string) => {
    selectProject(name, false);
    if (feedback !== "error") setFeedback(undefined);
    requestAnimationFrame(() => {
      title.current?.focus({ preventScroll: true });
      title.current?.scrollIntoView({ block: "nearest" });
    });
  };
  const open = (next: Modal) => {
    selectProject(next.row.project, false);
    setFeedback(undefined);
    setModalFeedback(undefined);
    setModal(next);
  };
  const submit = async (command: { kind: "save"; roadmap: PortfolioRoadmap } | { kind: "delegate"; taskId: string }) => {
    if (!modal || busy || frozen) return;
    const { project, stamp, revision } = modal.row;
    setModalFeedback(undefined);
    const outcome = await act({ ...command, project, stamp, revision, environment: "dev" });
    if (outcome === "saved") {
      setFeedback(command.kind === "delegate" ? "delegated" : "saved");
      dialog.current?.close();
    } else if (outcome) {
      setModalFeedback(outcome);
      if (outcome === "error") setFeedback(outcome);
    }
  };

  return <section className="portfolio" aria-labelledby="portfolio-toggle">
    <h2><button ref={toggle} type="button" id="portfolio-toggle" aria-expanded={expanded} aria-controls="portfolio-content"
      onClick={() => setExpanded(!expanded)}><Layers3/>{labels.title}<ChevronDown className="portfolio-chevron"/></button></h2>
    <div id="portfolio-content" hidden={!expanded}>
      {expanded && <>
        {portfolio.partial && <p className="portfolio-message">{labels.partial}</p>}
        {(stale || feedback) && <div className="portfolio-message" role="status" data-portfolio-feedback={feedback}>
          {stale ? t.activity.stale : feedback && labels[feedback]}
          {(stale || feedback === "error") && <button className="portfolio-button" type="button" disabled={busy}
            onClick={() => { setFeedback(undefined); refresh(); }}>{t.refresh}</button>}
        </div>}
        <div className="portfolio-reports">
          <Report title={labels.daily} report={portfolio.daily} select={select}/>
          <Report title={labels.weekly} report={portfolio.weekly} select={select}/>
        </div>
        <div className="portfolio-layout">
          <section aria-label={labels.ranking} className="portfolio-ranking">
            <h3>{labels.ranking}</h3>
            {!portfolio.rows.length && <p>{labels.empty}</p>}
            <ol>
              {portfolio.rows.map(candidate => <li key={candidate.project}>
                <button type="button" className="portfolio-project" aria-pressed={candidate === row}
                  data-portfolio-project={candidate.project} onClick={() => select(candidate.project)}>
                  <strong><bdi>{candidate.project}</bdi></strong>
                  <span className="portfolio-ranking-action">{labels.action[candidate.next.action]}</span>
                  <Risk risk={candidate.next.risk}/>
                </button>
              </li>)}
            </ol>
          </section>
          {!row && projectName && <p className="portfolio-message" role="status" data-portfolio-unavailable>
            <bdi>{projectName}</bdi> · {labels.projectUnavailable}
          </p>}
          {row && <section className="portfolio-detail" aria-labelledby="portfolio-project-title">
            <div className="portfolio-heading">
              <h3 id="portfolio-project-title" tabIndex={-1} ref={title}><bdi>{row.project}</bdi></h3>
              {project && <button className="portfolio-button" type="button" onClick={() => selectProject(row.project)}>
                {labels.projectDetails}<ArrowUpRight/>
              </button>}
            </div>
            <dl className="portfolio-facts">
              <Fact label={labels.stageLabel}>{labels.stage[row.roadmap.stage]}</Fact>
              <Fact label={labels.healthLabel}>{labels.health[project?.health ?? "unknown"]}</Fact>
            </dl>
            <button type="button" className="portfolio-button" disabled={disabled}
              onClick={() => open({ kind: "edit", row, edit: { kind: "stage" } })}>{labels.editStage}</button>
            <section className="portfolio-next">
              <div className="portfolio-heading"><h4>{labels.next}</h4><Risk risk={row.next.risk}/></div>
              <strong>{labels.action[row.next.action]}{nextTask && <> · <bdi>{nextTask.title}</bdi></>}</strong>
              {row.next.reason && <small>{labels.reason[row.next.reason]}</small>}
              {nextTask?.blocker && <small><bdi>{nextTask.blocker}</bdi></small>}
              <dl className="portfolio-facts">
                {row.next.owner !== "none" && <Fact label={labels.nextOwner}><NextOwner next={row.next} task={nextTask}/></Fact>}
                {row.next.due && <Fact label={labels.effectiveDeadline}><Day value={row.next.due}/></Fact>}
                {nextItem?.followUpAt !== undefined && <Fact label={labels.followUp}>
                  <At value={nextItem.followUpAt}/> <bdi dir="ltr">UTC</bdi>
                </Fact>}
              </dl>
              {row.next.action === "review" && <a className="portfolio-button" href={reviewHref(row.project)}>{labels.reviewConsole}<ArrowUpRight/></a>}
            </section>
            {ready && readyTask && <section className="portfolio-ready">
              <div><h4>{labels.readyWork}</h4><strong><bdi>{readyTask.title}</bdi></strong>
                <small>{labels.kind[readyTask.workKind]}</small></div>
              <button type="button" className="portfolio-button portfolio-primary" disabled={disabled}
                onClick={() => open({ kind: "delegate", row, task: readyTask, item: ready })}>{labels.review}</button>
            </section>}
            <Roadmap row={row} open={open} disabled={disabled}/>
          </section>}
        </div>
      </>}
    </div>
    {modal && <dialog className="portfolio-dialog" ref={dialog} aria-labelledby="portfolio-dialog-title"
      onCancel={event => { if (busy) event.preventDefault(); }}
      onClose={() => {
        setModal(undefined);
        if (document.activeElement === document.body) (title.current ?? toggle.current)?.focus({ preventScroll: true });
      }}>
      <div className="portfolio-dialog-head">
        <div><h3 id="portfolio-dialog-title">{modal.kind === "edit" ? editTitle(modal.edit) : labels.review}</h3>
          <small><bdi>{modal.row.project}</bdi> · {t.dev}</small></div>
        <button type="button" className="portfolio-button" aria-label={labels.close} disabled={busy}
          onClick={() => dialog.current?.close()}><X/></button>
      </div>
      {(modalFeedback || changed || stale) && <p className="portfolio-message" role="alert" data-portfolio-modal-feedback={modalFeedback}>
        {modalFeedback ? labels[modalFeedback] : changed ? labels.conflict : t.activity.stale}
      </p>}
      {modal.kind === "edit" ? <RoadmapForm edit={modal.edit} roadmap={modal.row.roadmap} busy={busy} frozen={!!frozen}
        save={roadmap => void submit({ kind: "save", roadmap })} close={() => dialog.current?.close()}/> : <>
        <div className="portfolio-dialog-body">
          <p>{labels.delegateHelp}</p>
          <h4><bdi>{modal.task.title}</bdi></h4>
          <TaskScope item={modal.item} task={modal.task} tasks={modal.row.roadmap.tasks}/>
        </div>
        <div className="portfolio-dialog-actions">
          <button type="button" className="portfolio-button" disabled={busy} onClick={() => dialog.current?.close()}>{labels.cancel}</button>
          <button type="button" className="portfolio-button portfolio-primary" disabled={busy || frozen}
            onClick={() => void submit({ kind: "delegate", taskId: modal.task.id })}>{labels.confirmDelegate}</button>
        </div>
      </>}
    </dialog>}
  </section>;
}
