import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, RefreshCw, Sparkles, X } from "lucide-react";
import {
  WIZARD_STEPS, type WizardAnswers, type WizardCommand, type WizardDraft, type WizardField, type WizardFlow, type WizardIndex,
} from "../../src/engine/workspace-wizard-types";
import { t } from "./locale";
import { answeredValue, releaseCandidate, WizardFields, WizardPicker, WizardReview, type WizardEdits } from "./wizard-content";
import { wizardPlanAction, wizardRequest, WizardRequestError } from "./wizard-request";

const labels = t.wizard;
const environment = "dev";
type ReviewAction = "approve" | "drop";
type Exit = "close" | "list";
type DraftAction = "rescan" | "preview" | "prepare" | "revise";

export function WizardPanel({ csrf, disabled, acquire, refresh }: {
  csrf: string; disabled: boolean; acquire: () => (() => void) | undefined; refresh: (project: string) => Promise<void>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const recoveryNotice = useRef<HTMLParagraphElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState<WizardIndex>();
  const [flow, setFlow] = useState<WizardFlow>("new");
  const [project, setProject] = useState("");
  const [draft, setDraft] = useState<WizardDraft>();
  const [step, setStep] = useState(0);
  const [edits, setEdits] = useState<WizardEdits>({});
  const [review, setReview] = useState(false);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<WizardRequestError>();
  const [reconciled, setReconciled] = useState(false);
  const [conflicts, setConflicts] = useState<WizardField[]>([]);
  const [access, setAccess] = useState(true);
  const [exit, setExit] = useState<Exit>();
  const [confirm, setConfirm] = useState<ReviewAction>();
  const dirty = Object.keys(edits).length > 0;
  const needsReopen = problem !== undefined && ["scope", "stale", "unsafe", "unavailable", "blocked", "preparedElsewhere"].includes(problem.problem);
  const prepared = draft?.planId !== undefined;
  const canDrop = !!draft?.plan?.canDrop && (draft.plan.state !== "stale" || !!draft.plan.stamp);
  const section = !access ? "access" : exit ? "exit" : !draft ? "picker" : confirm ?? (review ? "review" : step);

  useLayoutEffect(() => {
    if (!dialog.current?.open) return;
    if (body.current) body.current.scrollTop = 0;
    (heading.current ?? title.current)?.focus({ preventScroll: true });
    if (typeof section === "number") {
      dialog.current.querySelector(".wizard-step-nav [aria-current=step]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    if (section === "approve" || section === "drop") {
      dialog.current.querySelector<HTMLButtonElement>(".wizard-confirm-actions button")?.focus({ preventScroll: true });
    }
  }, [section, draft?.id]);
  useLayoutEffect(() => {
    if (problem) message.current?.focus({ preventScroll: true });
  }, [problem]);
  useLayoutEffect(() => {
    if (reconciled) recoveryNotice.current?.focus({ preventScroll: true });
  }, [reconciled]);

  async function run(action: () => Promise<void>) {
    if (working || !access) return;
    const release = acquire();
    if (!release) return;
    setWorking(true);
    setProblem(undefined);
    setReconciled(false);
    try {
      await action();
    } catch (error) {
      const current = error instanceof WizardRequestError ? error : new WizardRequestError("unavailable");
      if (current.problem === "access") {
        setAccess(false);
        setIndex(undefined);
        setDraft(undefined);
        setEdits({});
        setConflicts([]);
        setConfirm(undefined);
        setProject("");
      } else if ((current.problem === "incomplete" || current.problem === "invalid") && draft) {
        const first = WIZARD_STEPS[draft.flow].findIndex(group => group.some(field => current.fields?.includes(field)));
        if (first >= 0) setStep(first);
      }
      setProblem(current);
    } finally {
      release();
      setWorking(false);
    }
  }

  function show(next: WizardDraft, preserveEdits = false) {
    setDraft(next);
    if (!preserveEdits) {
      setStep(next.step);
      setEdits({});
      setConflicts([]);
    }
    setReview(next.planId !== undefined || (!!next.preview && !preserveEdits));
    setConfirm(undefined);
  }

  async function list() {
    setExit(undefined);
    setIndex(await wizardRequest(csrf, { environment, kind: "list" }));
    setDraft(undefined);
    setEdits({});
    setConflicts([]);
    setConfirm(undefined);
  }

  const open = (id: string, preserveEdits = false) => run(async () => {
    const next = await wizardRequest(csrf, { environment, kind: "open", id });
    if (draft && preserveEdits) {
      if (next.planId !== undefined) throw new WizardRequestError("preparedElsewhere");
      setConflicts((Object.entries(edits) as [WizardField, string | null][]).flatMap(([field, value]) => {
        const saved = answeredValue(next, field);
        const edit = value === null ? next.defaults[field]?.value ?? "" : value.trim();
        return saved !== answeredValue(draft, field) && saved !== edit ? [field] : [];
      }));
      setReconciled(true);
    }
    show(next, preserveEdits);
  });

  function leave(target: Exit, discard = false) {
    if (working) return;
    if (dirty && !discard) {
      setExit(target);
      return;
    }
    if (target === "list") void run(list);
    else dialog.current?.close();
  }

  function launch() {
    dialog.current?.showModal();
    title.current?.focus({ preventScroll: true });
    void run(list);
  }

  function start() {
    const name = project.trim();
    const target = index?.targets.find(item => item.project === name);
    if (flow !== "new" && !target) return;
    const command: WizardCommand = flow === "new" ? { environment, kind: "start", flow, project: name }
      : { environment, kind: "start", flow, project: name, stamp: target!.stamp };
    void run(async () => {
      show(await wizardRequest(csrf, command));
      setProject("");
    });
  }

  function startIncident(proposal: NonNullable<WizardIndex["incidents"]>[number]) {
    const { id, episode, project, stamp } = proposal;
    void run(async () => show(await wizardRequest(csrf, { environment, kind: "start", flow: "bug", project, stamp,
      incident: { id, episode } })));
  }

  async function save(current: WizardDraft, targetStep: number) {
    const clearReleaseOverride = current.flow === "release" && current.answers.release !== undefined;
    if (!dirty && current.step === targetStep && !clearReleaseOverride) return current;
    const answers: WizardAnswers = { ...current.answers };
    for (const [field, value] of Object.entries(edits) as [WizardField, string | null][]) {
      const trimmed = value?.trim();
      if (trimmed) answers[field] = trimmed;
      else delete answers[field];
    }
    if (clearReleaseOverride) delete answers.release;
    const next = await wizardRequest(csrf, { environment, kind: "save", id: current.id, revision: current.revision, step: targetStep, answers });
    setDraft(next);
    setStep(next.step);
    setEdits({});
    setConflicts([]);
    return next;
  }

  const move = (target: number) => run(async () => {
    if (draft) await save(draft, target);
  });

  function act(kind: DraftAction) {
    if (!draft || needsReopen) return;
    const initial = draft;
    void run(async () => {
      const basis = kind === "rescan" || kind === "preview" ? await save(initial, step) : initial;
      const reference = { environment, id: basis.id, revision: basis.revision } as const;
      const next = kind === "prepare"
        ? await wizardRequest(csrf, { ...reference, kind, hash: basis.preview!.hash })
        : await wizardRequest(csrf, { ...reference, kind });
      show(next);
      if (kind === "prepare") await refresh(next.project);
    });
  }

  function makeDecision(action: ReviewAction) {
    if (!draft?.plan || needsReopen || (action === "approve" ? !draft.plan.canApprove : !canDrop)) return;
    const { id, plan, project: target } = draft;
    void run(async () => {
      setConfirm(undefined);
      await wizardPlanAction(csrf, plan, action);
      show(await wizardRequest(csrf, { environment, kind: "open", id }));
      await refresh(target);
    });
  }

  const last = draft !== undefined && step === WIZARD_STEPS[draft.flow].length - 1;
  const releaseUnavailable = draft?.flow === "release" && !releaseCandidate(draft);
  const canEdit = !working && !needsReopen;
  const saveAndClose = () => run(async () => {
    if (draft) await save(draft, step);
    dialog.current?.close();
  });

  return <>
    <button ref={button} className="wizard-launch" type="button" aria-haspopup="dialog" disabled={disabled || !access} onClick={launch}>
      <Sparkles aria-hidden="true"/>{labels.launch}<ChevronRight aria-hidden="true"/>
    </button>
    <dialog ref={dialog} className="wizard-dialog" aria-labelledby="wizard-title"
      onCancel={event => {
        event.preventDefault();
        if (working) return;
        if (confirm) setConfirm(undefined);
        else if (exit) setExit(undefined);
        else leave("close");
      }}
      onClose={() => {
        setIndex(undefined);
        setDraft(undefined);
        setReview(false);
        setEdits({});
        setConflicts([]);
        setExit(undefined);
        setConfirm(undefined);
        setProblem(undefined);
        requestAnimationFrame(() => {
          if (button.current?.disabled && !access) document.querySelector<HTMLElement>(".logo a")?.focus({ preventScroll: true });
          else button.current?.focus({ preventScroll: true });
        });
      }}>
      <div className="wizard-head">
        <div>
          {draft && <button type="button" className="wizard-return" disabled={working} onClick={() => leave("list")}>
            <ArrowLeft aria-hidden="true"/>{labels.draftList}
          </button>}
          <h2 id="wizard-title" ref={title} tabIndex={-1}>{draft ? labels.flow[draft.flow].name : labels.launch}</h2>
          {draft ? <div className="wizard-scope"><bdi>{draft.project}</bdi><span>{t.dev}</span></div>
            : <p>{labels.pickerIntro}</p>}
        </div>
        <button type="button" className="wizard-close" aria-label={labels.close} disabled={working} onClick={() => leave("close")}>
          <X aria-hidden="true"/>
        </button>
      </div>
      {problem && <div className="wizard-alert" role="alert" ref={message} tabIndex={-1}>
        {labels.error[problem.problem]}
        {draft && needsReopen && <button type="button" className="wizard-button" disabled={working} onClick={() => void open(draft.id, dirty)}>
          <RefreshCw aria-hidden="true"/>{labels.reopen}
        </button>}
      </div>}
      {reconciled && <p className="wizard-status" role="status" tabIndex={-1} ref={recoveryNotice}>{labels.reconciled}</p>}
      <div className="wizard-body" ref={body} aria-busy={working}>
        {exit ? <div className="wizard-exit">
          <h3 ref={heading} tabIndex={-1}>{labels.confirmClose}</h3>
          <div className="wizard-confirm-actions">
            <button type="button" className="wizard-button" onClick={() => setExit(undefined)}>{labels.continueEditing}</button>
            <button type="button" className="wizard-button wizard-primary" onClick={() => leave(exit, true)}>{labels.discard}</button>
          </div>
        </div> : !access ? null : draft ? (review ? <WizardReview draft={draft} confirm={confirm} heading={heading}
          disabled={!canEdit} cancel={() => setConfirm(undefined)} decision={makeDecision}/>
          : <WizardFields draft={draft} step={step} edits={edits} conflicts={conflicts} trouble={problem}
              disabled={working} navigationDisabled={!canEdit} heading={heading} jump={target => void move(target)}
              keepSaved={field => {
                const remaining = { ...edits };
                delete remaining[field];
                setEdits(remaining);
                setConflicts(conflicts.filter(item => item !== field));
              }} change={(field, value) => {
                setEdits(current => ({ ...current, [field]: value }));
                if (!needsReopen) setProblem(undefined);
              }}/>)
          : index && <WizardPicker index={index} flow={flow} project={project} disabled={working}
              selectFlow={next => {
                if ((next === "new") !== (flow === "new")) setProject("");
                setFlow(next);
                setProblem(undefined);
              }} selectProject={setProject} start={start} resume={id => void open(id)} startIncident={startIncident}/>}
      </div>
      {working && <p className="wizard-status" role="status">{labels.working}</p>}
      {access && !exit && <div className="wizard-footer">
        {!draft && problem && <button className="wizard-button" type="button" disabled={working} onClick={() => void run(list)}>
          <RefreshCw aria-hidden="true"/>{labels.retryList}
        </button>}
        {draft && review && prepared && !confirm && <>
          <button type="button" className="wizard-button" disabled={working} onClick={() => void open(draft.id)}>
            <RefreshCw aria-hidden="true"/>{labels.revisit}
          </button>
          {(draft.plan?.state === "done" || draft.plan?.state === "dropped") &&
            <button type="button" className="wizard-button wizard-primary" disabled={!canEdit} onClick={() => act("revise")}>{labels.revise}</button>}
          {canDrop && <button type="button" className="wizard-button wizard-drop" disabled={!canEdit} onClick={() => setConfirm("drop")}>{labels.drop}</button>}
          {draft.plan?.canApprove && <button type="button" className="wizard-button wizard-primary" disabled={!canEdit} onClick={() => setConfirm("approve")}>{labels.approve}</button>}
        </>}
        {draft && review && !prepared && <>
          <button type="button" className="wizard-button" disabled={working} onClick={() => setReview(false)}>{labels.edit}</button>
          <button type="button" className="wizard-button wizard-primary" disabled={!canEdit || !draft.preview} onClick={() => act("prepare")}>{labels.prepare}</button>
        </>}
        {draft && !review && <>
          {(draft.flow !== "new" || draft.facts.length > 0) && <button type="button" className="wizard-button wizard-rescan"
            disabled={!canEdit} onClick={() => act("rescan")}><RefreshCw aria-hidden="true"/>{labels.rescan}</button>}
          <button type="button" className="wizard-button" disabled={!canEdit} onClick={() => void saveAndClose()}>{labels.saveClose}</button>
          {step > 0 && <button type="button" className="wizard-button" disabled={!canEdit} onClick={() => void move(step - 1)}>
            <ArrowLeft aria-hidden="true"/>{labels.back}
          </button>}
          <button type="button" className="wizard-button wizard-primary" disabled={!canEdit || (last && releaseUnavailable)}
            onClick={() => last ? act("preview") : void move(step + 1)}>
            {last ? labels.preview : labels.next}<ChevronRight aria-hidden="true"/>
          </button>
        </>}
      </div>}
    </dialog>
  </>;
}
