import { useState, type FormEvent } from "react";
import { deliverySpecialistsFor, type DeliverySpecialist } from "../../src/engine/delivery-specialists";
import { ORDER_SIZES } from "../../src/engine/order-size";
import { WORK_KINDS } from "../../src/engine/verdict";
import {
  PORTFOLIO_LIMITS as limits,
  type PortfolioEpic, type PortfolioMilestone, type PortfolioRoadmap, type PortfolioTask,
} from "../../src/engine/workspace-portfolio-types";
import { lang, t } from "./locale";

const labels = t.portfolio;
export const number = new Intl.NumberFormat(lang);
export type RoadmapEdit =
  | { kind: "stage" }
  | { kind: "milestone"; item?: PortfolioMilestone }
  | { kind: "epic"; item?: PortfolioEpic; milestoneId: string }
  | { kind: "task"; item?: PortfolioTask; epicId: string };

export function editTitle(edit: RoadmapEdit) {
  switch (edit.kind) {
    case "stage": return labels.editStage;
    case "milestone": return edit.item ? labels.editMilestone : labels.addMilestone;
    case "epic": return edit.item ? labels.editEpic : labels.addEpic;
    case "task": return edit.item ? labels.editTask : labels.addTask;
  }
}

function replace<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(row => row.id === item.id) ? items.map(row => row.id === item.id ? item : row) : [...items, item];
}

