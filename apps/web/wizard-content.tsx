import { useId, type RefObject } from "react";
import { ArrowUpRight, Boxes, Braces, Bug, Cable, ChevronRight, ClipboardList, FileText, FolderGit2, History, PackageCheck, ShieldCheck, Sparkles } from "lucide-react";
import {
  WIZARD_FLOWS, WIZARD_LIMITS, WIZARD_NAME, WIZARD_RUNNERS, WIZARD_STEPS,
  type WizardArtifact, type WizardDraft, type WizardFact, type WizardField, type WizardFlow, type WizardIndex,
} from "../../src/engine/workspace-wizard-types";
import { lang, stamp, t } from "./locale";
import type { WizardRequestError } from "./wizard-request";

const labels = t.wizard;
export const number = new Intl.NumberFormat(lang);
export type WizardEdits = Partial<Record<WizardField, string | null>>;
export const answeredValue = (draft: WizardDraft, name: WizardField) => draft.answers[name] ?? draft.defaults[name]?.value ?? "";
type ReviewAction = "approve" | "drop";

export function releaseCandidate(draft: WizardDraft) {
  return draft.facts.find(fact =>
    fact.topic === "revision" && fact.source === "repository" && fact.status === "observed")?.values[0];
}

const flowIcons = {
  new: Sparkles, import: FolderGit2, feature: Boxes, bug: Bug, api: Cable,
  security: ShieldCheck, migration: Braces, release: PackageCheck,
};

export function WizardPicker({ index, flow, project, disabled, selectFlow, selectProject, start, resume, startIncident }: {
  index: WizardIndex; flow: WizardFlow; project: string; disabled: boolean;
  selectFlow: (flow: WizardFlow) => void; selectProject: (project: string) => void;
  start: () => void; resume: (id: string) => void;
  startIncident: (proposal: NonNullable<WizardIndex["incidents"]>[number]) => void;
}) {
  const newProject = flow === "new";
  const canStart = newProject ? WIZARD_NAME.test(project.trim()) : index.targets.some(target => target.project === project);
  return <div className="wizard-picker">
    <div>
      <h3 id="wizard-workflows">{labels.chooseWorkflow}</h3>
      <div className="wizard-flows" role="group" aria-labelledby="wizard-workflows">
        {WIZARD_FLOWS.map(item => {
          const Icon = flowIcons[item];
          return <button type="button" key={item} aria-pressed={flow === item} disabled={disabled}
            onClick={() => selectFlow(item)}>
            <Icon aria-hidden="true"/>
            <span><strong>{labels.flow[item].name}</strong><small>{labels.flow[item].summary}</small></span>
          </button>;
        })}
      </div>
      <form className="wizard-start" onSubmit={event => {
        event.preventDefault();
        if (canStart) start();
      }}>
        <div className="wizard-field">
          <label htmlFor="wizard-project">{newProject ? labels.projectName : labels.checkout}</label>
          {newProject ? <>
            <input id="wizard-project" value={project} onChange={event => selectProject(event.target.value)} dir="ltr"
              spellCheck={false} autoComplete="off" maxLength={63} aria-describedby="wizard-project-hint" disabled={disabled} required/>
            <small id="wizard-project-hint">{labels.projectNameHint}</small>
          </> : <>
            <select id="wizard-project" value={project} onChange={event => selectProject(event.target.value)}
              disabled={disabled || !index.targets.length} required>
              <option value="">{labels.chooseCheckout}</option>
              {index.targets.map(target => <option value={target.project} key={target.project}>{target.project}</option>)}
            </select>
            {!index.targets.length && <small>{labels.noCheckouts}</small>}
          </>}
        </div>
        <button type="submit" className="wizard-button wizard-primary" disabled={disabled || !canStart}>
          {labels.start}<ChevronRight aria-hidden="true"/>
        </button>
      </form>
      {!!index.incidents?.length && <section className="wizard-history" aria-labelledby="wizard-monitor-title">
        <h3 id="wizard-monitor-title">{labels.monitorIncidents}</h3>
        <ul>{index.incidents.map(proposal => <li key={proposal.id}>
          <button type="button" disabled={disabled} onClick={() => startIncident(proposal)}>
            <bdi>{proposal.project} · #{number.format(proposal.id)}</bdi>
            <small>{labels.monitorSeverity[proposal.severity]} · <time dateTime={new Date(proposal.failureAt).toISOString()}>
              {stamp(proposal.failureAt)}</time></small>
            <small>{labels.reviewMonitorIncident}</small>
          </button>
        </li>)}</ul>
      </section>}
    </div>
    <section className="wizard-history" aria-labelledby="wizard-history-title">
      <h3 id="wizard-history-title"><History aria-hidden="true"/>{labels.drafts}</h3>
      {!index.drafts.length && <p>{labels.noDrafts}</p>}
      {index.partial && <p>{labels.partial}</p>}
      <ul>{index.drafts.map(draft => <li key={draft.id}>
        <button type="button" disabled={disabled} onClick={() => resume(draft.id)}>
          <bdi>{draft.title}</bdi>
          <small>{labels.flow[draft.flow].name} · {draft.planId === undefined ? labels.statusDraft : labels.statusPrepared}</small>
          {draft.title !== draft.project && <small><bdi>{draft.project}</bdi></small>}
          <small><time dateTime={new Date(draft.updatedAt).toISOString()}>{stamp(draft.updatedAt)}</time></small>
        </button>
      </li>)}</ul>
    </section>
  </div>;
}

