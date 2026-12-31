import { isMonitorIncident } from "./incident-monitor-identity";
import { bindMonitorIntake, monitorVerification } from "./incident-monitor-intake";
import type { QueueMainWorkspace, MainClaim, QueueAdmissionFacts, Refusal } from "./queue-main-workspace";
import { recordedOperatorStop, requestStop, STOPPED_BY_OPERATOR, stopLine, stopOrderId, type RunStop } from "./run-stop";
import { bestOfNPlan, runBestOfN, type AttemptFacts } from "./best-of-n";
import { attemptFactsFor, siblingTodo, type BestOfNQueueSeam } from "./best-of-n-queue";
import type { FinalizationResult, TodoAttempt } from "./main-workspace-types";
import type { PreparedMainWorkspace } from "./main-workspace";
import { applyTodoVerdictEffects, settleTodoVerifyItems, raiseTodoAcceptance, raiseTodoVerifyFailure } from "./todo-verdict-effects";
import { isReverifyEligible } from "./reverify-eligibility";
// The per-project todo queue (ADR-0008). Every brief the company dispatches becomes a durable todo
// in the ledger. A brief for a FREE project runs now through dispatchToProject; a brief for a BUSY
// project (or one whose queue is non-empty or paused) waits in order. The queue is RELEASED when the
// current dispatch run ends (the SDK-settled end, ADR-0007) — after its result reached the operator
// and the dispatcher — and on every daemon tick, for queues a hold or a restart left waiting.
// A run that ends for a passing reason keeps its todo as `retry` and re-runs it after a backoff; a
// failed todo is never dropped and can be retried (ADR-0027, rules in todo-retry.ts).
// Deterministic: no AI decides anything here.
import { canStartSide, DEFAULT_LANES_CFG, isSharedFolderKind, mergeBrief, type LaneKind, type LanesCfg } from "./lanes";
import { sweepLaneWorktrees } from "./lane-worktree";
import { basename } from "node:path";
import { DEFAULT_PLANS_CFG, answerPlanBuildReview, exactPlanApproval, exactPlanHash, matchesPlanApproval, renewCancelledPlanReview, type PlanApproval } from "./plans";
import { PAGE_MAX, type AnswerBy, type Cause, type Ledger, type NewTodo, type TodoRow } from "./ledger";
import { OPEN_INCIDENT_TODO } from "./incidents";
import { answerable } from "./decision-settle";
import { reviewedPath } from "./plan-review";
import type { Registry } from "./registry";
import type { SessionControl, SessionInfo } from "../types";
import { heldByReserve, type WorkClass } from "./budget";
import { acceptanceDigest, operatorCriteria, acceptanceState, type AcceptanceItem } from "./acceptance";
import { todoEndFor, type TodoVerdictEnd, type WorkKind } from "./verdict";
import { bindCiTask, ciAdmission, type CiTask } from "./ci-admission";
import { bindPortfolioTodo, PortfolioConflict, type PortfolioAssignment } from "./workspace-portfolio";
import { boundTodoVerification } from "./delivery-proof";
import { portfolioAdmission, readyPortfolioTask } from "./workspace-portfolio-view";
import { wizardPlanAdmission } from "./workspace-wizard-admission";
import { storedWizardPlan, wizardDigest } from "./workspace-wizard-store";
import { normalizeTodoSubmission } from "./todo-admission";
import { DEFAULT_GOAL_MODE_CFG, goalBrief, goalStep, type GoalModeCfg } from "./goal-mode";
import { totalTokens } from "./session-runner";
import { dispatchToProject, resolveProject, DESKS_DIR, planWaitTail, type DispatchDeps, type DispatchOpts, type ReplyMeta, type TodoEnd } from "./dispatch";
import { lastCommitIn, uncommittedIn } from "./dispatch-report";
import { raise } from "./attention";
import { nativeHold } from "./native-lock";
import { nativeReverifyHold } from "./native-handoff";
import { clearTodoWait, noteTodoWait, readTodoWait, waitAlertExempt, waitGuide, waitWords, type TodoWait } from "./todo-wait";
import { APPROVAL_WAIT } from "./session-status";
import { msgRef } from "./trace";
import { summarizeBrief, todoLabel, todoTitle } from "./todo-title";
import { faults } from "./fault";
import { classifyEnd, nextRetry, retryBrief } from "./todo-retry";
import { readQueueTimeline, recordQueuePhase, type QueuePhase } from "./queue-timing";
import { clearHelperProgress, HELPER_STOP } from "./helper-progress";
import { privatePlanHold, recoveryHold, requiresEffectReview } from "./todo-recovery";
import { apiWait } from "./api-retry";
import { conflictPausedTodo, SESSION_CONFLICT_FAILURE, writerConflictPause } from "./codex-session-conflict";
import { heldText, resumeClock, type ApiWaits } from "./api-wait";
import { awaitHandoff, continuationBrief, handoffInFlight, nextStepsKey, type HandoffNext } from "./context-policy";
import { awaitCommitFinish, commitFinishHolds, commitFinishInFlight } from "./commit-finish";
import { bashCalls, holderDeps, holderRefs, holdersText, identityKey, readHolder, sameHolders, shareHolderDeps, waitLine, type HolderDeps, type HolderRef, type HolderView } from "./queue-holder";
import { controlTool, DEFAULT_TOOL_CONTROL_CFG, type Actor, type ToolControlDeps } from "./tool-control";
import { DEFAULT_SIZES_CFG, resolveSize, sizeNote, sizeReason, sizeTag, type OrderSize, type SizeUp } from "./order-size";
import type { SizeEnd } from "./size-guard";
import { CUSTOMER_CHAT } from "./chats";
import { DEFAULT_CUSTOMER_SESSIONS_CFG, customerHostFacts, placeCustomerBrief, type CustomerPlacement } from "./customer-session";
import { branchOf, git } from "./git-read";
import type { LegQueue } from "./changeset-runner";
import { remoteFor } from "./lane-worktree";
import { DEFAULT_PR_CFG, type PrCfg } from "./pr-cfg";
import { customerMergeBrief } from "./customer-session";
// The console's catalogues are the one source of the customer-branch item text (AR and EN).
import EN_CONSOLE from "../frontends/web/locales/en/console.json";

import { TODO_RETRY_BACKOFF_MS_DEFAULT, type TodoFailurePolicy } from "../config";

/** The attention kinds the queue raises (spec §8.6) — the briefs test checks each has a template. */
export const DIRTY_KINDS = ["dirty"] as const;

/** Finished todos shown in a single project's `/todo <project>` view. */
const HISTORY_SHOWN = 5;
/** Failed todos shown per project in `/todo` (newest first; all of them stay in the ledger). */
const FAILED_SHOWN = 10;

/** The engine acceptance item for a customer branch (ADR-0093). It stores the catalogue key and its params; the
 *  console renders them per locale (numbers LTR). `text` is the English rendering, for Telegram and any fallback. */
export function customerBranchItem(branch: string, todoId: number): AcceptanceItem {
  const params = { branch, todo: `#${todoId}` };
  const text = EN_CONSOLE.acceptance.customerBranch.replace("{{branch}}", params.branch).replace("{{todo}}", params.todo);
  return { id: "customer-branch", kind: "required-human", text, i18n: { key: "acceptance.customerBranch", params } };
}

/** "in 15m" / "in 4h" — when a waiting retry is due. */
function dueIn(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m >= 120 ? `in ${Math.round(m / 60)}h` : `in ${m}m`;
}

/** The deps + chat a release starts a todo with (the operator channel's own dispatch deps). */
export interface TodoLauncher {
  deps: DispatchDeps;
  replyChat: number;
}

export interface TodoQueueDeps {
  ledger: Ledger;
  registry: Registry;
  /** Observation only. Disable to stop writing timing events and checkpoints. */
  queueTiming?: boolean;
  /** Read live, so a config reload of `todoOnFailure` applies to the next bad end. */
  onFailure: () => TodoFailurePolicy;
  now?: () => number;
  /** Test seam for the single check when a parked session's grace expires. */
  scheduleParked?: (delayMs: number, wake: () => void) => void;
  /** Test seams passed through to dispatchToProject (start, now, …). */
  dispatchOpts?: Partial<DispatchOpts>;
  /** Real shared workspace composition. Absent keeps the serial default; daemon/pipeline wiring is pending. */
  mainWorkspace?: QueueMainWorkspace;
  /** How a waiting todo's holder is read (ADR-0167): the thresholds, the hung-holder limit and its CPU clock.
   *  Absent = the defaults, no engine stop and no CPU evidence. */
  holder?: Partial<Pick<HolderDeps, "thresholds" | "longTurnAlertMs" | "queueHungHolderMs" | "cpuIdleSince">>;
  /** How the operator's "Stop what holds it" reaches one command or background task (ADR-0058).
   *  Absent = the default tool-control settings. */
  toolControl?: Partial<Pick<ToolControlDeps, "cfg" | "reply" | "proc" | "docker" | "signal" | "alive" | "sleep">>;
  /** Reconcile dependent batches only after exact attempt settlement. */
  onFinalized?: () => Promise<void>;
  /** The folder's uncommitted paths, read when a todo ends (spec §8.6). Default: git status. */
  uncommitted?: (folder: string) => string[] | undefined;
  /** The branch a folder is on, read when a main-queue PR round starts (ADR-0097). Default: git. */
  branchOf?: (folder: string) => string | undefined;
  /** The retry backoff ladder (ms per retry; its length = the number of automatic retries), read live
   *  so a config reload applies (ADR-0027). Default TODO_RETRY_BACKOFF_MS_DEFAULT. */
  retryBackoffMs?: () => readonly number[];
  /** How long a queued todo may wait before ONE attention item says it is stuck (ms, read live;
   *  config `todoWaitAlertMs`). Absent or 0 = no alert. The wait itself is always recorded and shown. */
  waitAlertMs?: () => number;
  /** A todo ended done — finished, not handed on as a continuation (project notes resolve on it,
   *  ADR-0043). Contained: a throw here never breaks the queue. */
  onDone?: (todo: TodoRow) => void;
  /** Goal mode's budget (plan v2 T.4, config `goalMode`); absent = the defaults. */
  goalMode?: () => GoalModeCfg | undefined;
  /** Side lanes (ADR-0057), read live so a config reload applies. Absent = DEFAULT_LANES_CFG. */
  lanes?: () => LanesCfg;
  /** Held API waits (ADR-0060): `retry` on a running todo held in one ends the wait now. */
  apiWaits?: ApiWaits;
  /** A better summary line for a new todo (ADR-0059): an accepted line, or undefined to keep the
   *  deterministic one. Absent = no AI summary. */
  summarize?: (t: TodoRow) => Promise<string | undefined>;
  /** The `pr` config (ADR-0097), read live: `reactions.forkOwner` decides whether a PR-lane round forks the owner's
   *  session. Absent = DEFAULT_PR_CFG. */
  pr?: () => PrCfg;
  /** Best of N (plan v2 Q.4, ADR-0120), read live at each launch. Absent or off = every order runs once. */
  bestOfN?: () => BestOfNQueueSeam | undefined;
}

/** Who asks for a retry. The company may re-run an operator-stopped todo only on a later operator message. */
export type RetryActor = { by: "operator" } | { by: "company"; operatorMessageAt?: number };

/** What an alert's Stop button names (ADR-0167): the holder, and the calls seen when the alert was written. */
export interface StopMark { key: string; sessionId?: string; toolUseId?: string; tools?: string[] }

export interface TodoQueue {
  /** Hand a brief to a project: run now when it is free, else queue it. Returns the text for the caller.
   *  `cause` (ADR-0015) is the operator message the brief answers — the todo, and the dispatch that
   *  runs it, are filed under it; `parentOrderId` is the company order that made it; `planId` the plan
   *  an Execute tap queued it for (ADR-0019). */
  submit(
    p: {
      project: string;
      brief: string;
      team?: "frontend-backend";
      workClass: WorkClass;
      cause?: Cause;
      parentOrderId?: string;
      planId?: number;
      /** Internal stamp from the operator card, validated in the enqueue transaction. */
      planApproval?: PlanApproval;
      planApprovalBy?: AnswerBy;
      /** Wizard-specific stamp from the reviewed Workspace plan. */
      wizardApproval?: { version: number; sha256: string };
      /** The chief of staff's lane (ADR-0057): `side` runs beside a busy project's main task, as `kind`. */
      lane?: "side" | "queue";
      kind?: LaneKind;
      /** The order's size (ADR-0072): the chief of staff's `size`, the operator's override read from their
       *  own message, and an engine rule's size. `resolveSize` decides once, here. */
      size?: OrderSize;
      operatorSize?: OrderSize;
      engineSize?: OrderSize;
      /** ADR-0125: the live operator message this brief answers (read by the caller from the live turn, never from a named
       *  thread). With it, a main-queue brief lifts a pause whose reason is `MANUAL_PAUSE_REASON`, and nothing else lifts it. */
      operatorMessageId?: number;
      /** Optional receipt for a new, retained main-queue todo. The hook does not
       *  parse a human reply to decide whether to acknowledge the delivery. */
      onMainAccepted?: (id: number) => void;
      /** Internal. A signed CI failure narrowed by the operator's project policy. */
      ciTask?: CiTask;
      /** Operator Workspace. This receipt is observed only after the enqueue transaction commits. */
      portfolio?: { assignment: PortfolioAssignment; committed: (receipt: { revision: number; todoId: number }) => void };
      /** Plan P2 2.2 (ADR-0122): "1M for this order", from the company's `long_context` or the operator's phrase. Stored
       *  in the `todo_size_set` provenance, so a queued start, a retry and a continuation keep it. */
      longContext?: boolean;
      /** What kind of work it is (WCCA W1); none = `feature`. Already validated by the tool layer. */
      workKind?: WorkKind;
      /** Acceptance items, already validated by the tool layer; stored on the todo. */
      acceptance?: AcceptanceItem[];
      /** The incident this todo fixes (WCCA W2, ADR-0086); stored on the todo. One open todo per incident. */
      incidentId?: number;
      /** The PR link and round this todo answers (ADR-0097); engine callers only. With `lane: "side"` and kind `pr`
       *  it runs in a PR-lane worktree. A round already queued for the pair makes no second todo. */
      prLinkId?: number;
      prRound?: number;
      /** The change-set leg this todo carries (W6, ledger v25); engine callers only. One open todo per leg: a second submit
       *  answers with the open one and makes none. */
      changesetLegId?: number;
      /** `goal` (plan v2 T.4): continue on a failed check until it passes or a `goalMode` budget ends. */
      execution?: "auto" | "exclusive" | "goal";
    },
    deps: DispatchDeps,
    replyChat: number,
  ): Promise<string>;
  /** Re-verify a todo's work at its folder's current HEAD (spec 7.4; `by` = who asked): refused unless it failed verification or waits for your check and its last order has a success claim. In enforce the new verdict moves the todo. */
  reverify(id: number, by: string): Promise<string>;
  /** True while a queued main-lane todo of an unpaused folder waits behind this session (ADR-0167). */
  holdsWaiting(session: SessionInfo): boolean;
  /** The alert's "Stop what holds it": stops only what `mark` names, and nothing once that changed. */
  stopHolder(todoId: number, mark: StopMark | undefined, actor: Actor): Promise<{ ok: boolean; text: string }>;
  isReverifying?(id: number): boolean;
  /** The operator accepts a todo waiting for their check (spec §5): passes for the unmet human items,
   *  then `done` (the `onDone` hook runs). */
  acceptTodo(id: number, at: number): Promise<string>;
  /** The operator rejects a todo waiting for their check: `failed` with `acceptance_rejected`. */
  rejectTodo(id: number, at: number): Promise<string>;
  /** A new verdict for a todo that already ended (re-verify, T24): `todoEndFor` decides its new state.
   *  Allowed for a `failed` or `awaiting-acceptance` todo only. */
  applyVerdict(id: number, v: TodoVerdictEnd): Promise<string>;
  /** TEST-ONLY seam: end a running todo's run as dispatch would (the end may carry a verdict). */
  _finishForTest(end: TodoEnd): Promise<void>;
  /** Release every free, unpaused project's next todo (the daemon tick; also after resume). */
  pump(): Promise<void>;
  /** A direct session settled or drained. Recheck this folder through ordinary admission. */
  recheckProject?(folder: string): void;
  /** Boot: reclaim orphaned work only. Set autoReclaim false to hold it for operator review. */
  recover(opts: { now: number; lastCommit?: (folder: string) => string | undefined; autoReclaim?: boolean }): number;
  /** Text view: all projects with work (no arg), or one project with its recent history. */
  /** `audience` "operator" adds a holder's running command; the default is safe for a worker's receipt. */
  list(project?: string, audience?: "operator" | "worker"): string;
  /** `why` is recorded on the `todo_cancelled` event (plan v2 R.5): who cancelled and, when given, the reason. */
  cancel(id: number, why?: { by: string; reason?: string }): string;
  /** Re-run a todo (ADR-0027): a `failed` one joins the end of the queue with a fresh retry budget; a
   *  `retry` one goes to the head now, without waiting for its backoff. The same row — never a copy. */
  retry(id: number, opts: RetryActor): string;
  /** A decision was answered (ADR-0029): the continuation parked on it goes to the head of its queue
   *  with the answer in its brief. Returns that todo, or undefined when nothing was parked on it. */
  decisionAnswered(decisionId: string, question: string, answer: string): TodoRow | undefined;
  /** Boot (ADR-0054): a todo parked on a decision that already closed is never left waiting. An
   *  answered question resumes it with the answer; a closed plan card or a question closed without an
   *  answer cancels it with the reason. Returns the todos moved. Idempotent. */
  releaseOrphans(): { resumed: number[]; cancelled: number[] };
  up(id: number): string;
  move(id: number, position: number): string;
  pause(project: string): string;
  resume(project: string): string;
  /** Register how releases outside a dispatch (tick, resume) reach the operator channel. */
  setLauncher(fn: () => TodoLauncher | undefined): void;
  /** Register the launcher customer todos start with (ADR-0093). A customer todo is never started by any
   *  other launcher; with none set it waits in the queue. */
  setCustomerLauncher(fn: () => TodoLauncher | undefined, opts?: { ifUnset?: boolean }): void;
  launcher(): TodoLauncher | undefined;
  /** TEST-ONLY seam: run the one launch point for a todo with the given launcher. */
  _launchForTest(id: number, l: TodoLauncher): Promise<void>;
  /** TEST-ONLY seam: how many todos still hold an in-memory parent order link (it must not leak). */
  _pendingParents(): number;
}

/** The title rule lives in todo-title.ts (the ledger migrations use it too); re-exported for callers. */
export { todoLabel, todoTitle };

/** The work kind a todo runs as (spec §3.10): a side lane of kind read-only, ops or test is `investigate`,
 *  whatever the todo says; every other todo keeps its own kind. */
export function dispatchWorkKind(t: Pick<TodoRow, "workKind" | "lane" | "laneKind">): WorkKind {
  return t.lane === "side" && t.laneKind && INVESTIGATE_LANES.has(t.laneKind) ? "investigate" : t.workKind;
}
const INVESTIGATE_LANES: ReadonlySet<string> = new Set(["read-only", "ops", "test"]);

/** True when the project's session cannot take a brief now: preparing (running, no live handle yet),
 *  closing, in a turn, holding a follow-up, or held at a big plan (ADR-0052). Mirrors dispatch's
 *  reuse guard. */
export function projectBusy(registry: Registry, folder: string): boolean {
  const s = registry.findByFolder(folder);
  if (!s || s.status !== "running") return false;
  const c = registry.getControl(s.id);
  if (!c) return true;
  return c.closed?.() === true || c.active?.() === true || (c.queued?.() ?? 0) > 0 || c.held?.() !== undefined ||
    s.blockedOn?.kind === "approval" || (c.tools?.liveBackground?.().length ?? 0) > 0;
}

/** Wait reasons that come from a live session in the folder holding the project's slot. */
const SESSION_HOLD_REASONS: ReadonlySet<string> = new Set(["exclusive_run", "exclusive_drain", "canonical_session", "canonical_pool_active", "project_capacity", "busy"]);

/** How long an open session must sit between turns before a waiting todo may retire it (ms). */
const PARKED_GRACE_MS = 30_000;

/** The folder's open session when it has FINISHED its turn and holds the project's slot for nothing: running status,
 *  but no turn in flight, nothing queued behind it, no plan or operator answer pending, quiet past the grace.
 *  The admission code counts a running session as the project's one main run, so such a session blocks every
 *  queued todo for ever ("exclusive run" with nothing running: waselni #1511/#1513, 26 Nov). */
export function parkedSessionOf(registry: Registry, folder: string, at: number,
  onGrace?: (id: string, control: SessionControl, remainingMs: number) => void,
): { id: string } | undefined {
  const s = registry.findByFolder(folder);
  if (!s || s.status !== "running" || s.lane || s.customerDriven || s.order.source === "customer" || s.blockedOn) return undefined;
  const c = registry.getControl(s.id);
  if (!c || c.active?.() !== false || (c.queued?.() ?? 0) > 0 || c.held?.() !== undefined || c.closed?.() === true) return undefined;
  // Between turns `active()` is false even while a backgrounded task runs: closing then would cut that work short.
  if ((c.tools?.running?.().length ?? 0) > 0 || (c.tools?.liveBackground?.().length ?? 0) > 0 || (c.tools?.liveTasks?.() ?? 0) > 0) return undefined;
  const remaining = PARKED_GRACE_MS - Math.max(0, at - s.lastActivityAt);
  if (remaining <= 0) return { id: s.id };
  if (c.close) onGrace?.(s.id, c, remaining);
  return undefined;
}

/** Only explain the main session's own hold. Never copy a permission reason,
 * command, SDK identifier or output path to another task's receipt. */
function sessionHoldOf(registry: Registry, folder: string) {
  const s = registry.findByFolder(folder);
  if (s?.status !== "running") return;
  const control = registry.getControl(s.id);
  const plan = control?.held?.();
  if (plan !== undefined) return { reason: "plan_held", plan } as const;
  if (s.customerDriven || s.order.source === "customer" || control?.closed?.()) return;
  if (s.blockedOn?.kind === "approval") return { reason: "tool_approval", text: APPROVAL_WAIT } as const;
  if (control?.active?.() === false && (control.tools?.liveBackground?.().length ?? 0) > 0) {
    return { reason: "background_task", text: "The SDK still tracks a background task for this project. Check /list for its status." } as const;
  }
}

/** A dispatch hold that would refuse a release right now (checked first, so a held queue writes no
 *  refusal event on every tick). */
function holdReason(deps: DispatchDeps, workClass: WorkClass, now: number): string | undefined {
  if (deps.lifecycle?.draining() || deps.lifecycle?.reloadPending?.()) return "engine reloading";
  if (deps.cooldown?.activeAt(now)) return "API cooldown";
  if (heldByReserve(workClass, deps.meter, now)) return "interactive reserve";
  return undefined;
}

/** The reason `/todo pause` records. An operator's order lifts a pause with exactly this reason (ADR-0125); every other
 *  reason (a failed todo, a writer conflict, a restart cut) protects the project and is never lifted by a brief. */
export const MANUAL_PAUSE_REASON = "paused by request";