export function RoadmapForm({ edit, roadmap, busy, frozen, save, close }: {
  edit: RoadmapEdit;
  roadmap: PortfolioRoadmap;
  busy: boolean;
  frozen: boolean;
  save: (roadmap: PortfolioRoadmap) => void;
  close: () => void;
}) {
  const item = edit.kind === "stage" ? undefined : edit.item;
  const [id] = useState(() => item?.id ?? crypto.randomUUID());
  const task = edit.kind === "task" ? edit.item : undefined;
  const [criteria, setCriteria] = useState(() =>
    (task?.criteria ?? [""]).map(text => ({ id: crypto.randomUUID(), text })));
  const [kind, setKind] = useState<PortfolioTask["workKind"]>(task?.workKind ?? WORK_KINDS[0]);
  const [specialist, setSpecialist] = useState<DeliverySpecialist | "">(task?.specialist ?? "");
  const roles = deliverySpecialistsFor(kind);
  const [dependencies, setDependencies] = useState(task?.dependsOn ?? []);
  const [removing, setRemoving] = useState(false);
  const referenced = item && (
    roadmap.epics.some(epic => epic.milestoneId === item.id) ||
    roadmap.tasks.some(task => task.epicId === item.id || task.dependsOn.includes(item.id))
  );
  const excluded = new Set([id]);
  // Anything depending on this task, directly or indirectly, would form a cycle.
  const collectDependents = (taskId: string) => {
    for (const candidate of roadmap.tasks) {
      if (candidate.dependsOn.includes(taskId) && !excluded.has(candidate.id)) {
        excluded.add(candidate.id);
        collectDependents(candidate.id);
      }
    }
  };
  if (edit.kind === "task") collectDependents(id);
  const candidates = roadmap.tasks.filter(task => !excluded.has(task.id));

  const remove = () => {
    if (!item || referenced) return;
    save({
      ...roadmap,
      milestones: roadmap.milestones.filter(row => row.id !== id || edit.kind !== "milestone"),
      epics: roadmap.epics.filter(row => row.id !== id || edit.kind !== "epic"),
      tasks: roadmap.tasks.filter(row => row.id !== id || edit.kind !== "task"),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || frozen) return;
    if (removing) { remove(); return; }
    const form = new FormData(event.currentTarget);
    const value = (name: string) => String(form.get(name) ?? "").trim();
    const optional = (name: string) => value(name) || undefined;
    const title = value("title");
    switch (edit.kind) {
      case "stage":
        save({ ...roadmap, stage: value("stage") as PortfolioRoadmap["stage"] });
        break;
      case "milestone": {
        const milestones = roadmap.milestones.filter(row => row.id !== id);
        milestones.splice(Number(value("position")), 0, { id, title, due: optional("due"), release: optional("release") });
        save({ ...roadmap, milestones });
        break;
      }
      case "epic":
        save({ ...roadmap, epics: replace(roadmap.epics, { id, title, milestoneId: value("milestone") }) });
        break;
      case "task":
        save({ ...roadmap, tasks: replace(roadmap.tasks, {
          id, title, epicId: value("epic"), owner: value("owner"),
          workKind: kind, priority: value("priority") as PortfolioTask["priority"],
          ...(specialist ? { specialist } : {}),
          ...(optional("requestedSize") ? { requestedSize: value("requestedSize") as PortfolioTask["requestedSize"] } : {}),
          due: optional("due"), blocker: optional("blocker"), dependsOn: dependencies,
          criteria: criteria.map(criterion => criterion.text.trim()),
        }) });
        break;
    }
  };

  return <form onSubmit={submit}>
    {removing ? <div className="portfolio-dialog-body"><p>{labels.removeConfirm}</p><strong dir="auto">{item?.title}</strong></div> :
      <div className="portfolio-dialog-body"><fieldset disabled={busy} className="portfolio-fields">
        {edit.kind === "stage" ? <label>{labels.stageLabel}<select name="stage" defaultValue={roadmap.stage} required>
          {Object.entries(labels.stage).map(([stage, label]) => <option key={stage} value={stage}>{label}</option>)}
        </select></label> : <>
          <label className="portfolio-field-wide">
            {edit.kind === "milestone" ? labels.milestoneTitle : edit.kind === "epic" ? labels.epicTitle : labels.taskTitle}
            <input name="title" dir="auto" defaultValue={item?.title} maxLength={limits.title} pattern={/.*\S.*/.source} required/>
          </label>
          {edit.kind === "milestone" && <>
            <label>{labels.releaseTarget}<input name="release" dir="auto" defaultValue={edit.item?.release} maxLength={limits.release}/></label>
            <label>{labels.deadline}<input name="due" type="date" defaultValue={edit.item?.due}/></label>
            <label>{labels.position}<select name="position" defaultValue={edit.item ? roadmap.milestones.indexOf(edit.item) : roadmap.milestones.length}>
              {Array.from({ length: roadmap.milestones.length + (edit.item ? 0 : 1) }, (_, index) =>
                <option key={index} value={index}>{number.format(index + 1)}</option>)}
            </select></label>
          </>}
          {edit.kind === "epic" && <label>{labels.milestone}
            <select name="milestone" defaultValue={edit.milestoneId}>
              {roadmap.milestones.map(milestone => <option dir="auto" key={milestone.id} value={milestone.id}>{milestone.title}</option>)}
            </select>
          </label>}
          {edit.kind === "task" && <>
            <label>{labels.epic}<select name="epic" defaultValue={edit.epicId}>
              {roadmap.epics.map(epic => <option dir="auto" key={epic.id} value={epic.id}>{epic.title}</option>)}
            </select></label>
            <label>{labels.owner}<input name="owner" dir="auto" defaultValue={task?.owner}
              maxLength={limits.owner} pattern={/.*\S.*/.source} required/></label>
            <label>{labels.priorityLabel}<select name="priority" defaultValue={task?.priority ?? "normal"}>
              {Object.entries(labels.priority).map(([priority, label]) => <option key={priority} value={priority}>{label}</option>)}
            </select></label>
            <label>{labels.kindLabel}<select name="kind" value={kind} onChange={event => {
              const next = event.target.value as PortfolioTask["workKind"];
              setKind(next);
              if (specialist && !deliverySpecialistsFor(next).includes(specialist)) setSpecialist("");
            }}>
              {WORK_KINDS.map(kind => <option key={kind} value={kind}>{labels.kind[kind]}</option>)}
            </select></label>
            <label>{labels.specialistLabel}<select name="specialist" value={specialist}
              onChange={event => setSpecialist(event.target.value as DeliverySpecialist | "")}>
              <option value="">{labels.automatic}</option>
              {roles.map(role => <option key={role} value={role}>{labels.specialist[role]}</option>)}
            </select></label>
            <label>{labels.requestedSize}<select name="requestedSize" defaultValue={task?.requestedSize ?? ""}>
              <option value="">{labels.automatic}</option>
              {ORDER_SIZES.map(size => <option key={size} value={size}>{labels.size[size]}</option>)}
            </select></label>
            <label>{labels.deadline}<input name="due" type="date" defaultValue={task?.due}/></label>
            <label className="portfolio-field-wide">{labels.blocker}
              <input name="blocker" dir="auto" defaultValue={task?.blocker} maxLength={limits.blocker}/>
            </label>
            <fieldset className="portfolio-field-wide portfolio-checklist">
              <legend>{labels.dependencies}</legend>
              {!candidates.length && <small>{labels.noDependencies}</small>}
              {candidates.map(candidate => {
                const checked = dependencies.includes(candidate.id);
                return <label key={candidate.id}>
                  <input type="checkbox" checked={checked} disabled={!checked && dependencies.length >= limits.dependencies}
                    onChange={event => setDependencies(event.target.checked ? [...dependencies, candidate.id] :
                      dependencies.filter(dependency => dependency !== candidate.id))}/>
                  <bdi>{candidate.title}</bdi>
                </label>;
              })}
            </fieldset>
            <fieldset className="portfolio-field-wide portfolio-criteria">
              <legend>{labels.criteria}</legend>
              {criteria.map((criterion, index) => <div key={criterion.id}>
                <label>{labels.criterion} {number.format(index + 1)}
                  <input dir="auto" value={criterion.text} maxLength={limits.criterion} pattern={/.*\S.*/.source} required
                    onChange={event => setCriteria(criteria.map(row => row === criterion ? { ...row, text: event.target.value } : row))}/>
                </label>
                {criteria.length > 1 && <button type="button" className="portfolio-button"
                  aria-label={labels.removeCriterion + " " + number.format(index + 1)}
                  onClick={() => setCriteria(criteria.filter(row => row !== criterion))}>{labels.remove}</button>}
              </div>)}
              <button type="button" className="portfolio-button" disabled={criteria.length >= limits.criteria}
                onClick={() => setCriteria([...criteria, { id: crypto.randomUUID(), text: "" }])}>{labels.addCriterion}</button>
            </fieldset>
          </>}
        </>}
        {referenced && <small className="portfolio-field-wide">{labels.removeHeld}</small>}
      </fieldset></div>}
    <div className="portfolio-dialog-actions">
      {item && !removing && !referenced && <button type="button" className="portfolio-button portfolio-remove" disabled={busy || frozen}
        onClick={() => setRemoving(true)}>{labels.remove}</button>}
      <button type="button" className="portfolio-button" disabled={busy} onClick={removing ? () => setRemoving(false) : close}>{labels.cancel}</button>
      <button type="submit" className="portfolio-button portfolio-primary" disabled={busy || frozen}>
        {removing ? labels.remove : labels.save}
      </button>
    </div>
  </form>;
}