const topicsByField: Partial<Record<WizardField, WizardFact["topic"][]>> = {
  architecture: ["architecture", "dependencies"], infrastructure: ["environments", "ci"],
  integrations: ["dependencies"], runner: ["checks", "ci"], evidence: ["revision", "health", "documents"],
  qa: ["health", "checks"], operations: ["environments", "ci"], security: ["checks"], scope: ["catalog", "documents"],
};

function Facts({ facts }: { facts: WizardFact[] }) {
  return <dl className="wizard-facts">{facts.map((item, index) => <div key={item.topic + "_" + index}>
    <dt>{labels.fact[item.topic]}</dt>
    <dd><small>{labels.observation[item.status]} · {labels.source[item.source]}</small>
      {!!item.values.length && <ul>{item.values.map((value, i) => <li key={i}><bdi>{value}</bdi></li>)}</ul>}
    </dd>
  </div>)}</dl>;
}

export function WizardFields({ draft, step, edits, conflicts, trouble, disabled, navigationDisabled, heading, jump, change, keepSaved }: {
  draft: WizardDraft; step: number; edits: WizardEdits; conflicts: WizardField[]; trouble?: WizardRequestError;
  disabled: boolean; navigationDisabled: boolean; heading: RefObject<HTMLHeadingElement | null>;
  jump: (step: number) => void; change: (field: WizardField, value: string | null) => void; keepSaved: (field: WizardField) => void;
}) {
  const fields = WIZARD_STEPS[draft.flow][step]!;
  const sections = labels.sections[draft.flow];
  const known = draft.flow === "import" ? fields.filter(field => draft.answers[field] === undefined
    && draft.defaults[field] !== undefined && draft.defaults[field]?.source !== "suggestion"
    && !trouble?.fields?.includes(field) && !conflicts.includes(field)) : [];
  const relevant = new Set(fields.flatMap(field => topicsByField[field] ?? []));
  const evidence = draft.facts.filter(item => relevant.has(item.topic));
  const other = draft.facts.filter(item => !relevant.has(item.topic));
  const candidate = draft.flow === "release" ? releaseCandidate(draft) : undefined;
  const showCandidate = draft.flow === "release" && (fields.some(field => field === "release") || !candidate);
  const field = (name: WizardField) => <WizardQuestion key={name} name={name} draft={draft} edit={edits[name]}
    trouble={trouble?.fields?.includes(name) ? trouble : undefined} disabled={disabled}
    conflict={conflicts.includes(name)} keepSaved={() => keepSaved(name)} change={value => change(name, value)}/>;
  return <div className="wizard-intake">
    <nav className="wizard-step-nav" aria-label={labels.steps}>
      <ol>{sections.map((name, i) => <li key={name}>
        <button type="button" disabled={navigationDisabled || step === i} aria-current={step === i ? "step" : undefined}
          onClick={() => jump(i)}>{name}</button>
      </li>)}</ol>
    </nav>
    <div className="wizard-questions">
      <div className="wizard-progress">
        <span>{labels.stepCount.replace("{current}", number.format(step + 1)).replace("{total}", number.format(sections.length))}</span>
        <progress value={step + 1} max={sections.length} aria-label={labels.steps}/>
      </div>
      <h3 ref={heading} tabIndex={-1}>{sections[step]}</h3>
      {showCandidate && <section className="wizard-candidate" aria-labelledby="wizard-candidate-title">
        <h4 id="wizard-candidate-title">{labels.releaseCandidate}</h4>
        {candidate ? <>
          <code dir="ltr">{candidate}</code>
          <p>{labels.releaseHeadHint}</p>
        </> : <p>{labels.releaseMissing}</p>}
      </section>}
      {fields.filter(name => !known.includes(name) && !(draft.flow === "release" && name === "release")).map(field)}
      {!!known.length && <details className="wizard-evidence" open={known.some(name => edits[name] !== undefined) || undefined}>
        <summary>{labels.prefilled}</summary>
        <div className="wizard-prefilled">{known.map(field)}</div>
      </details>}
      {!!evidence.length && <section className="wizard-evidence">
        <h4>{labels.evidenceTitle}</h4>
        <Facts facts={evidence}/>
      </section>}
      {!!other.length && <details className="wizard-evidence">
        <summary>{evidence.length ? labels.moreEvidence : labels.evidenceTitle}</summary>
        <Facts facts={other}/>
      </details>}
    </div>
  </div>;
}