export function createTodoQueue(q: TodoQueueDeps): TodoQueue {
  const { ledger, registry } = q;
  const now = q.now ?? q.dispatchOpts?.now ?? (() => Date.now()); // one clock with dispatch
  const timing = (id: number, phase: QueuePhase | readonly QueuePhase[], at = now(), orderId?: string): void => {
    if (q.queueTiming !== false) faults.guard("todo.timing", () => recordQueuePhase(ledger, id, phase, at, orderId), { todo: id });
  };
  /** A terminal refusal has no worker completion callback to stop its clock. */
  const closeUnrun = (id: number, status: "cancelled" | "failed", result: string,
    extra: { failure?: string; waitingOn?: null } = {}) => {
    const endedAt = now();
    ledger.updateTodo(id, { status, endedAt, result, ...extra });
    timing(id, "closed", endedAt);
  };
  const planBuildKey = (id: number) => `plan-build:${id}`;
  type BuildReceipt = PlanApproval & { todoId: number };
  const planBuildReceipt = (id: number) => ledger.getMeta(planBuildKey(id))?.value as BuildReceipt | undefined;
  const takeBackPlan = (todo: TodoRow, deps: Pick<DispatchDeps, "plans">, admission?: BuildReceipt) => {
    const plan = todo.planId === undefined ? undefined : ledger.planById(todo.planId);
    if (!plan?.exactSha256 || storedWizardPlan(ledger, plan.id) !== undefined) return;
    const receipt = admission ?? planBuildReceipt(todo.id);
    const bound = receipt?.todoId === todo.id && receipt.planId === plan.id && receipt.folder === plan.folder &&
      receipt.project === plan.project && receipt.path === plan.path && typeof receipt.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.sha256) && Number.isSafeInteger(receipt.version) && receipt.version >= 0;
    if (bound ? receipt.version !== plan.version || receipt.sha256 !== plan.exactSha256 :
      todo.startedAt !== undefined || ledger.hasOrderForTodo(todo.id)) return;
    renewCancelledPlanReview({ ledger, cfg: deps.plans ?? DEFAULT_PLANS_CFG }, plan, todo.id);
  };
  /** Every todo the queue makes (ADR-0059): with its summary — the one it carries (a continuation keeps its
   *  task's), else the brief's own at once. A new brief also asks the summarizer for a better line, which
   *  replaces it only if the code accepts it (todo-summary.ts). */
  const addTodo = (rec: NewTodo, at: number, afterCommit?: Array<() => void>): TodoRow => {
    const t = ledger.addTodo({ ...rec, summary: rec.summary ?? summarizeBrief(rec.brief) }, at);
    timing(t.id, "queued", at);
    if (rec.summary === undefined && q.summarize) {
      const id = t.id;
      const summarize = () => void q.summarize!(t)
        .then((line) => { if (line && line !== t.summary) ledger.updateTodo(id, { summary: line }); })
        .catch((e) => faults.report("todo.summarize", e, { todo: id }));
      if (afterCommit) afterCommit.push(summarize);
      else summarize();
    }
    return t;
  };
  const ladder = (): readonly number[] => q.retryBackoffMs?.() ?? TODO_RETRY_BACKOFF_MS_DEFAULT;
  let launcherFn: () => TodoLauncher | undefined = () => undefined;
  let lastSeen: TodoLauncher | undefined;
  let customerLauncherFn: () => TodoLauncher | undefined = () => undefined;
  let customerLauncherSet = false;
  /** Customer todos already noted as waiting for a customer launcher (one event each). */
  const waitsNoted = new Set<number>();
  const launcher = (): TodoLauncher | undefined => launcherFn() ?? lastSeen;
  /** Orders of todo runs started by THIS process and not yet ended. The one true "its run is still
   *  live" signal: the registry reads the session idle a moment before the run's end reaches the
   *  queue, and a row left `running` by a crash is never in here. */
  const live = new Set<string>();
  /** Todos being re-verified right now: a second request waits for the first. */
  const reverifying = new Set<number>();
  /** A todo handed on to a continuation: what was linked to it (a project note's → todo, ADR-0043)
   *  follows the work, so the continuation's done end resolves it. Contained. */
  const carryLinks = (from: number, to: number): void => void faults.guard("todo.carryLinks", () => { ledger.relinkAttentionTodo(from, to); ledger.moveLegLink(from, to); }, { todo: from });
  /** Answers to a run's decision that arrived while its handoff was still running (order → answers):
   *  folded into the continuation, so the answer is never lost and no second session starts (ADR-0029). */
  const earlyAnswers = new Map<string, string[]>();
  const answerLine = (decisionId: string, question: string, answer: string) =>
    `The operator answered decision #${decisionId.slice(0, 8)} ("${question}"): ${answer}`;
  /** The operator's stop of the todo's CURRENT order, unless a retry came after it (ADR-0167). */
  const operatorStopOf = (t: TodoRow): RunStop | undefined => {
    const stop = t.orderId ? recordedOperatorStop(ledger, t.orderId) : undefined;
    return stop ? { ...stop, todoId: t.id } : undefined;
  };
  const takeAnswers = (orderId: string | undefined): string => {
    const a = orderId ? earlyAnswers.get(orderId) : undefined;
    if (!a) return "";
    earlyAnswers.delete(orderId!);
    return `\n\n${a.join("\n")}`;
  };
  /** Folders whose release waits for an in-flight handoff to settle (one waiter each). */
  const releasing = new Set<string>();
  const admissionHolds = (t: TodoRow, l: TodoLauncher): QueueAdmissionFacts => ({
    paused: !!ledger.todoPaused(t.folder), conflict: heldConflictTodo(t.folder)!==undefined,
    draining: l.deps.lifecycle?.draining()===true || l.deps.lifecycle?.reloadPending?.()===true, cooldown: l.deps.cooldown?.activeAt(now())===true,
    reserve: heldByReserve(t.workClass,l.deps.meter,now()), handoff: handoffInFlight(t.folder), commitFinish: commitFinishInFlight(t.folder),
  });
  const attempts = new Map<string, TodoAttempt>();
  const ends = new Map<string, TodoEnd>();
  const awaiting = new Set<string>();
  /** Folders whose release waits for a commit finish in their repository to end (ADR-0037). */
  const awaitingCommit = new Set<string>();
  /** True while a commit finish holds the folder's repository (any worktree): the folder's next todo
   *  waits, and is released the moment the commit finish ends (one waiter per folder). */
  const commitHeld = (folder: string): boolean => {
    if (!commitFinishInFlight(folder)) return false;
    if (!awaitingCommit.has(folder)) {
      awaitingCommit.add(folder);
      void awaitCommitFinish(folder).then(() => {
        awaitingCommit.delete(folder);
        return pumpAll();
      });
    }
    return true;
  };
  /** Todo id → the company order that submitted it, for the sub-order's `parent_order_id`. In memory:
   *  a todo released after a restart has no parent (its cause is durable on the row). */
  const parents = new Map<number, string>();
  /** Re-derive a todo's thread state after its status changed; best-effort (ADR-0010). */
  const refresh = (deps: DispatchDeps | undefined, cause: Cause | undefined): void => {
    const trace = deps?.trace;
    if (trace && cause) faults.guard("todo.refreshThread", () => trace.refreshThread(cause.threadId), { threadId: cause.threadId });
  };

  // The main lane (ADR-0008) counts only main-lane todos; side lanes (ADR-0057) never hold it.
  const queued = (folder: string) => ledger.listTodos({ folder, statuses: ["queued"], lane: "main" });
  const queueHead = (folder: string, lane: "main" | "side" = "main") => ledger.listTodos({ folder, statuses: ["queued"], lane, limit: 1 })[0];
  const timePausedWork = (folder: string, paused: boolean) => {
    if (q.queueTiming === false) return;
    faults.guard("todo.timingPause", () => ledger.transaction(() => {
      const at = now();
      for (const t of queued(folder)) timing(t.id, paused ? "held" : ["resumed", "queued"], at);
    }), { folder });
  };
  const queuedSide = (folder: string) => ledger.listTodos({ folder, statuses: ["queued"], lane: "side" });
  const failedConflictTodo = (folder: string): number | undefined =>
    ledger.listTodos({ folder, statuses: ["failed"], failure: SESSION_CONFLICT_FAILURE, limit: 1 })[0]?.id;
  const heldConflictTodo = (folder: string): number | undefined =>
    conflictPausedTodo(ledger.todoPaused(folder)?.reason) ?? failedConflictTodo(folder);
  const recordResumedByOrder = (folder: string, project: string, msgId: number | undefined, todoId: number | undefined, ahead: number, cause: Cause | undefined) =>
    ledger.recordEvent("todo_queue_resumed", { folder, data: { project, by: "order", ...(todoId !== undefined ? { todoId } : {}), ahead, msgId }, cause });
  const conflictPauseText = (project: string, conflict: number) =>
    `${project}: session writer conflict — verify the writer has finished, then /todo retry ${conflict}. The project queue remains paused.`;
  /** The one step that clears a project's pause (`resume` and an operator's order share it). It refuses while a failed
   *  writer-conflict todo holds the project: the caller then says so and the pause stays. Records no event itself. */
  const liftPause = (folder: string): { lifted: true } | { lifted: false; conflict: number } => {
    const conflict = heldConflictTodo(folder);
    if (conflict !== undefined && ledger.todoById(conflict)?.status === "failed") return { lifted: false, conflict };
    if (ledger.todoPaused(folder)?.reason === MANUAL_PAUSE_REASON) timePausedWork(folder, false);
    ledger.setTodoPaused(folder, null);
    return { lifted: true };
  };
  const lanesCfg = (): LanesCfg => q.lanes?.() ?? DEFAULT_LANES_CFG;
  /** May a side todo of `folder` start now (the caps, the provider, a hold)? */
  const sideCheck = (folder: string, deps: DispatchDeps, workClass: WorkClass, kind?: LaneKind) => {
    if (heldConflictTodo(folder) !== undefined) return { wait: "session writer conflict" };
    const counts = ledger.runningTodoCounts(folder);
    return canStartSide(
      {
        sideRunning: counts.side,
        hostRunning: counts.host,
        codex: deps.providers?.ownWork === "codex",
        kind,
        hold: holdReason(deps, workClass, now()),
      },
      lanesCfg(),
    );
  };
  /** A customer todo that ended before it ran (ADR-0093): cancelled with the reason, recorded, and the operator is told
   *  on the customer launcher's stream. Never silent. */
  const dropCustomer = (t: TodoRow, text: string, deps: DispatchDeps | undefined, event: string, data: Record<string, unknown>): void => {
    closeUnrun(t.id, "cancelled", text);
    ledger.recordEvent(event, { folder: t.folder, data: { project: t.project, id: t.id, ...data }, cause: t.cause });
    if (deps) void faults.guard("todo.customerDropLine", () => deps.reply(CUSTOMER_CHAT, `✗ customer #${t.id} (${t.project}): ${text}`, t.project), { todo: t.id });
  };
  /** A side todo that cannot be a side lane here (lanes off, Codex, no worktree) joins the main queue —
   *  its work is never lost. */
  /** A PR round that cannot start as its lane (Codex, lanes off, no worktree, a diverged branch) fails with the text:
   *  it never joins the main queue, where it would work on the wrong branch (ADR-0097). The gate raises the next round. */
  const failPrRound = (t: TodoRow, text: string): void => {
    closeUnrun(t.id, "failed", text, { failure: "pr_lane" });
    ledger.recordEvent("todo_pr_round_failed", { folder: t.folder, data: { project: t.project, id: t.id, link: t.prLinkId, round: t.prRound, reason: text }, cause: t.cause });
  };
  const toMainLane = (t: TodoRow, why: string, deps?: DispatchDeps): void => {
    if (t.laneKind === "pr") return failPrRound(t, `Not started: a PR round needs its own lane (${why}).`);
    // Customer work never runs in the main lane (ADR-0093): it is cancelled, not moved.
    if (t.createdBy === "customer") {
      dropCustomer(t, `Not started: customer work never runs in the main lane (${why})`, deps, "todo_lane_moved", { kind: t.laneKind, reason: why, cancelled: true });
      return;
    }
    ledger.updateTodo(t.id, { lane: "main", laneKind: null, status: "queued" });
    ledger.recordEvent("todo_lane_moved", { folder: t.folder, data: { project: t.project, id: t.id, kind: t.laneKind, reason: why }, cause: t.cause });
  };
  /** Where a customer brief of `folder` runs now (ADR-0093): the one pure seam, fed with the queue's own counts. */
  const customerPlace = (folder: string, deps: DispatchDeps, workClass: WorkClass, kind: LaneKind): CustomerPlacement => {
    const counts = ledger.runningTodoCounts(folder);
    return placeCustomerBrief(
      {
        kind,
        codex: deps.providers?.ownWork === "codex",
        ...customerHostFacts(folder, deps),
        gitRepo: git(folder, ["rev-parse", "--git-dir"]) !== undefined,
        running: counts.customer,
        hostRunning: counts.host,
        hold: heldConflictTodo(folder) !== undefined ? "session writer conflict" : holdReason(deps, workClass, now()),
      },
      deps.customerSessions ?? DEFAULT_CUSTOMER_SESSIONS_CFG,
      lanesCfg(),
    );
  };
  /** The launcher a todo may start with: a customer todo only the customer launcher, every other todo only a
   *  launcher that is not the customer path (ADR-0093). Undefined = it waits. */
  const launcherFor = (t: TodoRow, l: TodoLauncher | undefined): TodoLauncher | undefined => {
    if (t.createdBy === "customer") return customerLauncherFn();
    const op = launcher() ?? l;
    return op && op.replyChat !== CUSTOMER_CHAT ? op : undefined;
  };
  const busy = (folder: string) => ledger.hasPendingTodoFinalization(folder) || ledger.runningTodoCounts(folder).main > 0 || projectBusy(registry, folder);
  const tag = (t: TodoRow) => `#${t.id} ${sizeTag(t)} '${todoLabel(t)}'`;
  /** A todo's size moved up during its latest run (ADR-0072). */
  const movedThisRun = (t: TodoRow): SizeUp | undefined =>
    t.sizeUp && t.startedAt !== undefined && t.sizeUp.at >= t.startedAt ? t.sizeUp : undefined;
  // Keep only the two launch decisions beside the todo. Historical ledgers still work:
  // read that todo's event, without hydrating every other project's size history.
  const sizeFacts = (d: Record<string, unknown>) => ({
    trusted: d.chosen !== undefined || d.override !== undefined || d.engine !== undefined || d.trusted === true,
    long: d.long === true,
  });
  const recordSize = (t: TodoRow, facts: Record<string, unknown>) => ledger.transaction(() => {
    ledger.recordEvent("todo_size_set", { folder: t.folder, data: { project: t.project, id: t.id, size: t.size, ...facts }, cause: t.cause });
    ledger.setMeta(`todo-size:v1:${t.id}`, sizeFacts(facts), now());
  });
  const sizeProvenance = (t: TodoRow) => {
    const stored = ledger.getMeta(`todo-size:v1:${t.id}`)?.value as ReturnType<typeof sizeFacts> | undefined;
    if (stored) return stored;
    const events = ledger.listEvents({ kind: "todo_size_set", dataId: t.id, limit: 100000 });
    return { trusted: events.some((e) => sizeFacts(e.data ?? {}).trusted), long: events.some((e) => e.data?.long === true) };
  };
  /** A todo that continues `t`'s work (ADR-0021, ADR-0029, ADR-0057): the same project, thread, lane and
   *  summary, with its size. A quick order that needed a context handoff was not quick: its continuation is
   *  standard, with a size up (rule `handoff`). An answered side question (`keepSize`) keeps the size. */
  const continuationOf = (t: TodoRow, brief: string, o: { keepSize?: boolean } = {}): TodoRow => {
    const handoff = t.size === "quick" && !o.keepSize;
    const next: NewTodo = { project: t.project, folder: t.folder, brief, team: t.team, workClass: t.workClass, createdBy: t.createdBy, cause: t.cause, lane: t.lane, laneKind: t.laneKind, summary: todoLabel(t), size: handoff ? "standard" : t.size, ...(t.sizeBy ? { sizeBy: t.sizeBy } : {}),
        // A PR round's continuation stays that round's: the lane finds its link, the round stays open (ADR-0097).
        ...(t.prLinkId !== undefined && t.prRound !== undefined ? { prLinkId: t.prLinkId, prRound: t.prRound, prCont: true } : {}),
        execution: t.execution, ...(t.goal ? { goal: true } : {}), workKind: t.workKind, acceptance: t.acceptance };
    const attempt = t.orderId ? attempts.get(t.orderId) : undefined;
    const c = ledger.continueTodo(t.id, {...next,summary:next.summary??summarizeBrief(next.brief)}, now(), attempt?.workspace);
    timing(c.id, "queued", c.createdAt);
    const provenance = sizeProvenance(t);
    recordSize(c, { trusted: t.sizeUp?.to === t.size || provenance.trusted, continuationOf: t.id, ...(provenance.long ? { long: true } : {}) });
    const sizeUp: SizeUp | undefined = handoff ? { from: "quick", to: "standard", rule: "handoff", at: now() } : t.sizeUp;
    if (sizeUp) ledger.updateTodo(c.id, { sizeUp });
    return ledger.todoById(c.id) ?? c;
  };
  /** Goal mode's budget (plan v2 T.4), read live; the default when the daemon gives none. */
  const goalCfg = (): GoalModeCfg => q.goalMode?.() ?? DEFAULT_GOAL_MODE_CFG;
  /** The round that just ended (runs in the continuation chain, this one included) and the chain's tokens. */
  const goalChain = (t: TodoRow): { round: number; tokens: number } => {
    let round = 0, tokens = 0;
    const seen = new Set<number>();
    for (let x: TodoRow | undefined = t; x && !seen.has(x.id); x = x.continuationOf === undefined ? undefined : ledger.todoById(x.continuationOf)) {
      seen.add(x.id);
      round++;
      if (x.orderId) tokens += faults.guard("todo.goalTokens", () => totalTokens(ledger.orderTokens(x!.orderId!))) ?? 0;
    }
    return { round, tokens };
  };
  /** Queue transitions are durable before the notice. Invoke the correct launcher immediately
   * with the todo's thread reference, but keep transport latency and failures out of scheduling. */
  const notice = (out: TodoLauncher, t: TodoRow, text: string, type: "result" | "alert" | "ack" = "result"): void => {
    const meta: ReplyMeta = { kind: type === "ack" ? "ack" : "result", folder: t.folder, ...(t.cause ? { cause: t.cause } : {}) };
    faults.contain("todo.notice", () => out.deps.reply(out.replyChat, text, t.project, type === "alert" ? "alert" : undefined, meta), { todo: t.id });
  };

  const findFolder = (project: string, deps?: DispatchDeps): string | undefined => {
    const known = ledger.listTodos({ limit: 200 }).find((t) => t.project === project || t.folder === project);
    if (known) return known.folder;
    return resolveProject(project, deps?.workRoot ?? launcher()?.deps.workRoot ?? q.dispatchOpts?.root, q.dispatchOpts?.desks ?? DESKS_DIR);
  };

  /** Does a run's end send todo `t` back to the queue as big (ADR-0072 §5.4)? A main-lane run that ended in
   *  plan first with no plan of its own waiting, or a side lane moved to big — and only after a good end or a
   *  passing stop (ADR-0027 transient): an operator's /kill or a task failure ends as usual, the row stays big. */
  const requeuesBig = (t: TodoRow, e: { ok: boolean; failure?: string; size?: SizeEnd }): boolean => {
    // Customer work is big from the start and never joins the main queue (ADR-0093).
    if (t.createdBy === "customer") return false;
    // A PR round has no plan gate and must never reach the main folder: it ends as it is (ADR-0097).
    if (t.laneKind === "pr") return false;
    if (!e.ok && !classifyEnd(e.failure).transient) return false;
    if (e.size?.requeue && t.lane === "main") return true;
    return t.lane === "side" && e.size?.size === "big" && !e.size.late;
  };

  /** What the queue will do after todo `t` ends with `ok` (and `failure`, ADR-0027; `size`, ADR-0072) — for
   *  the dispatcher's result. Built before the queue acts on the end, so it says what WILL happen. */
  const nextNote = (t: TodoRow, ok: boolean, failure?: string, size?: SizeEnd): string | undefined => {
    const folder = t.folder;
    // The operator stopped it (ADR-0167): no retry, move-up or pause advice; dispatch says not to retry.
    const stopped = failure === STOPPED_BY_OPERATOR;
    if (!ok && failure === SESSION_CONFLICT_FAILURE) {
      return `[todo] #${t.id} has a session writer conflict — its project queue is paused. Verify the existing writer has finished, then /todo retry ${t.id}; do NOT dispatch a replacement brief.`;
    }
    if (!stopped && requeuesBig(t, { ok, failure, size })) {
      const up = movedThisRun(t);
      return [
        up ? `[size] #${t.id} moved up ${up.from} → ${up.to}: ${sizeReason(up)}.` : undefined,
        t.lane === "side"
          ? `[todo] side #${t.id} stopped: it joins the main queue as big and runs from there with the full flow (plan first) — do NOT dispatch it again.`
          : `[todo] #${t.id} re-queued as big: it runs again by itself with the full flow (plan first) — do NOT dispatch it again.`,
      ].filter(Boolean).join("\n");
    }
    // A transient end with retries left: the todo re-runs by itself — say so, so nobody re-dispatches it.
    if (!ok && classifyEnd(failure).transient && requiresEffectReview(ledger, t, failure)) {
      return `[todo] #${t.id} needs an operator to check for side effects before retrying. Do not dispatch it again.`;
    }
    const again = !ok && classifyEnd(failure).transient ? nextRetry(t.attempts, ladder(), now()) : undefined;
    // A move up in this run (ADR-0072) comes first: the dispatcher sizes its next orders from it.
    const up = movedThisRun(t);
    const sizeLine = up ? `[size] #${t.id} moved up ${up.from} → ${up.to}: ${sizeReason(up)}.` : undefined;
    const retryLine = [
      sizeLine,
      again
        ? `[todo] #${t.id} stopped for a passing reason (${failure}); it is kept and re-runs by itself ${dueIn(again.retryAt - now())} (retry ${t.attempts + 1}/${ladder().length}) — do NOT dispatch it again.`
        : undefined,
    ].filter(Boolean).join("\n") || undefined;
    // A side lane's end says nothing about the main queue it never held (ADR-0057).
    const next = t.lane === "side" ? undefined : queueHead(folder);
    if (!next) return retryLine;
    const waiting = ledger.queuedMainCount(folder);
    const join = (line: string) => (retryLine ? `${retryLine}\n${line}` : line);
    if (ledger.todoPaused(folder) || (!ok && !stopped && !again && q.onFailure() === "pause")) {
      return join(`[todo] queue paused: ${waiting} waiting — resume it with the todo tool when ready.`);
    }
    const more = waiting - 1;
    // The run's handoff may still queue a continuation of it at the head, and the report goes out before that is
    // known: so the head only "starts next" (bug 2026-11-13: "starts now" was false for four runs in a row).
    const when = handoffInFlight(folder)
      ? "starts once the project's handoff note is written (a continuation of this run may run first)"
      : "starts next (a continuation of this run, if its handoff queues one, runs first)";
    return join(`[todo] next: ${tag(next)} ${when}${more ? ` (${more} more queued)` : ""} — no need to dispatch it again.`);
  };

  type LaunchOutcome =
    | { kind: "run"; text: string }
    | { kind: "delivered"; text: string }
    | { kind: "refused"; reason: string; text: string; holder?: HolderRef[]; slots?: Refusal["slots"] };

  /** Spec §5: a brief delivered into the operator's own session stays done, and its line says Neo did not verify it. */
  const unverifiedTail = (t: TodoRow, l: TodoLauncher): string => (l.deps.verify && l.deps.verify.modeFor(t.project) !== "off" ? " — not verified by Neo (your open session)" : "");

  /** The `lane` (and `forkFrom`) a PR-lane todo starts with: its link's branch, the remote that names the repository,
   *  and, on its first run only, the owner's session when `pr.reactions.forkOwner` is on (a retry starts cold). */
  const prLaneOf = (t: TodoRow): Pick<DispatchOpts, "lane" | "forkFrom"> => {
    const link = t.prLinkId !== undefined ? ledger.prLinkById(t.prLinkId) : undefined;
    const remote = link ? remoteFor(t.folder, link.repo) : undefined;
    // No link or remote: dispatch refuses the lane (no branch), and the todo fails with that text.
    if (!link || !remote) return { lane: { kind: "pr", todoId: t.id } };
    const fork = (q.pr?.() ?? DEFAULT_PR_CFG).reactions.forkOwner && t.startedAt === undefined && link.sdkSessionId && link.sdkProvider;
    return {
      lane: { kind: "pr", todoId: t.id, pr: { branch: link.headBranch, remote, linkId: link.id, number: link.number } },
      ...(fork ? { forkFrom: { sessionId: link.sdkSessionId!, provider: link.sdkProvider! } } : {}),
    };
  };

  const parkedChecks = new WeakMap<SessionControl, "scheduled" | "closing">();
  const scheduleParked = q.scheduleParked ?? ((delay: number, wake: () => void) => { setTimeout(wake, delay).unref?.(); });

  /** End the folder's session when it holds the slot for nothing (see `parkedSessionOf`). Run on EVERY refused pass of
   *  the head todo, not only when its wait reason changes: a session that was mid-turn when the todo first waited
   *  settles later, and the reason stays "exclusive run" (eticket-v3 #1821/#1825, waselni #1639). */
  const retireSettledHolder = (t: TodoRow, reason: string): void => {
    if (!SESSION_HOLD_REASONS.has(reason)) return;
    const folder = t.folder;
    // A run waiting for a usage or API limit has no turn in flight, but it is not done with its slot.
    const open = registry.findByFolder(folder);
    // The grace also covers the moment between the reset and the re-send of the held brief.
    if (open && apiWait(ledger, stopOrderId(open), now() - PARKED_GRACE_MS)) return;
    const parked = parkedSessionOf(registry, folder, now(), (id, control, remaining) => {
      if (parkedChecks.has(control)) return;
      parkedChecks.set(control, "scheduled");
      // The timer only requests a normal pass. A new turn, pause, cancellation
      // or changed owner during the grace must be respected at that pass.
      scheduleParked(remaining, () => {
        if (parkedChecks.get(control) !== "scheduled") return;
        parkedChecks.delete(control);
        faults.guard("todo.parkedCheck", () => {
          if (registry.getControl(id) === control) recheckProject(folder);
        }, { folder });
      });
    });
    if (!parked) return;
    faults.guard("todo.retireParked", () => {
      const c = registry.getControl(parked.id);
      if (!c || parkedChecks.get(c) === "closing") return;
      ledger.recordEvent("session_retired_for_queue", { folder: t.folder, data: { project: t.project, todo: t.id, session: parked.id, reason }, cause: t.cause });
      if (c.close) {
        // A tick can win the timer race, or arrive while the stream drains.
        // A failed close remains eligible for the next ordinary check.
        c.close();
        parkedChecks.set(c, "closing");
      } else void requestStop({ ledger, registry, now }, parked.id, { by: { kind: "engine", reason: "its session held the queue with nothing to do" }, code: "queue_retire" });
    }, { todo: t.id });
  };

  /** A refused start keeps its reason (bug 2026-11-12): written in plain words to the todo's wait record,
   *  with one event when it changes, so the reply, `todo list`, `sessions` and the long-wait alert all say
   *  why. Contained: a ledger fault costs the note, never the refusal itself. */
  const refusedWait = (t: TodoRow, reason: string, text: string, holder?: HolderRef[]): LaunchOutcome => {
    // The project's session is parked at a big plan the operator has not answered (ADR-0036/0052). The slot it holds
    // reads as "exclusive run" / "session" to the admission code, but nothing is running and a commit changes nothing:
    // name the real hold, so the card tells the operator to answer the plan (waselni #1510, 26 Nov).
    const hold = SESSION_HOLD_REASONS.has(reason) ? sessionHoldOf(registry, t.folder) : undefined;
    if (hold?.reason === "plan_held") {
      reason = "plan_held";
      text = `Waiting: ${t.project} is held at its big plan ${hold.plan} until you tap Approve & build (or Changes / Drop) on its card. It starts by itself when the hold lifts.`;
    } else if (hold) {
      reason = hold.reason;
      text = `${hold.text} This task stays queued until the project is free.`;
    }
    // A session parked between turns holds the slot: end it (it stays resumable) so the next pass admits the todo.
    if (!hold) retireSettledHolder(t, reason);
    writeWait(t, reason, text, holder);
    return { kind: "refused", reason, text, holder };
  };
  /** What a refused admission says: a full host counts its slots; the holders are rendered beside it. */
  const admissionText = (r: Refusal): string => r.slots
    ? `Waiting: ${r.slots.used} of ${r.slots.cap} slots in use. It starts by itself when that clears.`
    : waitWords(r.wait);
  const notStarted = (r: Refusal): string => (r.holder ? admissionText(r) : `Not started: ${r.wait}.`);

  /** Waits that every todo on the host shares. They change the reason, not who holds the folder. */
  const GLOBAL_HOLDS: ReadonlySet<string> = new Set(["engine reloading", "API cooldown", "interactive reserve", "engine_draining", "api_cooldown", "interactive_reserve", "draining", "cooldown"]);
  const SESSION_WAITS: ReadonlySet<string> = new Set(["plan_held", "tool_approval", "background_task", "busy", "closing"]);
  /** Who holds the folder now, from the ledger's admission owners and the running main sessions. */
  const folderHolders = (folder: string): HolderRef[] => holderRefs([
    ...ledger.mainAdmissionOwners().filter((o) => o.folder === folder && o.main),
    ...registry.list()
      .filter((s) => s.status === "running" && !s.lane && !s.mainWorkspace && s.order.folder === folder)
      .map((s) => ({ key: `order:${s.id}` })),
  ], { ledger, registry, now: now() });
  /** The holder of a wait that no admission refusal named (ADR-0167). */
  const holderFor = (t: TodoRow, reason: string): HolderRef[] | undefined => {
    const at = now(), ctx = { ledger, registry, now: at };
    if (reason === "handing off" || reason === "handoff") return [{ kind: "handoff", key: `handoff:${t.folder}`, since: at }];
    if (reason === "finishing a commit" || reason === "commit_finish") {
      return commitFinishHolds(t.folder).map((h) => ({ kind: "commit", key: `commit:${h.folder}`, since: h.since }));
    }
    // A reload or cooldown keeps the holder already known, while it is still backed.
    if (GLOBAL_HOLDS.has(reason)) return readTodoWait(ledger, t.id)?.holder?.filter((h) => readHolder(h, holderView(), at).state !== "leftover");
    // Without an admission adapter there are no `facts()` to name owners from.
    return SESSION_WAITS.has(reason) || (!q.mainWorkspace && HOLDER_WAITS.has(reason)) ? folderHolders(t.folder) : undefined;
  };
  const holderShared: Partial<HolderDeps> = {
    ...q.holder,
    live: (ref) => (!!ref.orderId && live.has(ref.orderId)) || (ref.todoId !== undefined && q.mainWorkspace?.preparing(ref.todoId) === true),
  };
  shareHolderDeps(registry, holderShared);
  const holderView = (): HolderDeps => holderDeps({ ledger, registry, ...holderShared });
  const writeWait = (t: TodoRow, reason: string, text: string, holder?: HolderRef[]): void => {
    faults.guard("todo.waitNote", () => {
      // A launch can end after the todo was cancelled (it waited on a handoff): only a still-queued todo waits.
      if (ledger.todoById(t.id)?.status !== "queued") return;
      const r = noteTodoWait(ledger, t.id, reason, text, now(), holder ?? holderFor(t, reason));
      if (r.changed) {
        ledger.recordEvent("todo_wait", { folder: t.folder, data: { project: t.project, id: t.id, reason, text: r.wait.text }, cause: t.cause });
        // One log line per change, so a stall shows in neo.log and not only in the ledger (R.6, 2026-11-19).
        console.log(`  todo-wait -> ${t.project} #${t.id} ${reason}: ${r.wait.text.slice(0, 240)}`);
      }
    }, { todo: t.id });
  };
  const resolveWaitAlert = (t: TodoRow): void => {
    const row = ledger.attentionByKey(t.project, "verify", "todo_wait", `todo:${t.id}`);
    if (row && row.resolvedAt === undefined) ledger.updateAttention(row.id, { resolvedAt: now() });
  };
  /** The todo started, ended or was cancelled: forget its wait and close its long-wait alert. */
  const settleWait = (t: TodoRow): void => {
    faults.guard("todo.waitSettle", () => {
      clearTodoWait(ledger, t.id);
      resolveWaitAlert(t);
    }, { todo: t.id });
  };

  const parkPrivatePlan = (t: TodoRow, hold: NonNullable<ReturnType<typeof privatePlanHold>>, at: number): string => {
    const result = hold.decisionId
      ? `Private plan #${hold.plan.id} still needs approval. Its writer has stopped. Cancel the plan and request a fresh review in the project.`
      : `Private plan #${hold.plan.id} still needs approval. Its review is unavailable. Cancel this todo to start a fresh review.`;
    ledger.transaction(() => {
      ledger.updateTodo(t.id, {
        status: hold.decisionId ? "waiting" : "failed", waitingOn: hold.decisionId ?? null,
        result, failure: hold.decisionId ? null : "plan_held", endedAt: at, retryAt: null,
      });
      ledger.recordEvent("todo_waiting_plan", { at, orderId: t.orderId, folder: t.folder, cause: t.cause,
        data: { id: t.id, project: t.project, planId: hold.plan.id, decisionId: hold.decisionId } });
    });
    timing(t.id, "held", at, t.orderId);
    settleWait(t);
    return result;
  };

  /** Reuse the queue's one attention card per todo, including its retry and close lifecycle. */
  const holdForReview = (t: TodoRow, failure: "no_progress" | "reclaim_held" | "effect_unknown", at: number) => {
    const reason = failure === "no_progress" ? HELPER_STOP
      : failure === "effect_unknown" ? "This attempt may already have applied a sensitive change." : "Automatic recovery is disabled.";
    const detail = `${reason} Check the work already done, then run /todo retry ${t.id}.`;
    ledger.updateTodo(t.id, { status: "failed", endedAt: at, result: detail, retryAt: null, failure });
    raise(ledger, {
      project: t.project, folder: t.folder, source: "verify", kind: "todo_wait", key: `todo:${t.id}`, severity: "high",
      title: `#${t.id} needs review before retrying`, detail, facts: { todo: t.id, reason: failure, text: detail },
    }, at);
    ledger.recordEvent(`todo_${failure}`, { at, orderId: t.orderId, folder: t.folder, data: { id: t.id, attempt: t.attempts + 1 } });
  };

  // ---- Best of N (plan v2 Q.4, ADR-0120) ----
  // An eligible execution todo runs as N attempts: the original row is attempt 1, each other attempt is a sibling row
  // (`bestOf`) with its own W8 worktree. Each attempt runs and is verified as usual, but its end and its workspace
  // finalization wait for the pick: only the kept attempt is finished (one set of todo effects) and may import; every
  // other attempt is cancelled and its worktree removed through W8's discard. Off: `forkBestOfN` returns at once.
  interface GroupMember {
    refusedApproval(): void;
    ended(end: TodoEnd): void;
    finalized(captured: TodoAttempt, result: FinalizationResult): void;
  }
  interface GroupApproval { receipt: BuildReceipt; live(): boolean }
  interface GroupAttempt { claim: MainClaim; prepared: PreparedMainWorkspace; member?: GroupMember; approval?: GroupApproval }
  interface Sibling { t: TodoRow; claim: MainClaim; prepared?: PreparedMainWorkspace }
  const cancelSibling = (row: TodoRow, text: string): void => {
    const cur = ledger.todoById(row.id);
    if (cur && (cur.status === "queued" || cur.status === "running" || cur.status === "retry")) closeUnrun(row.id, "cancelled", text);
    settleWait(row);
  };
  /** The sibling attempts of `t`, claimed and prepared, or undefined to run once (the reason is one event). */
  type Fork = { siblings: Sibling[]; siblingWaitMs: number; changedLines?: BestOfNQueueSeam["changedLines"] };
  const forkBestOfN = async (t: TodoRow, l: TodoLauncher): Promise<Fork | undefined> => {
    const seam = q.bestOfN?.();
    if (!seam?.cfg.enabled || !q.mainWorkspace || t.bestOf !== undefined) return undefined;
    const once = (reason: string): undefined => {
      ledger.recordEvent("todo_best_of_n_once", { folder: t.folder, data: { project: t.project, id: t.id, reason }, cause: t.cause });
      return undefined;
    };
    // One plan, one plan card (decision 2): only the execution todo of an approved plan forks. A goal, batch, PR-round or
    // change-set todo carries state a sibling row would not: it runs once.
    if (t.planId === undefined) return once("not the execution todo of an approved plan");
    if (t.goal || t.prLinkId !== undefined || t.changesetLegId !== undefined || ledger.dispatchBatchForTodo(t.id)) return once("goal, batch, PR or change-set work runs once");
    const f = faults.guard("todo.bestOfNFacts", () => seam.facts(t), { todo: t.id });
    if (!f) return once("a fact could not be read");
    const plan = bestOfNPlan(seam.cfg, { ...f, slots: { configured: f.configuredSlots, placeable: f.configuredSlots } });
    if (plan.n < 2) return once(plan.reason);
    // The extra attempts are background work: a held background (the interactive reserve, a cooldown) runs it once.
    const hold = holdReason(l.deps, "background", now());
    if (hold) return once(`background work is held: ${hold}`);
    const siblings: Sibling[] = [];
    const undo = async (reason: string): Promise<undefined> => {
      for (const s of siblings) { cancelSibling(s.t, `best of N: not run — ${reason}`); await q.mainWorkspace!.refused(s.claim); }
      return once(reason);
    };
    try {
    for (let k = 2; k <= plan.n; k++) {
      const row = ledger.addTodo(siblingTodo(t, t.brief, k, plan.n), now());
      timing(row.id, "queued", row.createdAt);
      timing(row.id, "eligible");
      // No await between the row and its claim: the release loop skips a row that is preparing.
      const c = q.mainWorkspace.claim(row, admissionHolds(row, l), () => admissionHolds(row, l));
      if ("wait" in c || c.placement !== "worktree") {
        cancelSibling(row, "best of N: not run — W8 could not place this attempt");
        if (!("wait" in c)) await q.mainWorkspace.refused(c);
        return undo(`W8 cannot place ${plan.n} worktrees (${"wait" in c ? c.wait : "canonical placement"})`);
      }
      timing(row.id, "claimed");
      siblings.push({ t: row, claim: c });
    }
    for (const s of siblings) {
      const p = await q.mainWorkspace.prepare(s.claim);
      if (!p || "wait" in p) return undo(`W8 could not prepare attempt #${s.t.id} (${p ? p.wait : "canonical placement"})`);
      s.prepared = p;
    }
    } catch (e) {
      faults.report("todo.bestOfNFork", e, { todo: t.id });
      return undo("an engine fault while placing the attempts (reported)");
    }
    ledger.recordEvent("todo_best_of_n_fork", { folder: t.folder, data: { project: t.project, id: t.id, n: plan.n, reason: plan.reason, attempts: [t.id, ...siblings.map((s) => s.t.id)] }, cause: t.cause });
    return { siblings, siblingWaitMs: seam.cfg.siblingWaitMs, ...(seam.changedLines ? { changedLines: seam.changedLines.bind(seam) } : {}) };
  };
  /** Run the attempts, pick one through `runBestOfN`, finish the kept one and discard the rest. Returns attempt 1's
   *  launch outcome at once; the pick happens in the background when the attempts end. */
  const runGroup = async (t: TodoRow, l: TodoLauncher, quiet: boolean, first: GroupAttempt, fork: Fork, receipt: BuildReceipt): Promise<LaunchOutcome> => {
    type Slot = { i: number; t: TodoRow; claim: MainClaim; prepared: PreparedMainWorkspace; end?: TodoEnd;
      fin?: { captured: TodoAttempt; result: FinalizationResult }; role?: "keep" | "discard"; settled?: boolean; aborted?: boolean; approvalRefused?: boolean;
      resolve(f: AttemptFacts): void; reject(e: unknown): void; done: Promise<AttemptFacts> };
    const slot = (i: number, row: TodoRow, claim: MainClaim, prepared: PreparedMainWorkspace): Slot => {
      const s = { i, t: row, claim, prepared } as Slot;
      s.done = new Promise<AttemptFacts>((res, rej) => { s.resolve = res; s.reject = rej; });
      return s;
    };
    const slots = [slot(1, t, first.claim, first.prepared), ...fork.siblings.map((x, k) => slot(k + 2, x.t, x.claim, x.prepared!))];
    const resetRootReview = () => {
      ledger.transaction(() => {
        cancelSibling(t, "Best of N ended without a usable attempt. Review the current plan before building again.");
        takeBackPlan(t, l.deps, receipt);
      });
      refresh(l.deps, t.cause);
    };
    const settle = async (s: Slot): Promise<void> => {
      if (s.settled || !s.fin || !s.role) return;
      s.settled = true;
      const { captured, result } = s.fin, end = s.end;
      const usable = (slot: Slot) => !slot.aborted && !slot.approvalRefused && slot.end?.ok === true;
      if (s.role === "keep") {
        // The kept attempt's end gets today's full effects, once (finish reads its own row by the order id).
        const renewed = s.i === 1 && (s.approvalRefused || (s.aborted && slots.some(member => member.approvalRefused)));
        if (renewed) {
          live.delete(captured.orderId);
          resetRootReview();
        } else if (end) await finish(end, l, s.i === 1 ? receipt : undefined);
        else if (ledger.todoById(s.t.id)?.status === "running") closeUnrun(s.t.id, "failed", "best of N: no attempt reported an end");
        // A crash before settlement must still recover this row as a sibling.
        if (s.i > 1 && ledger.todoById(s.t.id)?.status === "done") ledger.updateTodo(s.t.id, { bestOf: null });
        await q.mainWorkspace!.finalized(captured, result, { success: !renewed && end?.ok === true,
          verified: ledger.todoById(captured.todoId)?.status === "done" && ["ready", "no_change_needed"].includes(end?.verdict?.verdict ?? ledger.orderFacts(captured.orderId).verdict ?? ""), headSha: end?.workspace?.headSha });
      } else {
        live.delete(captured.orderId);
        if (s.i === 1 && s.approvalRefused && !slots.some(member => member.role === "keep" && usable(member))) resetRootReview();
        await q.mainWorkspace!.finalized(captured, result, { success: false, verified: false, discard: true });
      }
      await q.onFinalized?.();
      await pumpAll();
    };
    const member = (s: Slot): GroupMember => ({
      refusedApproval: () => { s.approvalRefused = true; },
      ended: (end) => { s.end = end; },
      finalized: (captured, result) => {
        s.fin = { captured, result };
        if (s.role) { void settle(s).catch((e) => faults.report("todo.bestOfNSettle", e, { todo: s.t.id })); return; }
        if (s.approvalRefused) {
          s.resolve(attemptFactsFor(ledger, s.i, undefined, undefined));
          return;
        }
        // The changed lines are read now, while the worktree still exists (a discard removes it). A failed read is
        // reported and leaves the measure absent; it never holds the pick (`runBestOfN`'s sibling wait still bounds it).
        const measure = fork.changedLines
          ? fork.changedLines(s.prepared).catch((e) => { faults.report("todo.bestOfNChangedLines", e, { todo: s.t.id }); return undefined; })
          : Promise.resolve(undefined);
        void measure.then((lines) => s.resolve(attemptFactsFor(ledger, s.i, captured.orderId, s.end, lines)));
      },
    });
    const attempt = (s: Slot): GroupAttempt => ({
      claim: s.claim, prepared: s.prepared, member: member(s),
      approval: { receipt, live: () => !s.role && !s.settled && !s.aborted },
    });
    const outcome = await launch(t, l, quiet, attempt(slots[0]!));
    if (outcome.kind !== "run") {
      for (const s of slots.slice(1)) { cancelSibling(s.t, "best of N: not run — attempt 1 did not start"); await q.mainWorkspace!.refused(s.claim); }
      return outcome;
    }
    const n = slots.length;
    void runBestOfN(n, {
      start: (i) => {
        const s = slots[i - 1]!;
        if (i > 1) void launch(s.t, l, true, attempt(s))
          .then((o) => { if (o.kind !== "run") s.reject(new Error(o.kind === "refused" ? o.reason : o.kind)); }, (e) => s.reject(e));
        return { done: s.done, abort: () => {
          s.aborted = true;
          const id = ledger.todoById(s.t.id)?.orderId;
          if (id && registry.getControl(id)) void requestStop({ ledger, registry, now }, id, { by: { kind: "engine", reason: "another attempt was chosen" }, code: "superseded", todoId: s.t.id });
        } };
      },
      keep: async (i) => {
        const s = slots[i - 1]!;
        s.role = "keep";
        // A sibling kept: it becomes the order's todo. The original row's links (plan, notes, legs) move to it.
        if (i > 1) carryLinks(t.id, s.t.id);
        // A fault in the kept attempt's settlement is reported; the other attempts are still discarded.
        try { await settle(s); } catch (e) { faults.report("todo.bestOfNKeep", e, { todo: s.t.id }); }
      },
      discard: async (i) => {
        const s = slots[i - 1]!;
        s.role = "discard";
        const kept = slots.find((x) => x.role === "keep");
        cancelSibling(s.t, `best of ${n}: discarded — attempt ${kept?.i ?? "?"}${kept ? ` (#${kept.t.id})` : ""} was kept`);
        await settle(s);
      },
      alert: (text) => void faults.guard("todo.bestOfNAlert", () => l.deps.reply(l.replyChat, `${t.project}: #${t.id} ${text}`, t.project, "alert"), { todo: t.id }),
    }, { siblingWaitMs: fork.siblingWaitMs }).then((r) => {
      ledger.recordEvent("todo_best_of_n_picked", { folder: t.folder, data: { project: t.project, id: t.id, winner: slots[r.winner - 1]!.t.id, attempt: r.winner, reason: r.reason, facts: r.facts }, cause: t.cause });
    }).catch((e) => faults.report("todo.bestOfN", e, { todo: t.id }));
    return outcome;
  };

  /** Start one todo through dispatchToProject, recording what happened on the row. */
  const launch = async (t: TodoRow, l: TodoLauncher, quiet: boolean, pre?: GroupAttempt): Promise<LaunchOutcome> => {
    const privateHold = privatePlanHold(ledger, t);
    if (privateHold) return { kind: "refused", reason: "plan_held", text: parkPrivatePlan(t, privateHold, now()) };
    const ordinaryPlan = t.planId !== undefined && storedWizardPlan(ledger, t.planId) === undefined;
    const group = pre?.approval;
    const admissionReceipt = group?.receipt ?? (ordinaryPlan ? planBuildReceipt(t.id) : undefined);
    const rootId = group?.receipt.todoId ?? t.id;
    const requiresPlanApproval = ordinaryPlan || group !== undefined;
    const planCfg = l.deps.plans ?? DEFAULT_PLANS_CFG;
    let refusedBeforeSdk = false;
    const stalePlan = (runningOrder?: string): boolean => {
      if (!requiresPlanApproval) return false;
      const current = ledger.todoById(t.id);
      const root = rootId === t.id ? current : ledger.todoById(rootId);
      const row = root?.planId === undefined ? undefined : ledger.planById(root.planId);
      const receipt = planBuildReceipt(rootId);
      const ownerMatches = runningOrder === undefined ?
        current?.status === "queued" && current.startedAt === undefined && current.orderId === undefined && !ledger.hasOrderForTodo(t.id) :
        current?.status === "running" && current.orderId === runningOrder && ledger.orderFacts(runningOrder).todoId === t.id;
      const groupMatches = !group || group.live() && (rootId === t.id ||
        current?.bestOf === rootId && current.planId === undefined && root?.status === "running" &&
        root.orderId !== undefined && ledger.orderFacts(root.orderId).todoId === rootId);
      return !current || !root || !ownerMatches || !groupMatches || current.folder !== t.folder || current.planId !== t.planId ||
        !row || row.status !== "executing" || row.todoId !== rootId || row.folder !== t.folder || row.project !== t.project ||
        current.lane !== "main" || (root.execution !== "exclusive" && root.execution !== "auto") ||
        root.createdBy !== "operator" || receipt?.todoId !== rootId ||
        !matchesPlanApproval(admissionReceipt, receipt) ||
        !matchesPlanApproval(exactPlanApproval({ ledger, cfg: planCfg }, row, row.version), receipt);
    };
    const refuseStalePlan = (): Extract<LaunchOutcome, { kind: "refused" }> => {
      const text = "The approved plan version changed. Review it again before building.";
      if (ledger.todoById(t.id)?.status === "queued") {
        ledger.transaction(() => {
          closeUnrun(t.id, "cancelled", text);
          takeBackPlan(t, l.deps);
          settleWait(t);
        });
      }
      return { kind: "refused", reason: "plan_version_changed", text };
    };
    if (stalePlan()) {
      if (pre) await q.mainWorkspace?.refused(pre.claim);
      return refuseStalePlan();
    }
    // A best-of-N sibling row is started only by its live group (ADR-0120). Found on its own (after a restart, or its
    // group already ended), it is cancelled: it never runs, and so never lands, alone.
    if (t.bestOf !== undefined && !pre) {
      closeUnrun(t.id, "cancelled", `best of N: attempt of #${t.bestOf} without its group (an engine restart); not run`);
      ledger.recordEvent("todo_best_of_n_orphan", { folder: t.folder, data: { project: t.project, id: t.id, of: t.bestOf }, cause: t.cause });
      settleWait(t);
      return { kind: "refused", reason: "best_of_n_orphan", text: "Not started: a best-of-N attempt without its group." };
    }
    // The origin check (ADR-0093): a customer todo starts only with the customer launcher, any other todo
    // never with it. Checked here, the one launch point, so no caller can get it wrong.
    if ((t.createdBy === "customer") !== (l.replyChat === CUSTOMER_CHAT)) {
      ledger.recordEvent("todo_launch_refused", { folder: t.folder, data: { project: t.project, id: t.id, reason: "launcher_origin" }, cause: t.cause });
      return { kind: "refused", reason: "launcher_origin", text: "Not started: this todo's origin does not match the launcher." };
    }
    const ci = ciAdmission(ledger, t, now());
    const portfolioCurrent = (todo: TodoRow) => {
      const incident = todo.incidentId === undefined ? undefined : ledger.incidentById(todo.incidentId);
      if (incident && isMonitorIncident(incident) && !monitorVerification(l.deps.verify, todo.project)) return "stale";
      return portfolioAdmission(ledger, todo, l.deps.workRoot ?? q.dispatchOpts?.root, now(), registry);
    };
    const portfolio = portfolioCurrent(t);
    const cancelStalePortfolio = (): Extract<LaunchOutcome, { kind: "refused" }> => {
      const text = "The portfolio assignment changed. Review it in Workspace before starting more work.";
      closeUnrun(t.id, "cancelled", text);
      ledger.recordEvent("portfolio_assignment_stale", { data: { project: t.project, todoId: t.id } });
      settleWait(t);
      return { kind: "refused", reason: "portfolio_stale", text };
    };
    if (portfolio === "stale") return cancelStalePortfolio();
    if (portfolio === "current" && !q.mainWorkspace && registry.findByFolder(t.folder)?.status === "running")
      return { kind: "refused", reason: "portfolio_session_open", text: "The portfolio task waits for its own order." };

    const cancelStaleCi = (): Extract<LaunchOutcome, { kind: "refused" }> => {
      const text = "The CI assignment expired or changed. Review the current failure before starting another task.";
      closeUnrun(t.id, "cancelled", text);
      ledger.recordEvent("workspace_goal_stale", { folder: t.folder, data: { project: t.project, id: t.id } });
      settleWait(t);
      return { kind: "refused", reason: "goal_stale", text };
    };
    if (ci === "stale") return cancelStaleCi();
    if (ci === "current" && registry.findByFolder(t.folder)?.status === "running")
      return { kind: "refused", reason: "ci_session_open", text: "The CI task needs its own verified order. It waits for this session." };
    // A change-set leg is never delivered into an open session: a delivered brief ends `done` with no verdict Neo can
    // check (W6 review). It stays queued until the session is gone and a fresh run can take it.
    if (t.changesetLegId !== undefined && registry.findByFolder(t.folder)?.status === "running") {
      ledger.recordEvent("todo_launch_refused", { folder: t.folder, data: { project: t.project, id: t.id, reason: "leg_session_open" }, cause: t.cause });
      return { kind: "refused", reason: "leg_session_open", text: "Not started: a session is open in this project, and a change-set step is never delivered into one. It waits." };
    }
    // A main-queue PR round runs in the project folder, which must be on the PR's branch NOW: the operator may have
    // switched it while the round waited (ADR-0097). Else the round is taken back (events new, round released) and
    // the todo fails with the branches named; nothing runs on the wrong branch.
    const checkPrBranch = () => {
      if (t.prLinkId === undefined || t.laneKind === "pr") return;
      const link = ledger.prLinkById(t.prLinkId);
      const on = (q.branchOf ?? branchOf)(t.folder);
      if (link && on !== link.headBranch) {
        const text = `Not started: this PR round needs ${t.folder} on branch ${link.headBranch}, but it is on ${on ?? "no branch"}. The round was taken back; its events wait for the next one.`;
        closeUnrun(t.id, "failed", text, { failure: "pr_branch" });
        if (t.prRound !== undefined) ledger.releasePrRound(t.prLinkId, t.prRound, now());
        ledger.recordEvent("todo_pr_round_failed", { folder: t.folder, data: { project: t.project, id: t.id, link: t.prLinkId, round: t.prRound, reason: text }, cause: t.cause });
        return { kind: "refused" as const, reason: "pr_branch", text };
      }
    };
    const wrongBranch = checkPrBranch();
    if (wrongBranch) return wrongBranch;
    // Durable private ancestry never falls through to the canonical serial launcher on reboot.
    if(t.lane==='main' && !q.mainWorkspace && ledger.mainWorkspaceForTodo(t.id))return {kind:'refused',reason:'main_workspace_unavailable',text:'Not started: the owned workspace adapter is unavailable.'};
    let claim: MainClaim | undefined = pre?.claim;
    let prepared: PreparedMainWorkspace | undefined = pre?.prepared;
    if(t.lane==='main' && q.mainWorkspace && !pre) {
      timing(t.id, "eligible");
      const claimed=q.mainWorkspace.claim(t,admissionHolds(t,l),()=>admissionHolds(t,l));
      if('wait' in claimed)return {kind:'refused',reason:claimed.wait,text:notStarted(claimed),holder:claimed.holder,slots:claimed.slots};
      claim=claimed;
      timing(t.id, "claimed");
      try {
        const p=await q.mainWorkspace.prepare(claim);
        if(p && 'wait' in p) { await q.mainWorkspace.refused(claim);return refusedWait(t,p.wait,notStarted(p),p.holder); }
        prepared=p;
        const freshHold=holdReason(l.deps,t.workClass,now());
        const check=q.mainWorkspace.recheck(claim);
        if(freshHold || check) { await q.mainWorkspace.refused(claim);return refusedWait(t,freshHold??check!.wait,freshHold?`Not started: ${freshHold}.`:notStarted(check!),freshHold?undefined:check!.holder); }
      } catch(e) {await q.mainWorkspace.refused(claim);throw e;}
      // Best of N (ADR-0120): only a prepared worktree attempt forks. Off: `forkBestOfN` reads nothing more.
      if (claim.placement === "worktree" && prepared && portfolio !== "current" && !stalePlan()) {
        let siblings: Awaited<ReturnType<typeof forkBestOfN>>;
        try { siblings=await forkBestOfN(t,l); } catch(e) { await q.mainWorkspace.refused(claim);throw e; }
        if (siblings && admissionReceipt) return runGroup(t, l, quiet, { claim, prepared }, siblings, admissionReceipt);
      }
    }
    // A best-of-N attempt was placed before its siblings were: the holds and W8 placement are read again now.
    if(pre && q.mainWorkspace && claim) {
      const global=holdReason(l.deps,t.workClass,now()),check=global?undefined:q.mainWorkspace.recheck(claim);
      const held=global??check?.wait;
      if(held) { await q.mainWorkspace.refused(claim);return refusedWait(t,held,check?notStarted(check):`Not started: ${held}.`,check?.holder); }
    }
    if (claim && ci === "current" && ciAdmission(ledger, t, now()) !== "current") {
      await q.mainWorkspace!.refused(claim);
      return cancelStaleCi();
    }
    if (portfolio === "current" && portfolioCurrent(t) !== "current") {
      if (claim) await q.mainWorkspace!.refused(claim);
      return cancelStalePortfolio();
    }
    if (stalePlan() || (requiresPlanApproval && prepared && !l.deps.mainWorkspaceRuntime)) {
      if (claim) await q.mainWorkspace!.refused(claim);
      return refuseStalePlan();
    }
    if (!claim) timing(t.id, ["eligible", "claimed"]);
    waitsNoted.delete(t.id);
    let outcome: "run" | "delivered" | undefined;
    let refused = "";
    let admission: Refusal | undefined;
    // A todo that ran before (an automatic retry, or the operator's re-run of a failed one) is told so
    // (ADR-0027); the stored brief never changes.
    const brief = t.startedAt !== undefined ? retryBrief(t, ladder().length) : t.brief;
    const requiresFinalization=!!claim || !!ledger.dispatchBatchForTodo(t.id);
    let captured: TodoAttempt | undefined;
    const scopedPlanMatches = (orderId: string, read?: (path: string, maxBytes: number) => string | undefined,
      workspace?: TodoAttempt["workspace"]): boolean => {
      if (!prepared) return !read && !workspace;
      if (!admissionReceipt || !read || !workspace || captured?.orderId !== orderId ||
          workspace.rootTodoId !== prepared.rootTodoId || workspace.currentTodoId !== t.id ||
          workspace.generation !== prepared.generation) return false;
      const owner = ledger.mainWorkspaceForTodo(t.id);
      if (!owner || owner.orderId !== orderId || owner.state !== "running" || owner.rootTodoId !== workspace.rootTodoId ||
          owner.currentTodoId !== t.id || owner.generation !== workspace.generation ||
          owner.path !== prepared.path || owner.projectFolder !== admissionReceipt.folder) return false;
      try {
        const content = read(admissionReceipt.path, planCfg.maxBytes);
        return typeof content === "string" && Buffer.byteLength(content, "utf8") <= planCfg.maxBytes &&
          exactPlanHash(content) === admissionReceipt.sha256;
      } catch {
        return false;
      }
    };
    let text: string;
    try { text = await dispatchToProject(t.folder, brief, l.deps, l.replyChat, {
      ...q.dispatchOpts,
      root: l.deps.workRoot ?? q.dispatchOpts?.root,
      team: t.team,
      workClass: t.workClass,
      cause: t.cause,
      parentOrderId: parents.get(t.id),
      ...(t.lane === "side" && t.laneKind === "pr" ? prLaneOf(t) : t.lane === "side" && t.laneKind ? { lane: { kind: t.laneKind, todoId: t.id } } : {}),
      size: t.size,
      ...(() => {
        const size = sizeProvenance(t);
        return {
          // A "1M for this order" flag (recorded only on a big todo) is an explicit choice of big, so it is trusted (ADR-0122).
          trustedSize: t.sizeUp?.to === t.size || size.trusted || (size.long && t.size === "big"),
          ...(size.long ? { longContext: true } : {}),
        };
      })(),
      todoId: t.id,
      ...(prepared ? {mainWorkspace:prepared} : {}),
      approvedWizardPlan: portfolio === "current" && t.planId !== undefined,
      workKind: dispatchWorkKind(t),
      acceptance: t.acceptance,
      hooks: {
        quietStart: quiet,
        // A checkout scan or handoff leaves time for another session, branch
        // change or operator command. Subscribe to any new sibling commit hold.
        recheckLaunch: (!prepared || portfolio === "current" || requiresPlanApproval) && t.lane === "main" && t.status === "queued" ? () => {
          const fresh = ledger.todoById(t.id);
          if (fresh?.status !== "queued" || fresh.folder !== t.folder || fresh.orderId !== t.orderId)
            return { reason: "stale_workspace_claim", text: "This task left the queue during preparation." };
          const reason = ledger.todoPaused(t.folder) || (!claim && heldConflictTodo(t.folder) !== undefined) ? "paused"
            : commitHeld(t.folder) ? "finishing a commit"
            : holdReason(l.deps, t.workClass, now()) ?? (claim && (admission = q.mainWorkspace?.recheck(claim))?.wait);
          if (reason) return { reason, text: admission?.wait === reason ? admissionText(admission) : waitWords(reason) };
          if (ci === "current" && ciAdmission(ledger, fresh, now()) !== "current") return cancelStaleCi();
          if (portfolio === "current" && portfolioCurrent(fresh) !== "current") return cancelStalePortfolio();
          if (stalePlan()) return refuseStalePlan();
          if (requiresPlanApproval && registry.findByFolder(t.folder)?.status === "running") return { reason: "busy", text: "The plan build waits for its own order." };
          return checkPrBranch();
        } : undefined,
        ...(requiresPlanApproval ? { beforeSdkStart: (orderId: string,
          read?: (path: string, maxBytes: number) => string | undefined, workspace?: TodoAttempt["workspace"]) => {
          if (!stalePlan(orderId) && scopedPlanMatches(orderId, read, workspace)) return;
          refusedBeforeSdk = true;
          pre?.member?.refusedApproval();
          return { reason: "plan_version_changed", text: "The approved plan version changed. Review it again before building." };
        } } : {}),
        // A transfer can spend most of a minute writing its note before
        // admission. Explain that wait now without releasing the claim.
        onPreparingHandoff: () => writeWait(t, "handing off", waitWords("handing off")),
        onQueuePhase: (phase) => {
          if (!captured || q.queueTiming === false) return;
          if (!live.has(captured.orderId)) {
            // Observe checks run after queue release. A newer attempt always wins.
            if (phase !== "verifying" && phase !== "verified" && phase !== "closed") return;
            const current = ledger.todoById(t.id);
            if (current?.orderId !== captured.orderId || current.status !== "done") return;
          }
          timing(t.id, phase, now(), captured.orderId);
        },
        onLaunched: (orderId, mode, registryId) => {
          outcome = mode;
          if (mode === "run") {
            live.add(orderId);
            captured=Object.freeze({todoId:t.id,orderId,...(prepared?{workspace:Object.freeze({rootTodoId:prepared.rootTodoId,currentTodoId:t.id,generation:prepared.generation})}:{})});
            if(claim) q.mainWorkspace!.launched(claim,captured);
            else if(requiresFinalization && !ledger.requireTodoFinalization(captured,now()))throw Error('todo_finalization_unavailable');
            if(requiresFinalization)attempts.set(orderId,captured);
            // Dispatch already recorded the running todo. Bind its exact registry
            // entry before another claim counts the two identities as two workers.
            if (claim && !q.mainWorkspace!.adopt(claim, orderId, registryId)) throw Error("stale_workspace_claim");
          }
          ledger.updateTodo(
            t.id,
            mode === "run"
              ? { status: "running", orderId, startedAt: now(), retryAt: null }
              : {
                  status: "done",
                  orderId,
                  startedAt: now(),
                  endedAt: now(),
                  result: `delivered into the operator's open session — its result streams to the operator only${unverifiedTail(t, l)}`,
                },
          );
          if (mode === "delivered") timing(t.id, "closed", now(), orderId);
        },
        onRefused: (reason) => void (refused = reason),
        resultNote: (ok, failure, size) => nextNote(ledger.todoById(t.id) ?? t, ok, failure, size),
        onEnd: (end) => {
          if(captured && (end.orderId!==captured.orderId || ledger.todoById(captured.todoId)?.orderId!==captured.orderId || ledger.todoById(captured.todoId)?.status!=="running"))return;
          // A best-of-N attempt's end waits for the pick: only the kept attempt is finished (ADR-0120).
          if(pre?.member){pre.member.ended(end);return;}
          if(requiresFinalization && captured)ends.set(captured.orderId,end);
          return finish(end, l, refusedBeforeSdk ? admissionReceipt : undefined);
        },
        ...(requiresFinalization ? {onFinalized:async (attempt:TodoAttempt,result:import('./main-workspace-types').FinalizationResult)=>{
          if(!captured || attempt.orderId!==captured.orderId || attempt.todoId!==captured.todoId
            || attempt.workspace?.generation!==captured.workspace?.generation)return;
          if(pre?.member){attempts.delete(attempt.orderId);pre.member.finalized(captured,result);return;}
          const end=ends.get(attempt.orderId);
          if(claim)await q.mainWorkspace!.finalized(captured,result,{success:end?.ok===true,
            verified:ledger.todoById(attempt.todoId)?.status==='done' && ['ready','no_change_needed'].includes(end?.verdict?.verdict??ledger.orderFacts(attempt.orderId).verdict??''),headSha:end?.workspace?.headSha});
          else if(!ledger.finalizeTodoAttempt(captured,result,now()))return;
          ends.delete(attempt.orderId);attempts.delete(attempt.orderId);
          await q.onFinalized?.();await pumpAll();
        }} : {}),
        // A best-of-N attempt queues no continuation of its own: the kept attempt's end carries any (ADR-0120).
        onHandoff: pre?.member ? undefined : ({ orderId, next, note, size }) => afterHandoff(orderId, next, note, size),
        // ADR-0072: the row follows the order's size — a move up, or a brief that went out big (fail closed).
        onSizeUp: (up) => { if(!captured || (ledger.todoById(t.id)?.orderId===captured.orderId && ledger.todoById(t.id)?.status==='running')) ledger.updateTodo(t.id, { size: up.to, sizeUp: up }); },
        onSizeForced: (why) => {
          if(captured && ledger.todoById(t.id)?.orderId!==captured.orderId)return;
          ledger.updateTodo(t.id, { size: "big", sizeBy: "engine" });
          ledger.recordEvent("todo_size_forced", { folder: t.folder, data: { project: t.project, id: t.id, from: t.size, to: "big", why }, cause: t.cause });
        },
      },
    }); } catch(e) {if(claim)await q.mainWorkspace!.refused(claim);throw e;}
    if(claim && !captured)await q.mainWorkspace!.refused(claim);
    parents.delete(t.id);
    const o = outcome as "run" | "delivered" | undefined; // set inside the hook, so TS cannot see it
    if (o === "run" || o === "delivered") settleWait(t);
    if (o === "run") return { kind: "run", text };
    if (o === "delivered") return { kind: "delivered", text };
    if (refused === "plan_version_changed") return { kind: "refused", reason: refused, text };
    return refusedWait(t, refused || "unknown", text, admission?.wait === refused ? admission.holder : undefined);
  };

  /** Release one folder: start its next todo if it is free, unpaused and not held. Returns the
   *  todo it started, or why it did not. Fails a todo whose folder vanished and tries the next. */
  type Released = { started?: TodoRow; delivered?: TodoRow; waits?: string; holder?: HolderRef[]; slots?: Refusal["slots"] };
  const releaseOnce = async (folder: string, l: TodoLauncher, quiet: boolean): Promise<Released> => {
    if (releasing.has(folder)) return { waits: "preparing" };
    releasing.add(folder);
    try {
    promoteDue();
    // A handoff is still writing the note (ADR-0029): what runs next may be its continuation, queued at
    // the head when it completes — so wait, and release once it has settled.
    if (handoffInFlight(folder)) {
      if (!awaiting.has(folder)) {
        awaiting.add(folder);
        void awaitHandoff(folder).then(() => {
          awaiting.delete(folder);
          return pumpAll();
        });
      }
      return { waits: "handing off" };
    }
    if (commitHeld(folder)) return { waits: "finishing a commit" };
    for (;;) {
      if (ledger.todoPaused(folder) || heldConflictTodo(folder) !== undefined) return { waits: "paused" };
      if (!q.mainWorkspace && busy(folder)) return { waits: "busy" };
      const ready = (t: TodoRow) => {
        if(q.mainWorkspace?.preparing(t.id))return false;
        // This candidate's indexed membership/state is authority. A bounded recovery page
        // cannot establish that a synthesis outside that page has no dependency hold.
        const batch=ledger.dispatchBatchForTodo(t.id);
        return batch?.state!=='waiting' || batch.synthesisTodoId!==t.id;
      };
      const head = queueHead(folder);
      const next = !head || ready(head) ? head : queued(folder).find((t) => t.id !== head.id && ready(t));
      if (!next) return {};
      const hold = holdReason(l.deps, next.workClass, now());
      if (hold) return { waits: hold };
      // launch installs its synchronous claim before the first source await. Folder selection can
      // resume immediately; the claim, rather than a project-wide await lock, owns preparation.
      if(q.mainWorkspace)releasing.delete(folder);
      const pending = launch(next,l,quiet);
      if(q.mainWorkspace?.placement(next.id)==='worktree') void release(folder,l,true).catch(e=>faults.report('todo.parallelRelease',e));
      const r = await pending;
      if (r.kind === "run") return { started: ledger.todoById(next.id) };
      if (r.kind === "delivered") return { delivered: ledger.todoById(next.id) };
      if (r.reason === "pr_branch") {
        parents.delete(next.id);
        refresh(l.deps, next.cause);
        continue;
      }
      if (r.reason === "best_of_n_orphan" || r.reason === "goal_stale" || r.reason === "plan_version_changed") continue;
      if (r.reason === "not_found") {
        closeUnrun(next.id, "failed", "the project folder was not found at release");
        settleWait(next);
        parents.delete(next.id);
        refresh(l.deps, next.cause);
        continue;
      }
      return { waits: r.reason, holder: r.holder, slots: r.slots }; // busy/closing/held after all — the next tick retries
    }
    } finally {
      releasing.delete(folder);
    }
  };

  /** `releaseOnce`, plus the reason it did not start the head todo: a folder-level wait (busy, paused, a
   *  handoff, a held cooldown) is recorded for the todo at the head of the queue in plain words, unless the
   *  launch already recorded a more exact one for the same reason. */
  const release = async (folder: string, l: TodoLauncher, quiet: boolean): Promise<Released> => {
    const r = await releaseOnce(folder, l, quiet);
    if (r.waits && !r.started && !r.delivered) {
      faults.guard("todo.waitNote", () => {
        const head = queueHead(folder);
        if (!head) return;
        // A permission or background task can appear during the same slot wait.
        const old = readTodoWait(ledger, head.id);
        const holder = r.holder ?? holderFor(head, r.waits!);
        if (old?.reason === r.waits && sameHolders(old!.holder, holder) &&
            !(SESSION_HOLD_REASONS.has(r.waits!) && sessionHoldOf(registry, folder))) {
          retireSettledHolder(head, r.waits!); // level-triggered: the reason is unchanged, but the holder may have settled since
          return;
        }
        refusedWait(head, r.waits!, admissionText({ wait: r.waits!, slots: r.slots }), holder);
      }, { folder });
    }
    return r;
  };

  /** Work a finished todo left uncommitted (spec §8.6): a high `dirty` item for the git producer to
   *  resolve once it is committed, and the count for the todo's line. A handoff is not an end: its
   *  continuation goes on with the same files. Contained: a git or ledger fault costs the line its
   *  suffix, never the queue. */
  /** `own`: the run's own uncommitted files when dispatch knows them (eticket-v3 #1850: the folder's whole
   *  status counted older untracked folders as "left by" a todo that never touched them). */
  const leftUncommitted = (t: TodoRow, own?: string[]): number | undefined =>
    faults.guard("todo.uncommitted", () => {
      const files = own ?? (q.uncommitted ?? uncommittedIn)(t.folder);
      if (!files?.length) return undefined;
      const shown = files.slice(0, 10).join(", ") + (files.length > 10 ? ` (+${files.length - 10} more)` : "");
      raise(ledger, {
        project: basename(t.folder), folder: t.folder, source: "git", kind: DIRTY_KINDS[0], key: t.folder, severity: "high",
        title: `${files.length} uncommitted file${files.length === 1 ? "" : "s"} after todo #${t.id}`,
        detail: `${t.cause ? `thread ${msgRef(t.cause.threadId)} · ` : ""}files: ${shown}`,
        facts: { files: files.length, todo: t.id },
      }, now());
      return files.length;
    }, { folder: t.folder, todo: t.id });

  /** The verdict's state for a todo (spec §5, `todoEndFor`): the end dispatch reported, with `ok` and
   *  `failure` replaced by what the verdict decides. A transient run failure (stall, reload, api) stays
   *  as it is, so the ladder keeps the todo as `retry`. */
  const decideEnd = (t: TodoRow, raw: TodoEnd): { end: TodoEnd; awaiting: boolean } => {
    const v = raw.verdict!;
    const r = todoEndFor(v, { failure: raw.failure, transient: classifyEnd(raw.failure).transient }, acceptanceState(t.acceptance, t.passes).complete);
    const { failure: _drop, ...rest } = raw;
    if (!r.ok) return { end: { ...rest, ok: false, failure: r.failure }, awaiting: false };
    const summary = v.verdict === "no_change_needed" && !/no change needed/i.test(raw.summary) ? `no change needed — ${raw.summary}` : raw.summary;
    return { end: { ...rest, ok: true, summary }, awaiting: "awaitingAcceptance" in r };
  };

  const settleVerifyItems = (t: TodoRow, at: number, keep?: string): void =>
    void faults.guard("todo.settleVerifyItems", () => settleTodoVerifyItems(ledger, t, at, keep), { todo: t.id });
  const raiseAcceptance = (t: TodoRow): void =>
    void faults.guard("todo.raiseAcceptance", () => raiseTodoAcceptance(ledger, t, now()), { todo: t.id });
  const raiseVerifyFailure = (t: TodoRow, failure: string | undefined, reason: string): void => {
    faults.guard("todo.raiseVerifyFailure", () => raiseTodoVerifyFailure(ledger, t, failure, reason, now()), { todo: t.id });
  };


  /** A PR round's todo ended (spec §5.6): the link's `updatedAt` and last round verdict are recorded (the order's
   *  verdict; without one, `unverified` for a good end and `failed` for a bad one). No state changes. Contained. */
  const onRoundEnd = (t: TodoRow, end: TodoEnd): void =>
    void faults.guard("todo.onRoundEnd", () => {
      const verdict = ledger.orderFacts(end.orderId).verdict ?? (end.ok ? "unverified" : "failed");
      ledger.updatePrLink(t.prLinkId!, { lastRoundVerdict: verdict }, now());
    }, { todo: t.id });

  /** A dispatch run of a todo ended: record it, apply the failure policy, release the next one,
   *  and send the operator ONE line about the transition (none when the queue is empty). */
  const finish = async (raw: TodoEnd, l: TodoLauncher, admission?: BuildReceipt): Promise<void> => {
    live.delete(raw.orderId);
    const t = ledger.todoByOrder(raw.orderId);
    if (!t || t.status !== "running") return;
    if (raw.failure === "plan_version_changed" && t.planId !== undefined && storedWizardPlan(ledger, t.planId) === undefined) {
      ledger.transaction(() => {
        closeUnrun(t.id, "cancelled", raw.summary);
        takeBackPlan(t, l.deps, admission);
        settleWait(t);
      });
      refresh(l.deps, t.cause);
      notice(l, t, `${t.project}: #${t.id} ${raw.summary}`);
      await releaseFolder(t.folder, l);
      await pumpSides(l);
      return;
    }
    if (!raw.ok && classifyEnd(raw.failure).transient && requiresEffectReview(ledger, t, raw.failure)) raw = { ...raw, failure: "effect_unknown" };
    const review = raw.failure === "no_progress" || raw.failure === "effect_unknown" ? raw.failure : undefined;
    // Enforce mode (spec §5): an end that carries a verdict is decided by the verdict; one without
    // (off, observe, or no verdict for this run) keeps today's rule untouched.
    const stopped = raw.failure === STOPPED_BY_OPERATOR;
    const privateHold = stopped ? undefined : privatePlanHold(ledger, t);
    if (privateHold) {
      const result = parkPrivatePlan(t, privateHold, now());
      const out = launcher() ?? l;
      refresh(out.deps, t.cause);
      notice(out, t, `${t.project}: #${t.id} ${result}`);
      await releaseFolder(t.folder, out);
      await pumpSides(out);
      return;
    }
    const decided = raw.verdict && !review && !stopped ? decideEnd(t, raw) : undefined;
    const end = decided?.end ?? raw;
    // A customer code run that ended ok with commits is never merged on its own word: it waits for the
    // operator's check of its branch (ADR-0093 §4.5). The continuation case (a question) is not an end.
    const customerBranch =
      t.createdBy === "customer" && t.lane === "side" && end.ok && (raw.lane?.commits ?? 0) > 0 && !end.continuation ? raw.lane : undefined;
    const awaiting = decided?.awaiting === true || customerBranch !== undefined;
    // Moved up to big and ended in plan first with no plan of its own awaiting approval (ADR-0072): the
    // same todo runs again, as big, with the full flow. A side lane moved to big was stopped (it has no
    // plan gate): it joins the main queue. A late move found the work already done: it ends as today.
    // A killed or failed run is not re-queued: it ends below, as big.
    // The RAW end decides it, not the verdict: a plan-first stop is a guard fact, and a verdict that
    // blocks or fails it must not keep it from running again as big (ADR-0072 edge 15).
    if (!review && !stopped && requeuesBig(t, raw)) return requeueBig(t, raw, l);
    // Handed off at a safe checkpoint (ADR-0021): the work is not finished. Its continuation goes to
    // the HEAD of the project's queue, so the release below starts it before anything else.
    const cont =
      end.ok && end.continuation
        ? continuationOf(t, end.continuation + takeAnswers(end.orderId))
        : undefined;
    if (cont) {
      ledger.moveTodo(cont.id, 1);
      carryLinks(t.id, cont.id);
    }
    // A bad end: a transient one with retries left keeps the todo as `retry`; otherwise `failed`,
    // never dropped (ADR-0027). Only `failed` is a final bad end, so only it applies the policy.
    const cls = end.ok ? undefined : classifyEnd(end.failure);
    const again = cls?.transient ? nextRetry(t.attempts, ladder(), now()) : undefined;
    const failure = end.failure ? { failure: end.failure } : {};
    // Enforce (spec §4.1 row 1): a main-lane run that ended with a question open has no verdict, and is not
    // done. It parks on the question, like a side lane's continuation; the answer queues it again.
    const parkedOn =
      !decided && !cont && end.ok && t.lane === "main" && ledger.orderFacts(end.orderId).verifyMode === "enforce"
        ? ledger.openDecisionsForOrder(end.orderId).find((d) => !d.plan)
        : undefined;
    // Goal mode (plan v2 T.4): a failed check continues as a fresh todo at the head, until a budget ends.
    const goal = t.goal && raw.verdict && !review && !stopped
      ? goalStep({ goal: true, verdict: raw.verdict, transient: !!cls?.transient, handedOff: !!cont, needsOperator: awaiting || !!parkedOn, ...goalChain(t) }, goalCfg())
      : undefined;
    const goalCont = goal?.kind === "continue" ? continuationOf(t, goalBrief(t.brief, goal.round, goalCfg().maxRounds, raw.verdict!)) : undefined;
    if (goalCont && goal?.kind === "continue") {
      ledger.moveTodo(goalCont.id, 1);
      carryLinks(t.id, goalCont.id);
      ledger.updateTodo(t.id, { status: "done", result: `goal round ${goal.round - 1}: check ${raw.verdict!.verdict} — ${end.summary} → continuing as #${goalCont.id}`, endedAt: now() });
      ledger.recordEvent("todo_goal_continued", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, continuation: goalCont.id, round: goal.round, verdict: raw.verdict!.verdict }, cause: t.cause });
    } else if (parkedOn) {
      ledger.updateTodo(t.id, { status: "waiting", waitingOn: parkedOn.id, result: `${end.summary} → waiting on the operator's answer`, endedAt: now() });
      ledger.recordEvent("todo_waiting_decision", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, decision: parkedOn.id }, cause: t.cause });
    } else if (awaiting) {
      // One engine item per todo: a rejected-then-retried todo ends again with the same item replaced, never doubled.
      const items = customerBranch
        ? [...t.acceptance.filter((i) => i.id !== "customer-branch"), customerBranchItem(customerBranch.branch, t.id)]
        : t.acceptance;
      ledger.updateTodo(t.id, { status: "awaiting-acceptance", result: end.summary, endedAt: now(), ...(customerBranch ? { acceptance: items } : {}) });
      ledger.recordEvent("todo_awaiting_acceptance", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id }, cause: t.cause });
      raiseAcceptance({ ...t, acceptance: items });
    } else if (end.ok) {
      ledger.updateTodo(t.id, { status: "done", result: cont ? `${end.summary} → continuing as #${cont.id}` : end.summary, endedAt: now() });
      const done = cont ? undefined : ledger.todoById(t.id);
      if (done && q.onDone) faults.guard("todo.onDone", () => q.onDone!(done), { todo: t.id });
    } else if (again) {
      ledger.updateTodo(t.id, { status: "retry", attempts: t.attempts + 1, retryAt: again.retryAt, result: end.summary, endedAt: now(), ...failure });
      ledger.recordEvent("todo_retry", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, attempt: t.attempts + 1, retryAt: again.retryAt, failure: end.failure }, cause: t.cause });
    } else {
      const gaveUp = cls?.transient ? `gave up after ${t.attempts + 1} attempts: ` : "";
      // One durable change: a crash cannot leave the failure recorded but release successors on boot.
      ledger.transaction(() => {
        if (review) holdForReview(t, review, now());
        else ledger.updateTodo(t.id, { status: "failed", result: `${goal?.kind === "stop" ? `${goal.why} ` : ""}${gaveUp}${end.summary}`, endedAt: now(), retryAt: null, ...failure });
        if (end.failure === SESSION_CONFLICT_FAILURE && !ledger.todoPaused(t.folder)) {
          ledger.setTodoPaused(t.folder, writerConflictPause(t.id), now());
        }
        if (decided) raiseVerifyFailure(t, end.failure, raw.verdict!.reason);
      });
    }
    // A finished run closes the earlier failed/retry todos of its thread and folder (ADR-0027 §6).
    const verified = end.ok && !cont && !goalCont && (end.verdict?.verdict === "ready" || end.verdict?.verdict === "no_change_needed");
    timing(t.id, parkedOn || awaiting ? "held" : again ? "retry" : verified ? "verified" : "closed", now(), end.orderId);
    const closed = end.ok && !awaiting && !parkedOn && !cont && !goalCont && t.cause && t.createdBy !== "customer" ? ledger.closeSupersededTodos(t.cause.threadId, t.folder, t.id, now()) : [];
    for (const id of closed) timing(id, "closed");
    if (closed.length) ledger.recordEvent("todo_superseded", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, closed }, cause: t.cause });
    if (t.prLinkId !== undefined && !again && !cont && !goalCont && !parkedOn && !awaiting) onRoundEnd(t, end);
    if (goal?.kind === "stop") {
      ledger.recordEvent("todo_goal_stopped", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, why: goal.why }, cause: t.cause });
      // The one alert that names the cause and the operator's action.
      notice(launcher() ?? l, t, `${t.project}: #${t.id} ${goal.why}`, "alert");
    }
    refresh(launcher()?.deps ?? l.deps, t.cause);
    if (t.lane === "main" && !end.ok && !stopped && !again && !goalCont && end.failure !== SESSION_CONFLICT_FAILURE && q.onFailure() === "pause" && !ledger.todoPaused(t.folder) && queued(t.folder).length > 0) {
      ledger.setTodoPaused(t.folder, `#${t.id} failed`, now());
    }
    // A side lane never reports the folder's uncommitted files: they are the main task's work. A code
    // lane reports its own worktree instead, and its commits become a main-lane merge todo (ADR-0057).
    if (t.lane === "side") return finishSide(t, end, again, l);
    const privateAttempt=attempts.get(raw.orderId)?.workspace;
    const left = cont || goalCont ? undefined : privateAttempt ? raw.workspace?.dirty?.length : leftUncommitted(t, raw.ownDirty);
    const head =
      (cont
        ? `${t.project}: #${t.id} handed off at a safe checkpoint, continuing as #${cont.id}`
        : goalCont && goal?.kind === "continue"
        ? `${t.project}: #${t.id} check ${raw.verdict!.verdict} — goal round ${goal.round}, continuing as #${goalCont.id}`
        : parkedOn
          ? `${t.project}: #${t.id} waiting on your answer (decision #${parkedOn.id.slice(0, 8)})`
          : awaiting
          ? `${t.project}: #${t.id} waiting for your check`
          : end.ok
          ? `${t.project}: done #${t.id}${closed.length ? ` (also closes ${closed.map((x) => `#${x}`).join(", ")}, finished by this run)` : ""}`
          : again
            ? `${t.project}: #${t.id} stopped (${end.failure}) — retry ${t.attempts + 1}/${ladder().length} ${dueIn(again.retryAt - now())}`
            : stopped
            ? `${t.project}: #${t.id} ${end.summary}`
            : `${t.project}: #${t.id} failed`) + (left ? ` — left ${left} uncommitted file${left === 1 ? "" : "s"}` : "");
    const r = await release(t.folder, launcher() ?? l, true);
    const line = r.started
      ? `${head}, starting ${tag(r.started)}`
      : r.delivered
        ? `${head}, delivered ${tag(r.delivered)} into the open session`
        : r.waits === "paused"
          ? `${head} — queue paused, ${queued(t.folder).length} waiting (/todo resume ${t.project})`
          : r.waits && queued(t.folder).length > 0
            ? `${head}; next waits (${r.waits})`
            : left || again || closed.length
              ? head // nothing queued, but the work left behind, a pending retry or a closed todo must be said
              : undefined;
    // A todo line (spec §4.3): filed under the todo's cause, so it carries its thread's ref.
    if (line) notice(launcher() ?? l, t, line);
    // A dispatch run ended, so the host may have room for a waiting side lane (ADR-0057).
    await pumpSides(launcher() ?? l);
  };

  /** A code lane's worktree kept with uncommitted work: a high `dirty` item for it. Contained. */
  const raiseSideDirty = (t: TodoRow, w: NonNullable<TodoEnd["lane"]>): void => {
    if (!w.dirty?.length) return;
    faults.guard("todo.sideDirty", () => {
      const shown = w.dirty!.slice(0, 10).join(", ") + (w.dirty!.length > 10 ? ` (+${w.dirty!.length - 10} more)` : "");
      raise(ledger, {
        project: t.project, folder: w.path, source: "git", kind: DIRTY_KINDS[0], key: w.path, severity: "high",
        title: `${w.dirty!.length} uncommitted file${w.dirty!.length === 1 ? "" : "s"} in side lane #${t.id}'s worktree (kept)`,
        detail: `${t.cause ? `thread ${msgRef(t.cause.threadId)} · ` : ""}branch ${w.branch} · ${w.path} · files: ${shown}`,
        facts: { files: w.dirty!.length, todo: t.id, branch: w.branch, path: w.path },
      }, now());
    }, { todo: t.id });
  };

  /** A todo moved up to big that must run again with the full flow (ADR-0072 §5.4): the same row, as big,
   *  `attempts` unchanged, its result naming the move (`retryBrief` carries it into the next run). No dirty
   *  item: the next run goes on from those files. A main-lane todo goes to the head of its queue; a side lane
   *  (no plan gate there) to the end of the main queue, a code lane's branch kept and named. */
  const requeueBig = async (t: TodoRow, end: TodoEnd, l: TodoLauncher): Promise<void> => {
    const side = t.lane === "side";
    const up = t.sizeUp;
    const from = up?.from ?? t.size;
    const w = side ? end.lane : undefined;
    if (w) raiseSideDirty(t, w);
    const kept = w && w.commits > 0 ? `branch ${w.branch} kept (${w.commits} commit${w.commits === 1 ? "" : "s"}, not merged)` : "";
    const result =
      `Neo moved this order up from ${from} to big (${up ? sizeReason(up) : "it outgrew its size"}); it runs again with the full flow: plan first.` +
      (kept ? ` Its side-lane ${kept}: build on it.` : "");
    ledger.updateTodo(t.id, { status: "queued", size: "big", result, endedAt: now(), retryAt: null, ...(side ? { lane: "main" as const, laneKind: null } : {}) });
    timing(t.id, "queued");
    ledger.moveTodo(t.id, side ? Number.MAX_SAFE_INTEGER : 1);
    ledger.recordEvent("todo_size_requeued", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, from, to: "big", lane: t.lane, ...(w ? { branch: w.branch } : {}) }, cause: t.cause });
    refresh(launcher()?.deps ?? l.deps, t.cause);
    const out = launcher() ?? l;
    if (side) {
      const head = `${t.project}: side #${t.id} (${t.laneKind ?? "side"}) moved up ${from} → big — it joins the main queue as big (position ${describePosition(t)})${kept ? `; ${kept}` : ""}`;
      notice(out, t, head);
      await pumpAll();
      return;
    }
    const head = `${t.project}: #${t.id} moved up ${from} → big — it runs again with the full flow: plan first`;
    const r = await release(t.folder, out, true);
    const line = r.started?.id === t.id
      ? `${head}; starting it now`
      : r.started
        ? `${head}; starting ${tag(r.started)}`
        : r.waits === "paused"
          ? `${head} — queue paused, ${queued(t.folder).length} waiting (/todo resume ${t.project})`
          : head;
    notice(out, t, line);
    await pumpSides(out);
  };

  /** Queue the main-lane merge todo of a finished side code lane (ADR-0057). A merge into the base is big,
   *  by an engine rule: today's full flow (ADR-0072, spec §9). */
  const queueLaneMerge = (t: TodoRow, orderId: string, w: { branch: string; base: string; commits: number }, afterCommit?: Array<() => void>): TodoRow => {
    const merge = addTodo(
      // A customer branch is merged by the operator's own todo (ADR-0093): operator origin, the engine's brief
      // (no customer text), interactive, so the customer path never launches it.
      t.createdBy === "customer"
        ? { project: t.project, folder: t.folder, brief: customerMergeBrief(w.branch, w.base, t.id), workClass: "interactive", createdBy: "operator", cause: t.cause, size: "big", sizeBy: "engine" }
        : { project: t.project, folder: t.folder, brief: mergeBrief(w.branch, w.base, t.id, todoLabel(t)), workClass: t.workClass, createdBy: t.createdBy, cause: t.cause, size: "big", sizeBy: "engine" },
      now(), afterCommit,
    );
    ledger.recordEvent("todo_lane_merge", { folder: t.folder, orderId, data: { project: t.project, id: t.id, merge: merge.id, branch: w.branch, base: w.base, commits: w.commits }, cause: t.cause });
    return merge;
  };
  /** The operator accepted a side lane that was held for their check: queue its merge, once. */
  const queueHeldMerge = (t: TodoRow, afterCommit?: Array<() => void>): TodoRow | undefined => {
    if (t.lane !== "side" || !t.orderId) return undefined;
    if (ledger.listEvents({ kind: "todo_lane_merge", orderId: t.orderId, limit: 1 }).length > 0) return undefined;
    const held = ledger.listEvents({ kind: "todo_lane_merge_held", orderId: t.orderId, limit: 1 })[0]?.data as { branch?: unknown; base?: unknown; commits?: unknown } | undefined;
    if (!held || typeof held.branch !== "string" || typeof held.base !== "string" || typeof held.commits !== "number") return undefined;
    return queueLaneMerge(t, t.orderId, { branch: held.branch, base: held.base, commits: held.commits }, afterCommit);
  };

  /** A side-lane todo ended (ADR-0057): a code lane's dirty worktree is raised and its commits queued
   *  as a main-lane merge todo; then free side slots are filled, here and on every project. */
  const finishSide = async (t: TodoRow, end: TodoEnd, again: { retryAt: number } | undefined, l: TodoLauncher): Promise<void> => {
    const w = end.lane;
    let merge: TodoRow | undefined;
    if (w) raiseSideDirty(t, w);
    // Only a finished lane's branch is merged; a failed or retried one keeps its branch (the retry
    // continues on it), so a half-done change is never queued for merging, nor merged twice.
    // One waiting for the operator's check is held: its merge is queued when they accept (acceptTodo).
    const heldForCheck = ledger.todoById(t.id)?.status === "awaiting-acceptance";
    // A PR lane queues no merge todo (ADR-0097): its commits stay on the PR's own branch until the operator approves a push.
    if (w && w.commits > 0 && end.ok && t.laneKind !== "pr") {
      if (heldForCheck) {
        ledger.recordEvent("todo_lane_merge_held", { folder: t.folder, orderId: end.orderId, data: { project: t.project, id: t.id, branch: w.branch, base: w.base, commits: w.commits }, cause: t.cause });
      } else {
        merge = queueLaneMerge(t, end.orderId, w);
      }
    }
    // A side lane that asked the operator (ADR-0057) STOPPED for the answer: its continuation is a side
    // todo of the same kind — queued now with the answer when it already came, else parked on the
    // question — so the answer resumes THIS lane, never the folder's main session.
    let cont: TodoRow | undefined;
    if (end.ok) {
      const answers = takeAnswers(end.orderId);
      const open = ledger.openDecisionsForOrder(end.orderId).filter((d) => !d.plan);
      if (answers || open.length) {
        cont = continuationOf(t, `${t.brief}${answers}`, { keepSize: true });
        if (!answers) {
          ledger.updateTodo(cont.id, { status: "waiting", waitingOn: open[0]!.id });
          timing(cont.id, "held");
        }
        carryLinks(t.id, cont.id);
        ledger.updateTodo(t.id, { result: `${end.summary} → ${answers ? "continuing" : "waiting on the operator"} as side #${cont.id}` });
      }
    }
    refresh(launcher()?.deps ?? l.deps, t.cause);
    const kind = t.laneKind ?? "side";
    // Ready but waiting for the operator's check (ADR-0085): not done, and never silent.
    const awaiting = ledger.todoById(t.id)?.status === "awaiting-acceptance";
    const head = awaiting
      ? `${t.project}: side #${t.id} (${kind}) waiting for your check`
      : end.ok
      ? `${t.project}: done side #${t.id} (${kind})`
      : again
        ? `${t.project}: side #${t.id} (${kind}) stopped (${end.failure}) — retry ${t.attempts + 1}/${ladder().length} ${dueIn(again.retryAt - now())}`
        : end.failure === STOPPED_BY_OPERATOR
          ? `${t.project}: side #${t.id} (${kind}) ${end.summary}`
          : `${t.project}: side #${t.id} (${kind}) failed`;
    const tail = [
      merge ? `queued #${merge.id} to merge ${w!.branch} into ${w!.base}` : "",
      w && w.commits > 0 && t.laneKind === "pr" ? `${w.commits} commit${w.commits === 1 ? "" : "s"} on ${w.branch}, not pushed (a push asks you)` : "",
      w && w.commits > 0 && !end.ok && t.laneKind !== "pr" ? `branch ${w.branch} kept (${w.commits} commit${w.commits === 1 ? "" : "s"}, not merged)` : "",
      w && w.commits > 0 && awaiting && t.createdBy === "customer" ? `branch ${w.branch} (${w.commits} commit${w.commits === 1 ? "" : "s"}) waits for your check, not merged` : "",
      w?.dirty?.length ? `its worktree kept with ${w.dirty.length} uncommitted file${w.dirty.length === 1 ? "" : "s"}` : "",
      cont ? (cont.status === "waiting" ? `side #${cont.id} waits for your answer` : `continuing as side #${cont.id} with your answer`) : "",
    ].filter(Boolean).join("; ");
    // A plain good end says nothing more: its result already went to the operator and the dispatcher.
    // A customer todo's line goes out through the launcher it was started with (ADR-0093), never the operator's.
    const out = t.createdBy === "customer" ? l : (launcher() ?? l);
    if (!end.ok || awaiting || tail) notice(out, t, tail ? `${head} — ${tail}` : head);
    await pumpSides(launcher() ?? l);
  };

  /** Start queued side todos of `folder` while its side slots and the host allow (ADR-0057). Each row starts
   *  with its own launcher (`launcherFor`); a customer row without a customer launcher waits (ADR-0093). */
  const releaseSide = async (folder: string, l: TodoLauncher | undefined): Promise<Array<{ t: TodoRow; l: TodoLauncher }>> => {
    const started: Array<{ t: TodoRow; l: TodoLauncher }> = [];
    const skip = new Set<number>();
    for (;;) {
      const next = skip.size ? queuedSide(folder).find((x) => !skip.has(x.id)) : queueHead(folder, "side");
      if (!next) return started;
      const lnch = launcherFor(next, l);
      if (!lnch) {
        if (next.createdBy === "customer" && !waitsNoted.has(next.id)) {
          waitsNoted.add(next.id);
          ledger.recordEvent("todo_waits_launcher", { folder, data: { project: next.project, id: next.id }, cause: next.cause });
        }
        skip.add(next.id);
        continue;
      }
      if (next.createdBy === "customer") {
        const place = customerPlace(folder, lnch.deps, next.workClass, next.laneKind ?? "read-only");
        if ("refuse" in place) {
          dropCustomer(next, `Not started: ${place.refuse}`, lnch.deps, "dispatch_refused", { workClass: next.workClass, reason: "customer_fence", text: place.refuse });
          continue;
        }
        if ("wait" in place) {
          skip.add(next.id);
          continue;
        }
      } else {
        const can = sideCheck(folder, lnch.deps, next.workClass, next.laneKind ?? undefined);
        if ("queue" in can) {
          toMainLane(next, can.queue);
          continue;
        }
        if (!("ok" in can)) {
          skip.add(next.id);
          continue;
        }
      }
      const r = await launch(next, lnch, true);
      if (r.kind !== "refused") {
        // A side lane is always its own run; `delivered` cannot happen, but it is not a refusal either.
        started.push({ t: ledger.todoById(next.id)!, l: lnch });
        continue;
      }
      if (r.reason === "pr_worktree") {
        failPrRound(next, r.text);
        refresh(lnch.deps, next.cause);
        continue;
      }
      if (r.reason.startsWith("lane_")) {
        toMainLane(next, r.reason, lnch.deps);
        continue;
      }
      if (r.reason === "not_found") {
        closeUnrun(next.id, "failed", "the project folder was not found at release");
        continue;
      }
      if (r.reason === "customer_fence") {
        dropCustomer(next, r.text, lnch.deps, "dispatch_refused", { workClass: next.workClass, reason: "customer_fence", text: r.text });
        continue;
      }
      skip.add(next.id); // held after all (reload, cooldown, customer wait): the next tick retries
    }
  };
  /** Fill free side slots on every project with queued side todos; one project never stops the rest. */
  const pumpSides = async (l: TodoLauncher | undefined): Promise<void> => {
    for (const folder of ledger.queuedTodoFolders("side")) {
      try {
        for (const { t, l: used } of await releaseSide(folder, l)) {
          notice(used, t, `${t.project}: starting side #${t.id} ${sizeTag(t)} (${t.laneKind}) — ${todoLabel(t)}`);
        }
      } catch {
        // one project's side release must never stop the others
      }
    }
  };

  /** Keep each lane in input order. Changing status, timing and position together
   * prevents a crash from losing the retry or detaching a partially applied answer. */
  const requeueFirst = (rows: TodoRow[], resume: (row: TodoRow) => void): void => {
    if (!rows.length) return;
    ledger.transaction(() => {
      for (const group of Map.groupBy(rows, t => JSON.stringify([t.folder, t.lane])).values()) {
        for (const t of group) resume(t);
        ledger.moveTodo(group.map(t => t.id), 1);
      }
    });
  };
  /** Oldest due first, ahead of later submissions (ADR-0027). */
  const promoteDue = (): void => {
    requeueFirst(ledger.dueTodoRetries(now()), t => {
      ledger.updateTodo(t.id, { status: "queued", retryAt: null });
      timing(t.id, "queued", t.retryAt ?? now());
    });
  };

  /** After a handoff at the "task done" boundary (ADR-0029): queue the continuation at the head, park
   *  it on the decision this run raised, or nothing — and return the notice's tail. */
  const afterHandoff = (orderId: string, next: HandoffNext, note: string, size?: SizeEnd): string | undefined => {
    const t = ledger.todoByOrder(orderId);
    if (!t) return undefined;
    // The run's end re-queues the todo as big (ADR-0072): that todo IS the continuation — a second one
    // would run the same work twice. The handoff may complete before or after the queue saw the end.
    if (requeuesBig(t, { ok: true, size })) return "re-queued as big — it runs again with the full flow: plan first";
    const answers = takeAnswers(orderId); // answered while the note was being written: continue with it
    if (!answers && next.kind === "idle") return "done, idle";
    // A continuation whose note lists the same work as the note it started from changed nothing: another copy
    // would only spin and starve the queue behind it (bug 2026-11-13). Stop; the operator decides what is next.
    const nextKey = nextStepsKey(note);
    if (!answers && next.kind === "continue" && t.continuationOf !== undefined) {
      const from = ledger.listEvents({ kind: "todo_continued", limit: 100000 }).find((e) => e.data?.continuation === t.id);
      if (from?.data?.nextKey === nextKey) {
        ledger.recordEvent("todo_continuation_stopped", { folder: t.folder, orderId, data: { project: t.project, id: t.id, why: "same next steps as the note it started from" }, cause: t.cause });
        return "done, idle — the continuation changed nothing (same next steps); not continued again";
      }
    }
    if (!answers && next.kind === "plan") return planWaitTail(next.decision);
    const parking = !answers && next.kind === "blocked";
    // A parked continuation may run hours later, after other todos: it carries the note itself, and
    // the pending handoff is claimed so an unrelated todo is not told it "continues earlier work".
    const carried = parking && note.trim() ? `\n\nNeo's handoff note from the finished run:\n--- note ---\n${note.trim()}\n--- end of note ---` : "";
    const cont = continuationOf(t, continuationBrief(t.brief) + carried + answers);
    carryLinks(t.id, cont.id);
    if (!parking) {
      ledger.moveTodo(cont.id, 1);
      ledger.recordEvent("todo_continued", { folder: t.folder, orderId, data: { project: t.project, id: t.id, continuation: cont.id, nextKey }, cause: t.cause });
      refresh(launcher()?.deps, t.cause);
      return `continuing as #${cont.id}${answers ? " (with your answer)" : ""}`;
    }
    if (next.kind !== "blocked") return undefined; // unreachable: parking implies blocked
    const short = next.decision.id.slice(0, 8);
    ledger.updateTodo(cont.id, { status: "waiting", waitingOn: next.decision.id });
    timing(cont.id, "held");
    faults.guard("todo.claimHandoff", () => {
      const pending = ledger.pendingHandoff(t.folder);
      if (pending) ledger.recordContextEvent(t.folder, "resumed", 0, now(), { reason: pending.reason, boundary: "resume", detail: { handoffId: pending.id, parkedAs: cont.id } });
    });
    ledger.recordEvent("todo_waiting", { folder: t.folder, orderId, data: { project: t.project, id: cont.id, decision: next.decision.id }, cause: t.cause });
    refresh(launcher()?.deps, t.cause);
    return `paused: waiting on decision #${short} — ${next.decision.question} (continues as #${cont.id} once answered)`;
  };
  const releaseFolder = async (folder: string, l: TodoLauncher): Promise<void> => {
    try {
      const r = await release(folder, l, true);
      const t = r.started ?? r.delivered;
      if (t) notice(l, t, `${t.project}: starting ${tag(t)} (from the queue)`);
    } catch (error) {
      faults.report("todo.releaseFolder", error, { folder });
    }
  };
  const rechecking = new Set<string>();
  const recheckProject = (folder: string): void => {
    if (rechecking.has(folder)) return;
    rechecking.add(folder);
    queueMicrotask(() => {
      rechecking.delete(folder);
      faults.contain("todo.sessionChange", () => {
        if (!queueHead(folder)) return;
        const l = launcher();
        if (l) return releaseFolder(folder, l);
      }, { folder });
    });
  };
  const pumpAll = async (): Promise<void> => {
    const l = launcher();
    if (l) {
      const folders=ledger.queuedTodoFolders("main");
      if(q.mainWorkspace)await Promise.all(folders.map(folder => releaseFolder(folder, l)));
      else for(const folder of folders)await releaseFolder(folder, l);
    }
    await pumpSides(l); // customer todos need no operator launcher
    waitAlerts();
  };
  /** One attention item per todo that has waited longer than `todoWaitAlertMs` (bug 2026-11-12). It names
   *  the reason (with the dirty files), is idempotent per todo, and closes when the todo starts or is
   *  cancelled (`settleWait`). A queue paused by the operator, or behind a working task, is not stuck: a holder-type
   *  wait (`HOLDER_WAITS`) alerts by what its holder is doing now (ADR-0167, `holderDue`). A wait that names no
   *  holder stays quiet while a LIVE run holds the folder. The wait is not re-timed when the holder changes. */
  const waitAlerts = (): void => {
    const limit = q.waitAlertMs?.() ?? 0;
    if (!(limit > 0)) return;
    faults.guard("todo.waitAlert", () => {
      const t0 = now();
      for (const folder of ledger.queuedTodoFolders("main")) {
        const list = queued(folder);
        for (const t of list) {
          // A head todo with no recorded reason is a silent wait (plan v2 R.3): it alerts too.
          const w = readTodoWait(ledger, t.id) ?? (t === list[0] && !runningIn(folder) ? { reason: "no_reason", text: "Waiting: the queue recorded no reason.", since: t.createdAt, at: t.createdAt } : undefined);
          if (!w || t0 - w.since < limit) continue;
          const refs = HOLDER_WAITS.has(w.reason) || TOOL_WAITS.has(w.reason) ? w.holder ?? [] : [];
          // "busy" with no named holder is the queue working as designed.
          if (waitAlertExempt(w.reason) && !(w.reason === "busy" && refs.length)) continue;
          let due: Array<{ ref: HolderRef; view: HolderView }> = [];
          if (refs.length) {
            const deps = holderView();
            const read = refs.map((ref) => ({ ref, view: readHolder(ref, deps, t0) }));
            // A full host or project with one working holder frees up by itself.
            // A hung one still alerts: the guard will stop its command.
            const busyElsewhere = CAPACITY_WAITS.has(w.reason) && read.some(({ ref, view }) => HEALTHY.has(view.state) && !view.usingCpu && backed(ref, view));
            due = read.filter(({ ref, view }) => (!busyElsewhere || view.state === "hung") && holderDue(ref, view, deps, t0, limit));
          }
          if (refs.length ? !due.length : holderIsLive(folder, w.reason)) {
            // A retry card from a previous observation is no longer actionable.
            // Keep the original wait clock in case the holder disappears.
            resolveWaitAlert(t);
            continue;
          }
          // Stop acts only on one named holder.
          const mark = due.length === 1 ? stopMark(due[0]!.ref, due[0]!.view) : undefined;
          const mins = Math.round((t0 - w.since) / 60_000);
          const guide = waitGuide(w.reason);
          const held = waitHolder(t, w);
          const detail = [w.text, ...(held ? [held] : [`It ends when ${guide.ends}.`]), `What you can do: ${guide.you}.`].join("\n");
          raise(ledger, {
            project: t.project, folder: t.folder, source: "verify", kind: "todo_wait", key: `todo:${t.id}`, severity: "high",
            title: `#${t.id} has waited ${mins} min and has not started`,
            detail, facts: { todo: t.id, reason: w.reason, minutes: mins, text: w.text, ...(held ? { held } : {}), ...(mark ? { stop: JSON.stringify(mark) } : {}) },
          }, t0);
        }
      }
    });
  };

  /** Waits caused by another run holding the folder (strict FIFO): not stuck while that run is live. */
  const HOLDER_WAITS: ReadonlySet<string> = new Set(["exclusive_run", "exclusive_drain", "canonical_session", "canonical_pool_active", "project_capacity", "busy", "finishing a commit"]);
  const TOOL_WAITS: ReadonlySet<string> = new Set(["tool_approval", "background_task", "host_capacity"]);
  const CAPACITY_WAITS: ReadonlySet<string> = new Set(["host_capacity", "project_capacity", "canonical_pool_active"]);
  const HEALTHY: ReadonlySet<HolderView["state"]> = new Set(["working", "approval", "plan"]);
  /** A plain `working` state counts only with something behind it: a registry entry or a claim alone may be stale. */
  const backed = (ref: HolderRef, v: HolderView): boolean =>
    v.state !== "working" || !!v.usingCpu || ref.kind === "commit" || ref.kind === "handoff" || holderShared.live!(ref)
    || !!(v.sessionId && registry.getControl(v.sessionId))
    || (v.todoId !== undefined && ledger.todoById(v.todoId)?.status === "running");
  /** Whether a holder's state is one to tell the operator about, the wait being old enough already (ADR-0167).
   *  An unbacked holder is due once it is `limit` old. */
  const holderDue = (ref: HolderRef, v: HolderView, deps: HolderDeps, t0: number, limit: number): boolean => {
    const long = t0 - (v.lastActivityAt ?? v.since) >= deps.longTurnAlertMs;
    switch (v.state) {
      case "approval": case "plan": return false; // its own card asks
      case "limit": return false; // it goes on by itself when the limit resets
      case "leftover": case "hung": return true;
      case "silent": return !v.usingCpu;
      case "stopping": case "background": return long;
      case "working": return v.usingCpu ? long : !backed(ref, v) && t0 - v.since >= limit;
      case "idle": {
        const control = v.sessionId ? registry.getControl(v.sessionId) : undefined;
        return !control || parkedChecks.get(control) !== "scheduled"; // the queue is about to retire it
      }
    }
  };
  /** What the alert's Stop button names: the holder, and the command or background tasks seen now. */
  const stopMark = (ref: HolderRef, v: HolderView): StopMark => {
    const control = v.sessionId ? registry.getControl(v.sessionId) : undefined;
    const command = v.command !== undefined || v.usingCpu ? bashCalls(control)[0]?.toolUseId : undefined;
    const tasks = v.state === "background" ? (control?.tools?.liveBackground?.() ?? []).flatMap((b) => (b.toolUseId ? [b.toolUseId] : [])) : [];
    return { key: identityKey(ref), ...(v.sessionId ? { sessionId: v.sessionId } : {}), ...(command ? { toolUseId: command } : {}), ...(tasks.length ? { tools: tasks } : {}) };
  };
  const nothingStopped = (why: string) => ({ ok: false, text: `Nothing was stopped: ${why}.` });
  const unconfirmedStop = (what: string, who: string) => ({ ok: true, text: `For the ${what} of ${who}, the processes were killed, but the stop was not confirmed; the session may still be waiting. Check /list.` });
  /** "Stop what holds it": act only on what the alert named, and only while it is still so. */
  const stopHolder = async (todoId: number, mark: StopMark | undefined, actor: Actor): Promise<{ ok: boolean; text: string }> => {
    const t = ledger.todoById(todoId);
    if (t?.status !== "queued") return nothingStopped(`#${todoId} is no longer waiting`);
    if (!mark) return nothingStopped("this alert names no single holder");
    const ref = readTodoWait(ledger, todoId)?.holder?.find((h) => identityKey(h) === mark.key);
    if (!ref) return nothingStopped(`what held #${todoId} has changed`);
    const view = readHolder(ref, holderView(), now());
    if (identityKey(view) !== mark.key || (mark.sessionId && view.sessionId !== mark.sessionId)) return nothingStopped(`what held #${todoId} has changed`);
    const session = view.sessionId ? registry.get(view.sessionId) : undefined;
    if (!session) return nothingStopped(`no session runs for ${view.who}; tap retry now`);
    const control = registry.getControl(session.id);
    const deps: ToolControlDeps = { cfg: DEFAULT_TOOL_CONTROL_CFG, ...q.toolControl, registry, ledger };
    const stopCall = (toolUseId: string) => controlTool(deps, { sessionId: session.id, toolUseId, action: "stop", by: actor, quiet: true });
    if (mark.toolUseId) {
      if (!bashCalls(control).some((c) => c.toolUseId === mark.toolUseId)) return nothingStopped("the command it named has ended");
      const r = await stopCall(mark.toolUseId);
      if (r.unconfirmed) return unconfirmedStop("command", view.who);
      return r.ok ? { ok: true, text: `Stopped the command of ${view.who}; it goes on.` } : { ok: false, text: `Could not confirm the stop of the command of ${view.who}; check /list.` };
    }
    if (mark.tools) {
      const live = new Set((control?.tools?.liveBackground?.() ?? []).map((b) => b.toolUseId));
      const tasks = mark.tools.filter((id) => live.has(id));
      if (!tasks.length) return nothingStopped("that background task has ended");
      let stopped = 0;
      let unconfirmed = false;
      for (const id of tasks) {
        const r = await stopCall(id);
        if (r.ok) stopped++;
        if (r.unconfirmed) unconfirmed = true;
      }
      if (stopped === tasks.length && unconfirmed) return unconfirmedStop("background task", view.who);
      return stopped === tasks.length
        ? { ok: true, text: `Stopped the background task of ${view.who}; it goes on.` }
        : { ok: false, text: `Could not confirm the stop of the background task of ${view.who}; check /list.` };
    }
    if (view.state === "limit") return nothingStopped(`${view.who} waits for an API limit and goes on by itself`);
    if (HEALTHY.has(view.state)) return nothingStopped(`${view.who} is working again or waits for your answer`);
    if (!control) return nothingStopped(`no run is open for ${view.who}`);
    // Not awaited: an interrupt ends only when the run does.
    faults.contain("todo.stopHolder", requestStop({ ledger, registry, now }, session.id, { by: actor, code: "operator_stop" }), { todo: todoId });
    return { ok: true, text: `Stopping the run of ${view.who}.` };
  };
  /** True while a queued main todo of an unpaused folder names this session as its holder. */
  const holdsWaiting = (session: SessionInfo): boolean => {
    const run = session.currentRun;
    const order = run?.orderId ?? session.id;
    return ledger.queuedTodoFolders("main").some((folder) => !ledger.todoPaused(folder) && queued(folder).some((t) =>
      (readTodoWait(ledger, t.id)?.holder ?? []).some((h) =>
        h.sessionId === session.id || h.orderId === order || (h.todoId !== undefined && h.todoId === run?.todoId))));
  };
  /** The ONE liveness check (ADR-0128): a main-lane todo runs in the folder AND a live run backs it. A session is
   *  keyed by the order that first created it and later todos reuse the folder's session, so the folder's open
   *  main session counts, not only the todo's own order. A todo with no order yet is just starting. */
  const liveHolderIn = (folder: string): boolean => {
    const running = ledger.listTodos({ folder, statuses: ["running"] }).filter((t) => t.lane !== "side");
    if (!running.length) return false;
    // Any running main-lane session counts: findByFolder returns only the newest open one, and a newer idle
    // session would hide an older running one.
    if (q.registry.list().some((s) => s.order.folder === folder && !s.lane && !s.mainWorkspace && s.status === "running")) return true;
    return running.some((t) => !t.orderId || q.registry.get(t.orderId)?.status === "running");
  };
  /** The ONE decision for the alert's quiet rule and the card's "running now" line (ADR-0128 AC4): a holder-type
   *  wait is live while a live run holds the folder, or, for a commit wait, while the commit finish holds the
   *  folder's repository (it holds every folder in the repo, in memory, capped at 30 min). */
  const holderIsLive = (folder: string, reason: string): boolean => {
    if (reason === "tool_approval" || reason === "background_task") return sessionHoldOf(registry, folder)?.reason === reason;
    if (!HOLDER_WAITS.has(reason)) return false;
    if (reason === "finishing a commit" && commitFinishInFlight(folder)) return true;
    // A direct order can hold a slot without having a running todo. Require
    // an attached, active worker. A registry entry alone may be stale.
    if (SESSION_HOLD_REASONS.has(reason)) {
      const session = registry.findByFolder(folder);
      const control = session?.status === "running" ? registry.getControl(session.id) : undefined;
      if (control && (control.active?.() === true || parkedChecks.get(control) === "scheduled")) return true;
    }
    return liveHolderIn(folder);
  };
  /** A running todo in the folder (main lane): the queue is busy, not stuck. */
  const runningIn = (folder: string): boolean => ledger.listTodos({ folder, statuses: ["running"] }).length > 0;
  /** R.4: who holds the folder, as every surface says it. Stored in the alert row, so it never carries a command. */
  const waitHolder = (t: TodoRow, wait: TodoWait): string | undefined => {
    try {
      const holder = wait.holder ?? (q.mainWorkspace ? undefined : holderFor(t, wait.reason));
      const held = holdersText(holder, holderView(), now(), "worker");
      if (held) return held;
      return HOLDER_WAITS.has(wait.reason) && !q.mainWorkspace ? "no run is recorded in this folder now; tap retry now" : undefined;
    } catch {
      return undefined;
    }
  };

  const describePosition = (t: TodoRow): number => ledger.queuedMainCount(t.folder, t.id);

  /** A customer todo is marked in every /todo line (ADR-0093): the operator must see whose work it is. */
  const label = (t: TodoRow): string => (t.createdBy === "customer" ? `[customer] ${todoLabel(t)}` : todoLabel(t));
  const renderProject = (folder: string, history: boolean, audience: "operator" | "worker" = "worker"): string => {
    const all = ledger.listTodos({ folder, statuses: ["running", "queued"] });
    const name = all[0]?.project ?? ledger.listTodos({ folder, limit: 1 })[0]?.project ?? basename(folder);
    const paused = ledger.todoPaused(folder);
    const lines = [`📋 ${name}${paused ? ` — paused (${paused.reason})` : ""}`];
    const t0 = now();
    for (const t of all) {
      if (t.status !== "running" || t.lane === "side") continue;
      // Held in an API wait (ADR-0047, ADR-0060): still running, but say why it is quiet, when it goes on,
      // and that `retry` ends the wait now.
      const wait = apiWait(ledger, t.orderId, t0);
      lines.push(
        wait
          ? `  ⏳ #${t.id} ${sizeTag(t)} ${heldText(wait.limit)} · resumes ${resumeClock(wait.resumesAt, t0)} UTC · /todo retry ${t.id} resumes now — ${label(t)}`
          : `  ▶ #${t.id} ${sizeTag(t)} running ${Math.max(0, Math.round((t0 - (t.startedAt ?? t0)) / 60_000))}m — ${label(t)}`,
      );
    }
    all.filter((t) => t.status === "queued" && t.lane === "main").forEach((t, i) => {
      const w = readTodoWait(ledger, t.id); // why it has not started, in plain words (bug 2026-11-12)
      const retry = w && w.reason !== "tool_approval" && w.reason !== "background_task" ? ` (/todo retry ${t.id} re-checks now)` : "";
      lines.push(`  ${i + 1}. #${t.id} ${sizeTag(t)} ${label(t)}${w ? `\n     ⏳ ${waitLine(w, holderView(), t0, audience)}${retry}` : ""}`);
    });
    // Parked continuations (ADR-0029): each waits on one decision.
    for (const t of ledger.listTodos({ folder, statuses: ["waiting"] })) {
      lines.push(`  ⏸ #${t.id} ${sizeTag(t)} waiting on decision #${(t.waitingOn ?? "?").slice(0, 8)} — ${label(t)}`);
    }
    // Ready, but waiting for the operator's check (ADR-0085): accept or reject on the attention item.
    for (const t of ledger.listTodos({ folder, statuses: ["awaiting-acceptance"] })) {
      lines.push(`  ✋ #${t.id} ${sizeTag(t)} waiting for your check — ${label(t)}`);
    }
    // Kept work (ADR-0027): waiting retries, then failed todos with how to re-run them.
    for (const t of ledger.listTodos({ folder, statuses: ["retry"] })) {
      lines.push(`  ↻ #${t.id} ${sizeTag(t)} retry ${t.attempts}/${ladder().length} ${dueIn((t.retryAt ?? t0) - t0)} (${t.failure ?? "stopped"}) — ${label(t)}`);
    }
    for (const t of ledger.listTodos({ folder, statuses: ["failed"], limit: FAILED_SHOWN })) {
      lines.push(`  ✗ #${t.id} ${sizeTag(t)} failed — ${label(t)} (/todo retry ${t.id})`);
    }
    // Side lanes (ADR-0057): their own group, with the kind — running ones, then those waiting for a slot.
    const side = all.filter((t) => t.lane === "side");
    if (side.length) {
      lines.push("  Side lanes:");
      for (const t of side) {
        lines.push(
          t.status === "running"
            ? `  ▷ #${t.id} ${sizeTag(t)} side·${t.laneKind} running ${Math.max(0, Math.round((t0 - (t.startedAt ?? t0)) / 60_000))}m — ${label(t)}`
            : `  ▷ #${t.id} ${sizeTag(t)} side·${t.laneKind} waits for a side slot — ${label(t)}`,
        );
      }
    }
    if (history) {
      for (const t of ledger.listTodos({ folder, statuses: ["done", "cancelled"], limit: HISTORY_SHOWN })) {
        lines.push(`  ${t.status === "done" ? "✓" : "–"} #${t.id} ${sizeTag(t)} ${t.status} — ${label(t)}`);
      }
    }
    return lines.join("\n");
  };

  /** A customer brief (ADR-0093): always a side todo of the customer path, never in the main queue. It starts
   *  at once when the seam says so, waits as a queued customer todo when it must, and is refused (no todo)
   *  when it can never run. */
  const submitCustomer = async (p: Parameters<TodoQueue["submit"]>[0], folder: string, project: string, deps: DispatchDeps): Promise<string> => {
    const kind = p.kind ?? (deps.customerSessions ?? DEFAULT_CUSTOMER_SESSIONS_CFG).defaultKind;
    const placed = customerPlace(folder, deps, p.workClass, kind);
    if ("refuse" in placed) {
      ledger.recordEvent("dispatch_refused", { folder, data: { project, workClass: p.workClass, reason: "customer_fence", text: placed.refuse }, cause: p.cause });
      return `Not started: ${placed.refuse}.`;
    }
    const sized = resolveSize({ forced: "customer" }, deps.sizes ?? DEFAULT_SIZES_CFG);
    const t = addTodo(
      { project, folder, brief: p.brief, workClass: p.workClass, createdBy: "customer", cause: p.cause, lane: "side", laneKind: kind, size: sized.size, sizeBy: sized.by },
      now(),
    );
    recordSize(t, { by: sized.by, forced: "customer" });
    if (p.parentOrderId) parents.set(t.id, p.parentOrderId);
    refresh(deps, p.cause);
    if ("start" in placed) {
      const r = await launch(t, { deps, replyChat: CUSTOMER_CHAT }, false);
      if (r.kind !== "refused") return `${r.text} (todo #${t.id}) ${sizeNote(sized)}`;
      if (r.reason === "customer_fence" || r.reason === "not_found" || r.reason.startsWith("lane_")) {
        closeUnrun(t.id, "cancelled", r.text);
        refresh(deps, p.cause);
        return r.text;
      }
      // Held after all (reload, cooldown, reserve): it stays queued and the next tick retries.
    }
    const why = "wait" in placed ? placed.wait : "a hold";
    ledger.recordEvent("todo_queued", { folder, data: { project, id: t.id, lane: "side", customer: true, reason: why }, cause: p.cause });
    return `queued as customer #${t.id} for ${project}: ${why}. It starts by itself when a customer slot is free; its result goes to the operator.`;
  };

  const api: TodoQueue = {
    holdsWaiting,
    stopHolder,
    async submit(p, deps, replyChat) {
      // The fallback launcher records operator submits only: a customer one is never a launcher for operator todos.
      if (replyChat !== CUSTOMER_CHAT) lastSeen = { deps, replyChat };
      promoteDue();
      // One open todo per incident (project + fingerprint): a `waiting` one counts as open.
      if (p.incidentId !== undefined) {
        const incident = ledger.incidentById(p.incidentId);
        if (incident && isMonitorIncident(incident) && (p.planId === undefined || !p.wizardApproval ||
            storedWizardPlan(ledger, p.planId)?.incident?.id !== incident.id))
          throw new PortfolioConflict();
        const open = ledger.todosForIncident(p.incidentId).find((t) => OPEN_INCIDENT_TODO.has(t.status));
        if (open) return `incident #${p.incidentId} already has an open todo (#${open.id}, ${open.status}) — no second one was made.`;
      }
      // One todo per PR round (the unique index also holds it): a second submit of the pair is "already queued".
      if (p.prLinkId !== undefined && p.prRound !== undefined) {
        const have = ledger.todoForRound(p.prLinkId, p.prRound);
        if (have) return `round ${p.prRound} of PR link #${p.prLinkId} is already queued (todo #${have.id}, ${have.status}) — no second one was made.`;
      }
      // One open todo per change-set leg (the unique index also holds it): a second submit names the open one.
      if (p.changesetLegId !== undefined) {
        if (replyChat === CUSTOMER_CHAT) return "A change-set leg is operator work: nothing was queued.";
        const open = ledger.openTodoForLeg(p.changesetLegId);
        if (open) return `change-set leg ${p.changesetLegId} already has an open todo (#${open.id}, ${open.status}) — no second one was made.`;
      }
      // A PR round never runs under Codex, in a lane or in the folder: no governor hook holds its one push (ADR-0097).
      if (p.prLinkId !== undefined && deps.providers?.ownWork === "codex") return `PR round not queued: a round needs the Claude worker's governor, and the worker SDK is Codex.`;
      const wizard = p.planId === undefined ? undefined : storedWizardPlan(ledger, p.planId);
      const ordinaryPlan = p.planId !== undefined && wizard === undefined;
      const privatePlanEligible = ordinaryPlan && p.execution === "exclusive" && q.mainWorkspace && deps.mainWorkspaceRuntime;
      const normalized = normalizeTodoSubmission(privatePlanEligible ? { ...p, execution: "auto" } : p,
        { ...deps, workRoot: deps.workRoot ?? q.dispatchOpts?.root, desks: q.dispatchOpts?.desks }, replyChat === CUSTOMER_CHAT);
      const { folder } = normalized;
      if (wizard !== undefined && (!wizard || !p.wizardApproval || folder !== wizard.scope.folder || replyChat === CUSTOMER_CHAT ||
          p.workClass !== "interactive" || p.lane === "side" || p.execution !== "exclusive" ||
          p.operatorMessageId !== undefined || p.portfolio || p.ciTask))
        return "The wizard plan requires its reviewed operator approval and checkout.";
      const planCfg = deps.plans ?? DEFAULT_PLANS_CFG;
      const approvedPlan = () => {
        const row = p.planId === undefined ? undefined : ledger.planById(p.planId);
        if (!row || row.folder !== folder || row.project !== normalized.project || row.todoId !== undefined ||
            (row.status !== "draft" && row.status !== "sent" && row.status !== "approved") ||
            p.brief !== planCfg.executeBrief.replaceAll("{path}", row.path)) return;
        if (matchesPlanApproval(exactPlanApproval({ ledger, cfg: planCfg }, row, row.version), p.planApproval)) return row;
      };
      const planRefusal = "The plan requires its current reviewed operator approval and checkout.";
      if ((p.planApproval && !ordinaryPlan) || (ordinaryPlan && (!folder || replyChat === CUSTOMER_CHAT ||
          p.workClass !== "interactive" || p.lane === "side" || p.execution !== "exclusive" ||
          p.operatorMessageId !== undefined || p.portfolio || p.ciTask || !approvedPlan()))) return planRefusal;
      if (p.portfolio && (!folder || folder !== p.portfolio.assignment.folder || replyChat === CUSTOMER_CHAT ||
          p.workClass !== "background" || p.lane === "side" || p.planId !== undefined || p.operatorMessageId !== undefined || p.ciTask))
        throw new PortfolioConflict();

      if (p.ciTask && (!folder || replyChat === CUSTOMER_CHAT || p.lane === "side" || p.workClass !== "background"))
        return "CI assignment refused by the project queue.";
      // Unknown project: dispatch reports it exactly as before, and no todo is created.
      const traced = { cause: p.cause, parentOrderId: p.parentOrderId };
      if (!folder) return dispatchToProject(p.project, p.brief, deps, replyChat, { ...q.dispatchOpts, root: deps.workRoot ?? q.dispatchOpts?.root, workClass: p.workClass, ...traced });
      const project = basename(folder);
      const hold = nativeHold(folder);
      if (hold) return replyChat === CUSTOMER_CHAT ? "Project unavailable." : hold;
      if (replyChat === CUSTOMER_CHAT) return submitCustomer(p, folder, project, deps);
      const { sideKind, forced, sized, sizeFields, verifyFields } = normalized;
      // ADR-0125: an operator's own order (the live turn, main queue) lifts a pause the operator set, and nothing else does.
      // From here to `addTodo` the code is synchronous, so no pause can land in between.
      let paused = ledger.todoPaused(folder);
      let liftNote = "";
      let lifted: { ahead: number } | undefined;
      let conflictShown = false;
      if (paused) {
        if (p.operatorMessageId !== undefined && !sideKind && paused.reason === MANUAL_PAUSE_REASON) {
          const ahead = ledger.queuedMainCount(folder);
          const r = liftPause(folder);
          if (!r.lifted) conflictShown = true;
          if (r.lifted) {
            lifted = { ahead };
            paused = undefined;
            liftNote = `the queue was paused by request; resumed because this order came from you${ahead > 0 ? ` — ${ahead} older todo(s) run first` : ""}. `;
          } else {
            liftNote = `${conflictPauseText(project, r.conflict)} `;
          }
        }
        if (!lifted && !conflictShown) liftNote += `Ask the operator whether to resume it now (/todo resume ${project}); until then it waits. `;
      }
      // A waiting /reload (3 Dec 2026): new work is queued, not started and not refused; it starts after the reload.
      const reloadHeld = deps.lifecycle?.reloadPending?.() === true;
      const mustWait = !!paused || busy(folder) || !!queueHead(folder) || commitHeld(folder) || reloadHeld;
      const sizeSet = (t: TodoRow) =>
        recordSize(t, { by: sized.by, chosen: p.size, override: p.operatorSize, engine: p.engineSize, why: sized.why, forced, ...(p.longContext === true && sized.size === "big" ? { long: true } : {}) });
      const said = ` ${sizeNote(sized)}`;
      // A side brief (ADR-0057) for a project whose main lane cannot take it now runs beside it, or
      // waits for a side slot. For a free project it simply runs in the main lane, below. A big one runs
      // in the main lane: a big order needs the plan gate, which a side lane does not have (ADR-0072).
      // A PR round is always its own lane, free project or not, whatever its size: the main folder is on another branch.
      let sideNote = sideKind && sideKind !== "pr" && sized.size === "big" ? " (not as a side lane: a big order runs in the main lane, where its plan waits for the operator's approval)" : "";
      // A shared-folder kind (read-only, ops, test) never edits the folder, so it is a side lane even for a free project:
      // in the main lane the clean-tree rule of the big-session handoff would hold it (prod-ops #1418, 2026-11-17).
      // A free project under a hold is still refused by dispatch below, as before.
      if (sideKind && (sideKind === "pr" || (sized.size !== "big" && (mustWait || (isSharedFolderKind(sideKind) && !holdReason(deps, p.workClass, now())))))) {
        const can = sideCheck(folder, deps, p.workClass, sideKind);
        if ("queue" in can && sideKind === "pr") return `PR round not queued: it needs a side lane of its own, and ${can.queue}.`;
        if ("queue" in can) {
          sideNote = ` (not as a side lane: ${can.queue})`;
        } else {
          const t = addTodo(
            { project, folder, brief: p.brief, team: p.team, workClass: p.workClass, createdBy: p.workClass === "interactive" ? "operator" : "company", cause: p.cause, planId: p.planId, lane: "side", laneKind: sideKind, ...sizeFields, ...verifyFields },
            now(),
          );
          sizeSet(t);
          if (p.parentOrderId) parents.set(t.id, p.parentOrderId);
          refresh(deps, p.cause);
          if ("ok" in can) {
            const r = await launch(t, { deps, replyChat }, false);
            if (r.kind !== "refused") return `${r.text} (todo #${t.id})${said}`;
            if (r.reason === "pr_worktree") {
              failPrRound(t, r.text);
              refresh(deps, p.cause);
              return r.text;
            }
            if (r.reason.startsWith("lane_")) {
              toMainLane(t, r.reason);
              return `${r.text} — so it was queued in the main lane as #${t.id} instead; it starts after the work ahead of it.${said}`;
            }
            // Held after all (reload, cooldown): it stays a queued side todo and the next tick retries.
          }
          const why = "wait" in can ? can.wait : "a hold";
          ledger.recordEvent("todo_queued", { folder, data: { project, id: t.id, lane: "side", kind: p.kind, reason: why }, cause: p.cause });
          notice({ deps, replyChat }, t, `→ queued side #${t.id} ${sizeTag(t)} for ${project} (${p.kind}): waits for a side slot — ${why}`, "ack");
          return (
            `queued as side #${t.id} for ${project} (${p.kind}) — it waits for a free side slot (${why}) and then starts by itself ` +
            `beside the main task, without waiting for the main queue. Do NOT forward it again; you get its result like any dispatch.` +
            said
          );
        }
      }
      // A free project under a hold (reload, cooldown, reserve) is refused exactly as before, by
      // dispatch itself, and no todo is created — the queue never turns a refusal into a promise.
      if (!mustWait && holdReason(deps, p.workClass, now())) {
        if (p.portfolio) throw new PortfolioConflict();
        if (p.planApproval) return "The project is held. Review the approved plan after the hold clears.";
        if (wizard) return "The project is held. Review the wizard plan after the hold clears.";
        if (lifted) recordResumedByOrder(folder, project, p.operatorMessageId, undefined, lifted.ahead, p.cause);
        return liftNote + (await dispatchToProject(folder, p.brief, deps, replyChat, { ...q.dispatchOpts, root: deps.workRoot ?? q.dispatchOpts?.root, workClass: p.workClass, ...traced }));
      }
      const enqueue = (after?: Array<() => void>) => addTodo(
        { project, folder, brief: p.brief, team: p.team, workClass: p.workClass, createdBy: p.workClass === "interactive" ? "operator" : "company", cause: p.cause, planId: p.planId, ...sizeFields, ...verifyFields },
        now(), after,
      );
      // A restart can never expose a queued specialist without its release check.
      const after: Array<() => void> = [];
      const portfolio = p.portfolio;
      let receipt: { revision: number; todoId: number } | undefined;
      const t = portfolio || p.ciTask || wizard || ordinaryPlan ? ledger.transaction(() => {
        const ordinary = ordinaryPlan ? approvedPlan() : undefined;
        if (ordinaryPlan && !ordinary) return undefined;
        const plan = wizard ? ledger.planById(wizard.planId) : undefined;
        let linkedIncident;
        if (wizard) {
          const stamp = p.wizardApproval;
          const approved = plan && stamp && ["draft", "sent", "approved"].includes(plan.status) && plan.todoId === undefined &&
            plan.version === stamp.version && plan.sha256 === stamp.sha256 &&
            wizardPlanAdmission(ledger, plan, deps.workRoot ?? q.dispatchOpts?.root, registry);
          if (!approved || approved.task.workKind !== p.workKind || approved.incident?.id !== p.incidentId ||
              approved.incident && !monitorVerification(deps.verify, project) ||
              wizardDigest(approved.acceptance) !== wizardDigest(p.acceptance)) throw new PortfolioConflict();
          linkedIncident = approved.incident;
        }
        if (portfolio) {
          const task = readyPortfolioTask(ledger, portfolio.assignment, deps.workRoot ?? q.dispatchOpts?.root, now());
          if (task.workKind !== p.workKind || !p.acceptance ||
              acceptanceDigest(p.acceptance) !== acceptanceDigest(operatorCriteria(task.criteria))) throw new PortfolioConflict();
        }
        const row = enqueue(after);
        if (ordinary) {
          const approval = { ...p.planApproval!, todoId: row.id };
          ledger.setMeta(planBuildKey(row.id), approval, now());
          ledger.upsertPlan({ ...ordinary, status: "executing", todoId: row.id, heldAt: undefined });
          ledger.recordEvent("plan_approved", { folder, data: approval, cause: p.cause });
          answerPlanBuildReview({ ledger, trace: deps.trace }, ordinary, p.planApprovalBy);
        }
        if (plan) ledger.upsertPlan({ ...plan, status: "executing", todoId: row.id });
        if (linkedIncident) {
          if (row.incidentId !== linkedIncident.id) throw new PortfolioConflict();
          bindMonitorIntake(ledger, linkedIncident, { todoId: row.id }, now());
        }
        if (p.ciTask) bindCiTask(ledger, p.ciTask, row);
        if (portfolio) receipt = { ...bindPortfolioTodo(ledger, portfolio.assignment, row, now()), todoId: row.id };
        return row;
      }) : enqueue();
      if (!t) return planRefusal;
      if (receipt) portfolio?.committed(receipt);
      for (const fn of after) fn();
      sizeSet(t);
      if (p.parentOrderId) parents.set(t.id, p.parentOrderId);
      refresh(deps, p.cause); // a queued todo is the thread's open work
      if (lifted) recordResumedByOrder(folder, project, p.operatorMessageId, t.id, lifted.ahead, p.cause);
      if (mustWait) {
        p.onMainAccepted?.(t.id);
        if (paused?.reason === MANUAL_PAUSE_REASON) timing(t.id, "held");
        // A lifted pause releases the queue in every mode, so the older todos start first (FIFO). A free, empty queue never
        // gets here: it keeps its one direct launch below, and a release there would start the same todo twice.
        if((q.mainWorkspace && !paused) || lifted) void release(folder,{deps,replyChat},true).catch(e=>faults.report("todo.parallelSubmit",e));
        const position = describePosition(t);
        const hold = !paused && !lifted ? sessionHoldOf(registry, folder) : undefined;
        const why = hold && hold.reason !== "plan_held" ? hold.text : undefined;
        const held = !paused && !lifted ? holdersText(folderHolders(folder), holderView(), now(), "worker") : "";
        ledger.recordEvent("todo_queued", { folder, data: { project, id: t.id, position, paused: !!paused }, cause: p.cause });
        notice({ deps, replyChat }, t, `→ queued #${t.id} ${sizeTag(t)} for ${project} (position ${position}): ${todoLabel(t)}${lifted ? ` — ${liftNote.trim()}` : why ? ` — ${why}` : ""}`, "ack");
        return (
          `queued as #${t.id} for ${project}, position ${position}` +
          (paused && conflictShown
            ? ` — ${liftNote}`
            : paused
            ? ` — its queue is PAUSED (${paused.reason}); it starts after the queue is resumed. ${liftNote}`
            : lifted
              ? ` — ${liftNote}`
            : hold?.reason === "plan_held"
              ? ` — ${project} is held at its big plan ${hold.plan} until the operator taps Approve & build (or Changes / Drop) on its card; this brief starts by itself once the hold lifts. `
            : why
              ? ` — ${why} This task starts when the work ahead of it finishes. `
              : ` — ${project} is busy, so this brief waits and starts by itself when the work ahead of it is done. `) +
          (held ? `Now ${held} ` : "") +
          `Do NOT forward it again; you get its result like any dispatch. Tell the operator its number and position.` +
          sideNote +
          said
        );
      }
      const r = await launch(t, { deps, replyChat }, false);
      if (r.kind === "refused") {
        if (r.reason === "goal_stale" || r.reason === "portfolio_stale" || r.reason === "plan_version_changed") return r.text;
        if (r.reason === "busy" || r.reason === "ci_session_open" || r.reason === "portfolio_session_open" || q.mainWorkspace) {
          p.onMainAccepted?.(t.id);
          const w = readTodoWait(ledger, t.id);
          return `queued as #${t.id} for ${project} — ${w ? waitLine(w, holderView(), now(), "worker") : waitWords(r.reason)}`;
        }
        // A session with another guard is open (ADR-0094): the brief is kept and starts when it has ended.
        if (r.reason === "guard_mismatch") {
          p.onMainAccepted?.(t.id);
          ledger.recordEvent("todo_queued", { folder, data: { project, id: t.id, position: describePosition(t), paused: false, why: "guard_mismatch" }, cause: p.cause });
          return `queued as #${t.id} for ${project} — a session with a different instruction-file guard is open, so this brief waits and starts by itself once it has ended. Do NOT forward it again.`;
        }
        // A change-set step is never delivered into an open session: kept queued until the session has ended.
        if (r.reason === "leg_session_open") {
          p.onMainAccepted?.(t.id);
          return `queued as #${t.id} for ${project} — a session is open there, and a change-set step is never delivered into one, so it waits and starts by itself once that session has ended. Do NOT forward it again.`;
        }
        // A main-queue PR round found the folder on another branch: `launch` failed the todo and took the round back.
        if (r.reason === "pr_branch") {
          refresh(deps, p.cause);
          return r.text;
        }
        // Held (cooldown, reserve, reload): refused exactly as before — this brief is not kept.
        ledger.transaction(() => {
          closeUnrun(t.id, "cancelled", `refused: ${r.reason}`);
          takeBackPlan(t, deps);
        });
        refresh(deps, p.cause);
        return r.text;
      }
      // The size it runs at: a brief delivered into a live session went out big (ADR-0072, fail closed).
      p.onMainAccepted?.(t.id);
      const ran = ledger.todoById(t.id) ?? t;
      return `${liftNote}${r.text} (todo #${t.id})${sideNote}${r.kind === "delivered" ? unverifiedTail(t, { deps, replyChat }) : ""} ${ran.size === sized.size ? sizeNote(sized) : `— size big (${r.kind === "delivered" ? "delivered into a live session: no size guard there" : "Neo ran it big"})`}`;
    },

    isReverifying: id => reverifying.has(id),
    async reverify(id, by) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      const hold = nativeReverifyHold(ledger, t, by, now());
      if (hold) return hold;
      if (!isReverifyEligible(t)) {
        return `#${id} cannot be re-verified: it is ${t.status}${t.status === "failed" && t.failure ? ` (${t.failure})` : ""}. Only a todo that failed verification, or waits for your check, can.`;
      }
      // The outcome keeps the claim; the events table is pruned, so it is only the fallback.
      const claim = t.orderId ? ledger.orderFacts(t.orderId).claim ?? ledger.latestClaim(t.orderId) : undefined;
      if (!t.orderId || !claim || (claim.status !== "ready" && claim.status !== "no_change_needed")) {
        return `#${id} has no success claim on its last order${claim ? ` (it claimed ${claim.status})` : ""}: there is nothing to verify.`;
      }
      const hub = launcher()?.deps.verify;
      if (!hub) return "verification is not wired";
      if (hub.modeFor(t.project) === "off") return `verification is off for ${t.project}.`;
      if (reverifying.has(id)) return `#${id} is being re-verified already.`;
      reverifying.add(id);
      try {
        const startedAt = now();
        const r = await hub.reverify(t.orderId, by === "operator" ? "operator" : "company");
        if (!r.ok) return r.text;
        const changed = nativeReverifyHold(ledger, t, by, now());
        if (changed) return changed;
        // Observe records only (spec 7.4); enforce moves the todo per section 5.
        if (hub.modeFor(t.project) !== "enforce") return `${r.text} (observe mode: the todo is unchanged)`;
        // Replay the completed check atomically. A crash or refused check must
        // never leave a failed todo with a running verification clock.
        if (q.queueTiming !== false) faults.guard("todo.recheckTiming", () => ledger.transaction(() => {
          const row = ledger.todoById(id);
          if (row?.orderId !== t.orderId || row?.status !== t.status) return;
          const previous = readQueueTimeline(ledger, id, startedAt);
          if (!previous?.starts || previous.at > startedAt || (previous.phase !== "closed" && previous.phase !== "held")) return;
          recordQueuePhase(ledger, id, "verifying", startedAt, t.orderId);
          recordQueuePhase(ledger, id, previous.phase, now(), t.orderId);
        }), { todo: id });
        return `${r.text}\n${await api.applyVerdict(id, r.end)}`;
      } finally {
        reverifying.delete(id);
      }
    },

    async acceptTodo(id, at) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      const hold = nativeHold(t.folder);
      if (hold) return hold;
      if (t.status !== "awaiting-acceptance") return `#${id} is not waiting for your check (it is ${t.status}).`;
      ledger.transaction(() => {
        const proof = boundTodoVerification(ledger, t);
        const verificationId = proof?.row.result === "pass" && at >= proof.row.endedAt &&
          (proof.verdict === "ready" || proof.verdict === "no_change_needed") ? proof.row.id : undefined;
        const passes = { ...t.passes };
        const items = verificationId === undefined ? acceptanceState(t.acceptance, passes).unmetHuman :
          t.acceptance.filter(item => item.kind === "required-human");
        for (const i of items) passes[i.id] = { by: "operator", at, ...(verificationId === undefined ? {} : { verificationId }) };
        ledger.updateTodo(id, { status: "done", passes, endedAt: at });
        const verdict = t.orderId ? ledger.orderFacts(t.orderId).verdict : undefined;
        timing(id, verdict === "ready" || verdict === "no_change_needed" ? "verified" : "closed", at, t.orderId);
        ledger.recordEvent("acceptance_accepted", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id, ...(verificationId === undefined ? {} : { verificationId }) }, cause: t.cause });
        settleVerifyItems(t, at);
      });
      const done = ledger.todoById(id);
      if (done && q.onDone) faults.guard("todo.onDone", () => q.onDone!(done), { todo: id });
      if (t.cause) ledger.closeSupersededTodos(t.cause.threadId, t.folder, id, at);
      const merge = queueHeldMerge(t);
      refresh(launcher()?.deps, t.cause);
      return `#${id} accepted: done.${merge ? ` Queued #${merge.id} to merge its branch.` : ""}`;
    },

    async rejectTodo(id, at) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      const hold = nativeHold(t.folder);
      if (hold) return hold;
      if (t.status !== "awaiting-acceptance") return `#${id} is not waiting for your check (it is ${t.status}).`;
      ledger.transaction(() => {
        ledger.updateTodo(id, { status: "failed", failure: "acceptance_rejected", result: "rejected at acceptance", endedAt: at });
        timing(id, "closed", at, t.orderId);
        ledger.recordEvent("acceptance_rejected", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id }, cause: t.cause });
        settleVerifyItems(t, at);
      });
      refresh(launcher()?.deps, t.cause);
      // A customer branch stays (ADR-0093): the line names it, so the operator can delete or read it.
      const kept = t.createdBy === "customer" && t.orderId ? (ledger.listEvents({ kind: "todo_lane_merge_held", orderId: t.orderId, limit: 1 })[0]?.data as { branch?: unknown } | undefined)?.branch : undefined;
      return `#${id} rejected: failed (acceptance_rejected).${typeof kept === "string" ? ` Branch ${kept} is kept, not merged.` : ""}`;
    },

    async applyVerdict(id, v) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      if (t.status !== "failed" && t.status !== "awaiting-acceptance") return `#${id} is not failed or waiting for your check (it is ${t.status}).`;
      const afterCommit: Array<() => void> = [];
      const result = ledger.transaction(() => applyTodoVerdictEffects(ledger, t, v, now(), () => {
        const merge = queueHeldMerge(t, afterCommit);
        return merge ? `done (queued #${merge.id} to merge its branch)` : "done";
      }));
      for (const effect of afterCommit) faults.guard("todo.afterVerdict", effect, { todo: id });
      timing(id, result.done ? "verified" : result.todo.status === "awaiting-acceptance" ? "held" : "closed", now(), t.orderId);
      if (result.done && q.onDone) faults.guard("todo.onDone", () => q.onDone!(result.todo), { todo: id });
      refresh(launcher()?.deps, t.cause);
      return `#${id}: ${result.next}.`;
    },

    async _finishForTest(end) {
      // The launcher the todo was started with: a customer todo's end goes through the customer launcher.
      const row = ledger.todoByOrder(end.orderId);
      const l = row?.createdBy === "customer" ? customerLauncherFn() : launcher();
      if (l) await finish(end, l);
    },

    recheckProject,
    async pump() {
      promoteDue();
      await pumpAll();
    },

    releaseOrphans() {
      const resumed: number[] = [];
      const cancelled: number[] = [];
      for (const t of ledger.listTodos({ statuses: ["waiting"], limit: PAGE_MAX })) {
        if (!t.waitingOn) continue;
        const dec = ledger.decisionById(t.waitingOn);
        if (dec && answerable(dec)) continue; // still open (or expired: a late answer still resumes it)
        // A plan card follows its plan (ADR-0036): answered there, the plan is built, done or dropped.
        if (dec?.status === "answered" && dec.answer && reviewedPath(dec.question) === undefined) {
          api.decisionAnswered(dec.id, dec.question, dec.answer);
          resumed.push(t.id);
          continue;
        }
        const why = dec ? `${dec.status}${dec.answer ? `: ${dec.answer}` : ""}` : "not found";
        closeUnrun(t.id, "cancelled", `its decision #${t.waitingOn.slice(0, 8)} closed (${why})`, { waitingOn: null });
        cancelled.push(t.id);
      }
      if (resumed.length || cancelled.length) ledger.recordEvent("todos_orphans_released", { data: { resumed, cancelled } });
      return { resumed, cancelled };
    },

    decisionAnswered(decisionId, question, answer) {
      const parked = ledger.todosWaitingOn(decisionId);
      if (ledger.planByCard(decisionId) || reviewedPath(question) !== undefined) {
        const privatePlanWait = parked.find(t => ledger.mainWorkspaceForTodo(t.id));
        if (privatePlanWait) return privatePlanWait;
      }
      requeueFirst(parked, t => {
        const brief = `${t.brief}\n\n${answerLine(decisionId, question, answer)}`;
        ledger.updateTodo(t.id, { status: "queued", waitingOn: null, brief });
        timing(t.id, ["resumed", "queued"]);
        ledger.recordEvent("todo_resumed", { folder: t.folder, data: { project: t.project, id: t.id, decision: decisionId }, cause: t.cause });
      });
      for (const t of parked) refresh(launcher()?.deps, t.cause);
      if (parked.length === 0) {
        // Answered while the run's handoff is still writing its note: nothing is parked YET. Hold the
        // answer for that order's continuation instead of letting the caller open a second session.
        const dec = ledger.decisionById(decisionId);
        const t = dec?.orderId ? ledger.todoByOrder(dec.orderId) : undefined;
        // A side lane still running when its question is answered (ADR-0057): hold the answer for its
        // continuation (finishSide), so it never goes into the folder's main session.
        if (t && t.lane === "side" && t.status === "running" && t.orderId) {
          earlyAnswers.set(t.orderId, [...(earlyAnswers.get(t.orderId) ?? []), answerLine(decisionId, question, answer)]);
          return t;
        }
        if (!t || !handoffInFlight(t.folder)) return undefined;
        const orderId = t.orderId!;
        earlyAnswers.set(orderId, [...(earlyAnswers.get(orderId) ?? []), answerLine(decisionId, question, answer)]);
        // Normally the settled handoff's afterHandoff takes it. If nothing did by the time the handoff
        // settles (a checkpoint handoff), queue the continuation with the answer here — never drop it.
        void awaitHandoff(t.folder).then(() => {
          const left = takeAnswers(orderId);
          if (!left) return;
          const cont = continuationOf(t, continuationBrief(t.brief) + left);
          carryLinks(t.id, cont.id);
          ledger.moveTodo(cont.id, 1);
          refresh(launcher()?.deps, t.cause);
          return pumpAll();
        });
        return t;
      }
      void this.pump();
      return ledger.todoById(parked[0]!.id);
    },

    recover(opts) {
      const readCommit = opts.lastCommit ?? lastCommitIn;
      const running = ledger.listTodos({ statuses: ["running"] });
      // A long task is not a lost lease. The singleton daemon owns live and placement handles.
      // Reused canonical sessions can be keyed by an earlier order in the same folder.
      const cut = running.filter((t) => !q.mainWorkspace?.preparing(t.id)
        && !(t.orderId && (live.has(t.orderId) || registry.get(t.orderId)?.status === "running"))
        && !(t.lane === "main" && registry.list().some((s) => s.status === "running" && !s.lane && !s.mainWorkspace && s.order.folder === t.folder)));
      for (const t of cut) {
        const head = readCommit(t.folder);
        const pauseOnFailure = () => {
          if (t.lane === "main" && q.onFailure() === "pause" && !ledger.todoPaused(t.folder) && queued(t.folder).length > 0)
            ledger.setTodoPaused(t.folder, `#${t.id} cut short by a restart`, opts.now);
        };
        // The operator stopped this run before the restart (ADR-0167): it stays stopped, whatever cut it off.
        const asked = ledger.getOutcome(t.orderId ?? "")?.status === "done" ? undefined : operatorStopOf(t);
        if (asked) {
          ledger.updateTodo(t.id, { status: "failed", failure: STOPPED_BY_OPERATOR, result: stopLine(asked, opts.now), endedAt: opts.now, retryAt: null });
          timing(t.id, "closed", opts.now, t.orderId);
          refresh(launcher()?.deps, t.cause);
          continue;
        }
        const privateHold = privatePlanHold(ledger, t);
        if (privateHold) {
          parkPrivatePlan(t, privateHold, opts.now);
          refresh(launcher()?.deps, t.cause);
          continue;
        }
        const hold = recoveryHold(ledger, t, opts.autoReclaim);
        if (hold === "no_progress" || hold === "reclaim_held" || hold === "effect_unknown") {
          ledger.transaction(() => {
            holdForReview(t, hold, opts.now);
            pauseOnFailure();
          });
          timing(t.id, "closed", opts.now, t.orderId);
          refresh(launcher()?.deps, t.cause);
          continue;
        }
        // The worker may have ended durably immediately before the queue callback. A second
        // worker would duplicate side effects. A self-report cannot substitute for verification.
        // Enforce: the restart cut a verification short (spec §6.3, 1.4.10). It is not a passing reason: a
        // re-verify answers it, never a worker re-run.
        if (hold === "completed" || hold === "verifying") {
          const why = hold === "completed" ? "The worker finished before the restart. Re-verify its work before continuing."
            : `interrupted by an engine restart during verification${head ? ` — stopped at: folder HEAD now ${head}` : ""}`;
          ledger.updateTodo(t.id, { status: "failed", endedAt: opts.now, result: why, failure: "verify_unavailable" });
          raiseVerifyFailure(t, "verify_unavailable", why);
          timing(t.id, "closed", opts.now, t.orderId);
          pauseOnFailure();
          ledger.recordEvent("todo_interrupted", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id: t.id, verifying: true }, cause: t.cause });
          refresh(launcher()?.deps, t.cause);
          continue;
        }
        const wait = apiWait(ledger, t.orderId, opts.now);
        const result = `interrupted by an engine restart before it finished${head ? ` — stopped at: folder HEAD now ${head}` : ""}`;
        // A restart is a passing reason (ADR-0027): keep it as `retry` under the same ladder.
        const again = nextRetry(t.attempts, ladder(), opts.now);
        if (again) {
          const retryAt = Math.max(again.retryAt, wait?.resumesAt ?? 0);
          ledger.updateTodo(t.id, { status: "retry", attempts: t.attempts + 1, retryAt, endedAt: opts.now, result, failure: wait?.limit ? "api:rate_limit" : "restart" });
          timing(t.id, "retry", opts.now, t.orderId);
        } else {
          ledger.updateTodo(t.id, { status: "failed", endedAt: opts.now, result: `gave up after ${t.attempts + 1} attempts: ${result}`, failure: "restart" });
          timing(t.id, "closed", opts.now, t.orderId);
          pauseOnFailure();
        }
        ledger.recordEvent("todo_interrupted", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id: t.id }, cause: t.cause });
        refresh(launcher()?.deps, t.cause);
      }
      // No side lane survives a restart, so every worktree under the lane root is an orphan (ADR-0057): a
      // clean one is removed (its branch stays for a retry or the merge todo), a dirty one is kept and raised.
      if (running.length !== cut.length || registry.list().some((s) => s.status === "running" && s.lane)) return cut.length;
      faults.guard("todo.sweepLaneWorktrees", () => {
        const swept = sweepLaneWorktrees(lanesCfg().worktreeRoot, new Set());
        for (const d of swept.dirty) {
          const shown = d.paths.slice(0, 10).join(", ") + (d.paths.length > 10 ? ` (+${d.paths.length - 10} more)` : "");
          raise(ledger, {
            project: basename(d.path), folder: d.path, source: "git", kind: DIRTY_KINDS[0], key: d.path, severity: "high",
            title: `${d.paths.length} uncommitted file${d.paths.length === 1 ? "" : "s"} in a side-lane worktree left by a restart (kept)`,
            detail: `${d.path} · files: ${shown}`,
            facts: { files: d.paths.length, path: d.path },
          }, opts.now);
        }
        if (swept.removed.length || swept.dirty.length) ledger.recordEvent("lane_worktrees_swept", { data: { removed: swept.removed, dirty: swept.dirty.map((d) => d.path) } });
      });
      return cut.length;
    },

    list(project, audience) {
      if (project) {
        const folder = findFolder(project);
        if (!folder) return `No project named "${project}".`;
        if (ledger.listTodos({ folder, limit: 1 }).length === 0 && !ledger.todoPaused(folder)) return `${project}: the todo queue is empty.`;
        return renderProject(folder, true, audience);
      }
      const folders = [...new Set(ledger.listTodos({ statuses: ["running", "queued", "retry", "waiting", "failed", "awaiting-acceptance"] }).map((t) => t.folder))];
      if (folders.length === 0) return "No todos — every project queue is empty.";
      return folders.map((f) => renderProject(f, false, audience)).join("\n\n");
    },

    cancel(id, why) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      const hold = nativeHold(t.folder, id);
      if (hold) return hold;
      if (t.status === "running") {
        // Held in an API wait (ADR-0060): live, never stale — `retry` resumes it now.
        const held = t.orderId ? q.apiWaits?.held(t.orderId) : undefined;
        if (held) return `#${id} is held in a ${held.kind === "rate_limit" ? "limit wait" : "API retry wait"} — \`todo retry ${id}\` resumes it now; cancel only removes queued todos.`;
        // A running todo is stopped with /kill. Only a stale one (no live run, project not busy) is
        // cleared here — and clearing it frees the project, so release the next todo now.
        if (t.lane === "side") {
          // A side lane has its own session: name it, so /kill never stops the project's main task.
          const s = registry.sideLanes(t.folder).find((x) => x.lane?.todoId === t.id);
          if ((t.orderId && live.has(t.orderId)) || s) {
            return `side #${id} is running — stop it with /kill ${s?.name ?? `${t.project}-side-${t.laneKind}`}; cancel only removes queued todos.`;
          }
        } else if ((t.orderId && live.has(t.orderId)) || projectBusy(registry, t.folder)) {
          return `#${id} is running — stop it with /kill ${t.project}; cancel only removes queued todos.`;
        }
        ledger.transaction(() => {
          closeUnrun(id, "cancelled", "cleared: no live run");
          takeBackPlan(t, launcher()?.deps ?? {});
          settleWait(t);
        });
        parents.delete(id);
        refresh(launcher()?.deps, t.cause);
        void this.pump();
        return `cancelled #${id} (it was marked running but ${t.project} has no live run).`;
      }
      // A failed todo waits for the operator (ADR-0027); cancel is giving up on it (ADR-0065).
      if (t.status !== "queued" && t.status !== "retry" && t.status !== "waiting" && t.status !== "failed") return `#${id} is already ${t.status}.`;
      ledger.transaction(() => {
        ledger.updateTodo(id, { status: "cancelled", endedAt: now(), result: why?.reason ? `cancelled: ${why.reason}` : "cancelled", retryAt: null, waitingOn: null });
        takeBackPlan(t, launcher()?.deps ?? {});
        timing(id, "closed");
        settleWait(t);
      });
      parents.delete(id);
      ledger.recordEvent("todo_cancelled", { folder: t.folder, data: { project: t.project, id, by: why?.by ?? "unknown", ...(why?.reason ? { reason: why.reason } : {}) }, cause: t.cause });
      refresh(launcher()?.deps, t.cause);
      return `cancelled #${id} for ${t.project}: ${todoLabel(t)}`;
    },

    retry(id, actor) {
      const t = ledger.todoById(id);
      if (!t) return `No todo #${id}.`;
      if (t.status !== "running" && privatePlanHold(ledger, t)) {
        return `#${id}'s private plan still needs approval. Review its card or cancel the todo and start a fresh review.`;
      }
      const hold = nativeHold(t.folder);
      if (hold) return hold;
      if (t.status === "running") {
        // Held in an API wait (a usage limit or an error backoff, ADR-0060): end the wait now. The brief is
        // re-sent once into the same still-open run, exactly as the timer would — never a second run.
        const held = t.orderId ? q.apiWaits?.held(t.orderId) : undefined;
        if (held && q.apiWaits!.wake(t.orderId!, "retry")) {
          ledger.recordEvent("todo_retried", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id, from: "held", kind: held.kind }, cause: t.cause });
          refresh(launcher()?.deps, t.cause);
          return `▶ #${id} resumed now for ${t.project}: its ${held.kind === "rate_limit" ? "limit wait" : "API retry wait"} is over and the brief went back into the same session — ${todoLabel(t)}`;
        }
        return `#${id} is running and working (not held in a limit wait) — nothing to retry; it reports when it ends.`;
      }
      if (t.status === "queued") {
        // A queued todo that has not started waits for something. Retry asks again now, instead of at the
        // next heartbeat; the checks stay the same, so a dirty tree still refuses it (fail closed).
        const last = readTodoWait(ledger, id);
        ledger.recordEvent("todo_retried", { folder: t.folder, data: { project: t.project, id, from: "queued" }, cause: t.cause });
        // An explicit retry allows one more worker-transition handoff after repeated failures (dispatch.ts handoffFailureBlock).
        try { ledger.recordContextEvent(t.folder, "handoff-failed-reset", 0, now(), {}); } catch {}
        void this.pump();
        return `↻ #${id} re-check started for ${t.project}: it starts now if nothing blocks it. ${last ? `Last check: ${last.text}` : "No wait was recorded for it."} Run \`todo list\` for the result.`;
      }
      if (t.status !== "failed" && t.status !== "retry") return `#${id} is ${t.status} — only a failed, waiting-retry, limit-held or queued todo can be retried.`;
      const conflict = t.status === "failed" && t.failure === SESSION_CONFLICT_FAILURE;
      const stopped = t.failure === STOPPED_BY_OPERATOR;
      if (stopped && actor.by === "company") {
        const at = operatorStopOf(t)?.at ?? t.endedAt ?? 0;
        if (actor.operatorMessageAt === undefined || actor.operatorMessageAt <= at) {
          return `#${id} was stopped by the operator — do not retry or dispatch it again unless the operator asks in a new message.`;
        }
      }
      ledger.transaction(() => {
        if (conflict && ledger.todoPaused(t.folder)?.reason === writerConflictPause(id)) {
          ledger.setTodoPaused(t.folder, null);
        }
        if (t.status === "failed") {
          clearHelperProgress(ledger, id);
          // Ordinary retries join the end; ownership recovery reuses the exact failed item at head.
          ledger.updateTodo(id, { status: "queued", attempts: 0, retryAt: null, ...(conflict || stopped ? { failure: null } : {}) });
          // A later run under the same order id must not inherit the old stop (recovery reads this).
          if (stopped) ledger.recordEvent("todo_retried", { folder: t.folder, orderId: t.orderId, data: { project: t.project, id, from: "stopped" }, cause: t.cause });
          ledger.moveTodo(id, conflict ? 1 : Number.MAX_SAFE_INTEGER);
        } else {
          ledger.updateTodo(id, { status: "queued", retryAt: null });
          ledger.moveTodo(id, 1);
        }
        // A second already-running contender may also have failed before the first hold landed.
        // Retrying one must not release a different unresolved ownership conflict.
        const remaining = failedConflictTodo(t.folder);
        if (conflict && remaining !== undefined && !ledger.todoPaused(t.folder)) {
          ledger.setTodoPaused(t.folder, writerConflictPause(remaining), now());
        }
      });
      timing(id, "queued");
      ledger.recordEvent("todo_retried", { folder: t.folder, data: { project: t.project, id, from: t.status }, cause: t.cause });
      refresh(launcher()?.deps, t.cause);
      const position = describePosition(t); // before the pump: it may start the todo at once
      void this.pump();
      return `↻ #${id} re-queued for ${t.project} at position ${position}${t.status === "retry" ? " (now, not after its backoff)" : ""}: ${todoLabel(t)}`;
    },

    up(id) {
      const t = ledger.todoById(id);
      if (!t || t.status !== "queued") return t ? `#${id} is ${t.status}, not queued.` : `No todo #${id}.`;
      if (t.lane === "side") return `side #${id} has no queue position — it starts as soon as a side slot is free.`;
      return this.move(id, Math.max(1, describePosition(t) - 1));
    },

    move(id, position) {
      const t = ledger.todoById(id);
      if (!t || t.status !== "queued") return t ? `#${id} is ${t.status}, not queued.` : `No todo #${id}.`;
      if (t.lane === "side") return `side #${id} has no queue position — it starts as soon as a side slot is free.`;
      ledger.moveTodo(id, position);
      return `#${id} is now position ${describePosition(t)} for ${t.project}.`;
    },

    pause(project) {
      const folder = findFolder(project);
      if (!folder) return `No project named "${project}".`;
      const hold = nativeHold(folder);
      if (hold) return hold;
      ledger.setTodoPaused(folder, MANUAL_PAUSE_REASON, now());
      timePausedWork(folder, true);
      return `⏸ ${basename(folder)}: queue paused — queued todos wait, your own new orders resume it. Resume with /todo resume ${basename(folder)}.`;
    },

    resume(project) {
      const folder = findFolder(project);
      if (!folder) return `No project named "${project}".`;
      const hold = nativeHold(folder);
      if (hold) return hold;
      const r = liftPause(folder);
      if (!r.lifted) return conflictPauseText(project, r.conflict);
      ledger.recordEvent("todo_queue_resumed", { folder, data: { project: basename(folder), by: "command" } });
      void this.pump();
      const n = queued(folder).length;
      return `▶ ${basename(folder)}: queue resumed${n ? ` — ${n} queued, the next starts when the project is free` : " (nothing queued)"}.`;
    },

    setLauncher(fn) {
      launcherFn = fn;
    },
    setCustomerLauncher(fn, opts) {
      // `ifUnset`: a frontend that has no launcher of its own yet (the web console on an engine without Telegram)
      // never replaces the one another frontend set.
      if (opts?.ifUnset && customerLauncherSet) return;
      customerLauncherSet = true;
      customerLauncherFn = fn;
    },
    launcher,
    async _launchForTest(id, l) {
      const t = ledger.todoById(id);
      if (t) await launch(t, l, true);
    },
    _pendingParents: () => parents.size,
  };
  return api;
}

/** The change-set runner's queue (W6 T17, ADR-0103): `TodoQueue.submit` with the dispatch deps and the operator chat the runner
 *  does not have. `launch` is read at each call (the daemon's operator launcher). A leg is operator work, so the chat is never the
 *  customer chat; the todo carries `changesetLegId`, and the runner reads the open todo back from the ledger. */
export function createLegQueue(queue: Pick<TodoQueue, "submit" | "retry" | "cancel">, launch: () => { deps: DispatchDeps; replyChat: number }): LegQueue {
  return {
    submit: (p) => {
      const l = launch();
      if (l.replyChat === CUSTOMER_CHAT) return Promise.resolve("A change-set leg is operator work: nothing was queued.");
      return queue.submit(
        {
          project: p.project, brief: p.brief, workClass: p.workClass, ...(p.cause ? { cause: p.cause } : {}), engineSize: p.engineSize,
          workKind: p.workKind, acceptance: p.acceptance, changesetLegId: p.changesetLegId,
        },
        l.deps,
        l.replyChat,
      );
    },
    retry: (id) => queue.retry(id, { by: "operator" }),
    cancel: (id) => queue.cancel(id, { by: "changeset" }),
  };
}