function WizardQuestion({ name, draft, edit, trouble, disabled, conflict, keepSaved, change }: {
  name: WizardField; draft: WizardDraft; edit?: string | null; trouble?: WizardRequestError; disabled: boolean;
  conflict: boolean; keepSaved: () => void;
  change: (value: string | null) => void;
}) {
  const id = useId();
  const fallback = draft.defaults[name];
  const value = edit === null ? fallback?.value ?? "" : edit ?? answeredValue(draft, name);
  const usingSource = edit === null || (edit === undefined && draft.answers[name] === undefined);
  const translated = labels.field[name];
  const props = {
    id, value, disabled, "aria-invalid": !!trouble,
    "aria-describedby": id + "-hint" + (trouble ? " " + id + "-error" : "") + (conflict ? " " + id + "-conflict" : ""),
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => change(event.target.value),
  };
  return <div className="wizard-field" data-wizard-field={name}>
    <div className="wizard-field-title">
      <label htmlFor={id}>{translated.label}</label>
      {fallback && usingSource && <span className="wizard-source">{labels.source[fallback.source]}</span>}
    </div>
    <small id={id + "-hint"}>{translated.hint}{name === "acceptance" && <> {labels.acceptanceHelp}</>}</small>
    {name === "runner" ? <select {...props}>
      <option value="">{labels.chooseRunner}</option>
      {WIZARD_RUNNERS.map(runner => <option key={runner} value={runner}>{runner}</option>)}
    </select> : name === "title" || name === "owner" ? <input {...props} dir="auto" maxLength={WIZARD_LIMITS[name]}/>
      : <textarea {...props} dir="auto" rows={name === "acceptance" ? 4 : 3}
        maxLength={name === "acceptance" ? WIZARD_LIMITS.criteria * (WIZARD_LIMITS.criterion + 1) - 1 : WIZARD_LIMITS.text}/>}
    {trouble && <small className="wizard-field-error" id={id + "-error"}>
      {trouble.problem === "incomplete" ? labels.fieldIncomplete : labels.fieldInvalid}
    </small>}
    {conflict && <div className="wizard-conflict" id={id + "-conflict"}>
      <small>{labels.savedValue} <bdi>{answeredValue(draft, name) || labels.emptyValue}</bdi></small>
      <button className="wizard-reset" type="button" disabled={disabled} onClick={keepSaved}>{labels.keepSaved}</button>
    </div>}
    {fallback && !usingSource && <button className="wizard-reset" type="button" disabled={disabled}
      aria-label={labels.resetField.replace("{field}", translated.label)} onClick={() => change(null)}>{labels.useSource}</button>}
  </div>;
}

export function WizardReview({ draft, confirm, heading, disabled, cancel, decision }: {
  draft: WizardDraft; confirm?: ReviewAction; heading: RefObject<HTMLHeadingElement | null>; disabled: boolean;
  cancel: () => void; decision: (action: ReviewAction) => void;
}) {
  const { preview, plan } = draft;
  const prepared = draft.planId !== undefined;
  const criteria = (draft.answers.acceptance ?? draft.defaults.acceptance?.value)?.split("\n").filter(Boolean);
  return <div className="wizard-review">
    <h3 ref={heading} tabIndex={-1}>{prepared ? labels.prepared : labels.review}</h3>
    {draft.incident && <p>{labels.monitorIncident} <bdi>#{number.format(draft.incident.id)}</bdi></p>}
    {prepared ? <>
      {plan && <div className="wizard-plan">
        <dl>
          <div><dt>{labels.plan}</dt><dd><bdi>#{number.format(plan.id)}</bdi> · <span>{t.portfolio.planState[plan.state]}</span></dd></div>
          <div><dt>{labels.task}</dt><dd><bdi>{plan.taskId}</bdi></dd></div>
          {plan.todoId !== undefined && <div><dt>{labels.todo}</dt><dd><bdi>#{number.format(plan.todoId)}</bdi></dd></div>}
        </dl>
        <p>{labels.verification}</p>
        <a href={"/#project-review=" + encodeURIComponent(draft.project)}>{labels.openReview}<ArrowUpRight aria-hidden="true"/></a>
      </div>}
      {confirm && <section className="wizard-confirm" aria-labelledby="wizard-confirm-title">
        <h4 id="wizard-confirm-title">{confirm === "approve" ? labels.approve : labels.drop}</h4>
        <p>{confirm === "approve" ? labels.approveExplanation : labels.dropExplanation}</p>
        <div className="wizard-confirm-actions">
          <button type="button" className="wizard-button" disabled={disabled} onClick={cancel}>{labels.cancel}</button>
          <button type="button" className="wizard-button wizard-primary" disabled={disabled} onClick={() => decision(confirm)}>
            {confirm === "approve" ? labels.confirmApprove : labels.confirmDrop}
          </button>
        </div>
      </section>}
    </> : preview && <p>{preview.createsProject ? labels.reviewNew : labels.reviewExisting}</p>}
    <p>{labels.reviewLimits}</p>
    {!!criteria?.length && <section className="wizard-criteria">
      <h4>{labels.criteria}</h4>
      <ul>{criteria.map((criterion, index) => <li key={index}><bdi>{criterion}</bdi></li>)}</ul>
    </section>}
    {preview ? <section className="wizard-artifacts" aria-label={prepared ? labels.preparedFiles : labels.artifactList}>
      <h4>{prepared ? labels.preparedFiles : labels.artifactList}</h4>
      {preview.artifacts.map(artifact => <Artifact key={artifact.path} artifact={artifact}/>)}
    </section> : <p>{labels.artifactsUnavailable}</p>}
  </div>;
}

function Artifact({ artifact }: { artifact: WizardArtifact }) {
  const id = useId();
  return <details className="wizard-artifact">
    <summary>
      <FileText aria-hidden="true"/>
      <span><bdi dir="ltr" id={id}>{artifact.path}</bdi><small>{labels.artifact[artifact.kind]}</small></span>
      <span className="wizard-artifact-action" data-action={artifact.action}>{labels.action[artifact.action]}</span>
    </summary>
    {artifact.action === "keep" && <p>{labels.filesKept}</p>}
    {artifact.action === "proposal" && <p>{labels.sidecar}</p>}
    {artifact.content !== undefined && <pre dir="ltr" tabIndex={0} aria-labelledby={id}><code>{artifact.content}</code></pre>}
  </details>;
}
