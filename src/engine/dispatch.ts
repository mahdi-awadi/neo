import { currentClaudeAuth } from "./claude-auth";
import { taskContinuity } from "./dispatch-continuity";
import { portfolioGuardSizes } from "./delivery-profile";
import { storedPortfolioAssignment } from "./workspace-portfolio";
import { unaskedOperatorQuestion, unaskedQuestionBrief } from "./unasked-question";
import type { PreparedMainWorkspace } from './main-workspace';
import type { BoundWorkspaceAttempt, TodoAttempt, FinalizationResult } from './main-workspace-types';
import type { MainWorkspaceRuntimeDeps, MainWorkspaceWatchContext, makeMainWorkspaceRuntime } from './main-workspace-runtime';
import { transitionWaitText } from "./todo-wait";
import { parseDiff } from './diff-lint';
import { assertMainWorkspaceLaunch } from './main-workspace-profile';
import { makeWarmWorkspaceHandoff } from './main-workspace-handoff';
import type { ExistingWorkspaceHandler } from './main-workspace-tools';
import type { WorkspaceVerificationRef } from './workspace-verification';
// The `dispatch` tool — given ONLY to the default project ("the company"). It lets the
// chief-of-staff open one of the operator's projects and run a self-contained brief in it, as a
// tracked, governed Neo sub-project (registry → dashboard, escalations → operator, metered),
// then returns that project's result for the company to summarise. The company writes the brief
// (a tailored prompt), so the sub-project gets a clear order, not the operator's raw message.
import { effectiveWorkerProvider } from "./worker-network";
import type { BriefsCfg, SubagentsCfg } from "./efficiency-cfg";
import { BRIEFS_DEFAULTS } from "./efficiency-cfg";
import type { ContextCfg } from "./efficiency-cfg";
import { compacted, compactFacts, gcAllowed, preCompact, type ArchiveCtx, type ArchiveDeps } from "./transcript-archive";
import { standingRulesBlock, type RuleOpts } from "./standing-rules";
import { forcesEnforce, kindRefusal, kindRunDeps, offeredKinds, BEYOND_CODE_GUIDE, type KindsCfg } from "./work-kinds";
import { ORDER_VERDICTS, isBeyondCodeKind, verdictLine, type OrderVerdict, type RequiredKind, type RunEnd, type TodoVerdictEnd, type WorkKind, type Claim, type Verification } from "./verdict";
import { profileFor } from "./operator-profile";
import { assembleBrief, legSection, recoverySection, sizedBrief, verbatimSection, verificationSection, type BriefParts } from "./brief-sections";
import { changesetTools, type ChangesetToolDeps } from "./changeset-tool";
import { handoffRel } from "./handoff";
import { DEFAULT_CHANGESETS_CFG } from "./changeset-cfg";
import type { ProjectGraph } from "./project-graph";
import { anchoredVerdict } from "./history/firewall";
import { createVerifyFinish, type VerifyFinish } from "./verify-finish";
import { HELPER_SPAWN_TOOL_NAMES } from "./fork-call";
import { HELPER_STOP, helperWatch } from "./helper-progress";
import { markApprovedEffect } from "./todo-recovery";
import { acceptanceFor, projectVerifyCfg, testerFor, DEFAULT_VERBATIM_ORDER_CFG, DEFAULT_VERIFY_CFG, type NoProgressCfg, type VerbatimOrderCfg, type VerifyCfg, type VerifyMode } from "./verify-cfg";
import { lintLine } from "./diff-lint";
import { ACCEPTANCE_GUIDE, codeEdited, governorAllows, mergeProposal, parseAcceptance, type AcceptanceItem } from "./acceptance";
import { ACCEPTANCE_ARGS, ACCEPTANCE_DESCRIPTION, ACCEPTANCE_TOOL, acceptanceReply } from "./acceptance-tool";
import { REPORT_ARGS, REPORT_DESCRIPTION, REPORT_TOOL, normalizeClaim, reportReply } from "./report-tool";
import { WORK_KIND_GUIDE, requiredEvidence } from "./verify-profile";
import type { HubVerifyInput, VerifyHub } from "./verify-hub";
import type { Frozen } from "./verify-policy";
import { registerCodexMcpTools } from "./codex-mcp-bridge";
import { isCodexWriterConflict, SESSION_CONFLICT_FAILURE } from "./codex-session-conflict";
import { controlByProject, DEFAULT_TOOL_CONTROL_CFG, type ToolControlCfg } from "./tool-control";
import { CODEX_LANE_GUIDE, DEFAULT_LANES_CFG, LANE_GUIDE, CHIEF_LANE_KINDS, laneArgError, lanePreamble, type LaneKind, type LanesCfg, type SessionLane } from "./lanes";
import { CUSTOMER_ENV, DEFAULT_CUSTOMER_SESSIONS_CFG, NO_DISPATCHER, customerPreamble, customerHostFacts, customerSandbox, placeCustomerBrief, type CustomerSessionsCfg } from "./customer-session";
import { createLaneWorktree, createPrWorktree, endLaneWorktree, endReplayWorktree, laneGitWritePaths, runGitWritePaths, type LaneWorktree, type LaneWorktreeEnd } from "./lane-worktree";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildEvidence } from "./evidence-report";
import type { ResultEvidenceCfg } from "./proof-cfg";
import { createGitRead, git, hasCommit, headOf, isAncestor } from "./git-read";
import { recordFinishedOrder, recordStartedOrder } from "./run-heads";
import { createRunCommitsRecorder, ownCommits, runCommitsEnv } from "./run-commits";
import { CAUSE_ARGS, CAUSE_DESCRIPTION, CAUSE_TOOL, causeReply, fsCauseCheck, normalizeCause } from "./cause-tool";
import { deployTools, type DeployToolDeps } from "./deploy-tools";
import {
  TELEMETRY_COUNT_ARGS, TELEMETRY_COUNT_DESCRIPTION, TELEMETRY_COUNT_TOOL, TELEMETRY_LOGS_ARGS, TELEMETRY_LOGS_DESCRIPTION, TELEMETRY_LOGS_TOOL,
  TELEMETRY_TRACE_ARGS, TELEMETRY_TRACE_DESCRIPTION, TELEMETRY_TRACE_TOOL, createTelemetrySession, type TelemetryAdapter,
} from "./telemetry";
import type { ObservabilityCfg } from "./diagnose-cfg";
import { WHAT_CHANGED_ARGS, WHAT_CHANGED_DEPENDENCIES_ARG, WHAT_CHANGED_DESCRIPTION, WHAT_CHANGED_TOOL, renderWhatChanged, whatChanged } from "./what-changed";
import type { WhatChangedCfg } from "./diagnose-cfg";
import type { CauseGateCtx, CauseRow } from "./cause";
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z, type ZodRawShape } from "zod";
import type { FollowUpTiming, Order, Provider, SessionInfo } from "../types";
import { raise } from "./attention";
import type { NeoConfig, WorkerPathName, WorkerProfile, WorkerShellCfg } from "../config";
import type { Priority } from "./priority";
import { connectionStatusTool } from "./connection-tool";
import { askOperatorTool } from "./ask-operator-tool";
import { checkDecision, decisionBody, DECISION_LIMITS, MAX_OPTIONS, type StructuredAsk, type DecisionInput } from "./structured-question";
import { PAGE_MAX, type Cause, type Ledger, type MessageKind, type NewCause } from "./ledger";
import type { Trace } from "./trace";
import { trackApprovals, type Registry } from "./registry";
import { budgetHoldMessage, heldByReserve, holdMessage, DEFAULT_WORK_CLASS, type Meter, type WorkClass } from "./budget";
import { measureContext } from "./context-meter";
import type { SpendBook } from "./spend-book";
import type { SpendLabels } from "./spend-sink";
import type { UsageMeter } from "./usage";
import { noteProjectStart, type TrustStore } from "./trust";
import { engineTimeouts, stopHookTimeoutS } from "./limits";
import { assertSdkStartAllowed, runOrder, SdkStartRefusal, startOrder, type RunDeps, type RunResult, type RunTokens } from "./session-runner";
import { soloEnabled, SoloHold } from "./solo-worker";
import { createHash } from "node:crypto";
import {
  gitState,
  dispatchResultText,
  formatStopPoint,
  lastCommitIn,
  liveCompanyLink,
  soloDeliveryHold,
  flushDispatcherInbox,
  progressDigest,
  recordDispatchEnd,
  digestFingerprint,
  isBoundedWait,
  createSpinWatch,
  createCheckFailureWatch,
  noProgressNote,
  type NoProgressHit,
  DISPATCH_SPIN_DIGESTS_DEFAULT,
  TOOL_LOOP_LIMIT_DEFAULT,
  TOOL_LOOP_EXEMPT_DEFAULT,
  type DispatcherLink,
  type StopPoint,
  trailerFinishLine,
} from "./dispatch-report";
import { frontendBackend, teamLeadPreamble } from "./agent-teams";
import { DESKS_DIR, resolveProject } from "./project-folder";
import {
  decideContext,
  checkpointSteer,
  decideWorkerTransition, workerSelection, sessionWorkerSelection, legacyAwareWorkerSelection,
  sessionContext,
  contextWindows,
  recordSessionWindow,
  recordWorkerLaunch,
  runHandoff,
  completeHandoff,
  effectiveCacheTtlMs,
  CACHE_OBS_WINDOW,
  windowTokensFor,
  awaitHandoff,
  handoffInFlight,
  trackHandoff,
  handoffHoldMs,
  handoffFailureBlock,
  engineWrittenHandoff, recoverExpiredSession,
  handoffPreamble,
  handoffDeferred,
  continuationBrief,
  describeContextReset,
  noteStamp,
  nextAfterHandoff,
  WIP_NOTE_LINE,
  type ContextPolicyCfg,
  type HandoffNext,
} from "./context-policy";
import { faults } from "./fault";
import { todoTitle } from "./todo-title";
import { createCheckpointWatch, steerAllows, createResumeProbe, type ResumeProbe } from "./context-checkpoint";
import { APPROVAL_WAIT, clearDecisionBlock, describeSession, planApprovalBlock, sessionEvidence, sessionsReport, stateOf } from "./session-status";
import { knownProjects, projectDeps, projectSummaries, summaryLine } from "./project-view";
import { canDelegatePortfolio, PORTFOLIO_ROADMAP_PREFIX } from "./workspace-portfolio";
import { portfolioFacts } from "./workspace-portfolio-view";
import { DEFAULT_LIVENESS_THRESHOLDS, type LivenessThresholds } from "./liveness";
import type { CodebaseMemoryIndexer, IndexResult } from "./codebase-memory";
import { codexCodebaseMemory } from "./codex-codebase-memory";
import type { TodoQueue } from "./todo-queue";
import { pinnedModel, profileDeps, searcherOn } from "./worker-profile";
import { DEFAULT_INSTRUCTION_FILES_CFG, instructionGuardFor, type InstructionFilesCfg } from "./instruction-files";
import { runningCallAlive, realProcFs, type ProcFs } from "./proc-tree";
export { runningCallAlive } from "./proc-tree";
import { DRAIN_WINDOW_MS_DEFAULT } from "./reload";
import { patientApproval, noteDenyCorrection } from "./escalation";
import type { CorrectionsCfg } from "./learn-cfg";
import { DEFAULT_GOVERNOR_CFG } from "./governor";
import { canResumeWith } from "./sdk-choice";
import { createPlanWatch } from "./plan-watch";
import { commitFinishLine, createCommitFinish, readRunBaseline, readRunBaselineAsync, realCommitFinishGit, type BaselineRead, type CommitFinishCfg, type RunBaseline } from "./commit-finish";
import { applyPlanAction, exactPlanHash, reviewHash, offerPlanFile, onRunEndPlans, reconcilePlanExecutions, changedPlanFiles, headSha, planDepsFrom, planState, DEFAULT_PLANS_CFG, type PlanDeps, type PlanRun, type PlansCfg, type PostPlan, type EditPlanCard } from "./plans";
import { supportsRunConfigField } from "./model-resolver";
import { formatToolsReply, type Catalogue } from "./tools-catalogue";
import type { TaskHistory } from "./history/index";
import { HISTORY_SEARCH_DESCRIPTION, historyRefusedInCustomerSession, historySearchTool, REMEMBER_DESCRIPTION, rememberTool, TOOL_LIMIT_MAX, type RememberCaller } from "./history/tool-text";
import { QUERY_KINDS, RUN_COMMITS_DEFAULTS, TRAILERS_DEFAULTS, type HistoryCfg } from "./history/defaults";
import { checkTrailers, trailerFinishBrief, trailerModeFor, trailerSetFor, trailersSection, type TrailerMode } from "./trailers";
import { repliedContextBrief } from "./reply-routing";
import { parseEngineMarker } from "./engine-decisions";
import { answerable, textAnswerRefusal } from "./decision-settle";
import { NOTES_TOOL_DESCRIPTION, runNoteAction, type ConsultRunner, type NoteToolArgs, type NoteToolSender, type ProjectNotes } from "./project-notes";
import { diagnosisPrompt } from "./consult";
import { firstErrorLine, failureSignature, realVerifyGit } from "./verify";
import {
  apiFailureNotice,
  apiHoldMessage,
  resolveApiRetryDelayMs,
  apiRetryFollowUp,
  apiRetryNotice,
  shouldRetryApi,
  API_RETRY_DELAYS_MS,
  type ApiCooldown,
} from "./api-retry";
import { heldLine, type ApiWaits, type WaitEndReason } from "./api-wait";
import { CONTEXT_PACK_LINE, writeContextPack } from "./context-pack";
import type { HistoryQuery } from "./history/search";
import { advisorLine, asksLongContext, LEADS_DEFAULTS, longCheckpointCfg, plannerRiskAtLaunch, type LeadsCfg } from "./leads-cfg";
import { DEFAULT_SIZES_CFG, ORDER_SIZES, PLAN_WAITS_TEXT, SIZE_GUIDE, operatorUpLine, parseSizeOverride, resolveSize, sizeReason, sizeTag, type OrderSize, type SizesCfg, type SizeUp } from "./order-size";
import { createSizeGuard, type SizeEnd, type SizeGuard } from "./size-guard";
import { SUB_CHAT, CUSTOMER_CHAT, SIDE_CHAT, REPLAY_CHAT } from "./chats";
import { plainRunError, STOPPED_BY_OPERATOR, stopLine as operatorStopLine, strongerStop, type RunStop } from "./run-stop";
import { ANSWER_TOOL, ANSWER_DESCRIPTION, answerTarget, createAnswerPins, type AnswersCfg } from "./answer-pins";
import { autonomousSandbox, autonomousSandboxRefusal, inAutonomousScope, type SandboxCfg } from "./autonomous-sandbox";

/** Real backoff wait (tests inject opts.sleep instead). */
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** ADR-0060: the most a woken limit hold waits, so several held runs do not all re-send at once. */
export const API_LIMIT_WAKE_JITTER_MS_DEFAULT = 30_000;

/** The reserved chat ids live in the leaf module `chats.ts` (ADR-0067), re-exported here for the callers
 *  that already import them from dispatch. */
export { SUB_CHAT, CUSTOMER_CHAT, SIDE_CHAT };

/** `DESKS_DIR` and `resolveProject` live in the leaf module `project-folder.ts` (WCCA W2 T25: the `cause` tool
 *  needs them without importing this file), re-exported here for the callers that already import them from dispatch. */
export { DESKS_DIR, resolveProject };

/** Extra facts about one outbound line, for the trace (ADR-0015). Frontends ignore it. */
export interface ReplyMeta {
  /** What the line is. Absent → derived from the priority (progress by default). */
  kind?: MessageKind;
  /** The registry id of the session the line belongs to: its cause files the line. */
  session?: string;
  /** File the line under this cause (the run's final line, once the session may be gone). The
   *  recording wrapper sets it to the cause it filed the line under. */
  cause?: Cause;
  /** The recorded row of this line, set by the recording wrapper: the channel binds its own id to it. */
  msgId?: number;
  /** The project folder the line worked in (default: the named project's live session's folder). */
  folder?: string;
  /** An `answer` line: the operator message it answers (ADR-0127). The recorder files it, Telegram pins it. */
  answerTo?: number;
}

/** Everything dispatch needs — a structural subset of the pipeline's deps. */
type MainWorkspaceRuntime = Awaited<ReturnType<typeof makeMainWorkspaceRuntime>>;
/** Engine-only producer. Construction must seal the complete production composition. */
export interface DispatchMainWorkspaceRuntimeProducer {
  create(input: { prepared: PreparedMainWorkspace; order: Order; canonicalFolder: string; workClass: WorkClass;
    cause?: Cause; parentOrderId?: string; makeWatches: MainWorkspaceRuntimeDeps['makeWatches'] }): Promise<MainWorkspaceRuntime>;
  /** Proves the hub has the complete confined source resolver before accepting private work. */
  assertVerificationSource(input: { runtime: MainWorkspaceRuntime; ref: WorkspaceVerificationRef; order: Order; canonicalFolder: string; project: string; mode: 'observe' | 'enforce' }): Promise<void>;
}
export interface DispatchDeps {
  /** Pinned answers (ADR-0127): absent or `pin: false` = no `answer` tool. */
  answers?: AnswersCfg;
  mainWorkspaceRuntime?: DispatchMainWorkspaceRuntimeProducer;
  ledger: Ledger;
  registry: Registry;
  meter: Meter;
  /** The spend journal (W4, ADR-0090): the context gate reads a session's facts from it before the transcript. */
  spendBook?: Pick<SpendBook, "sessionFacts">;
  /** The transcript archive (W4, spec §6.4): with `transcripts.archive.enabled`, a dispatch run (and a replay run)
   *  gets the PreCompact hook that copies the transcript before the CLI compacts it, and the trim env follows `gcAllowed`. */
  archive?: ArchiveDeps;
  /** The live `context` config (spec §6.5): `compactFacts` makes the SessionStart hook state where the task stands. */
  contextCfg?: () => ContextCfg;
  usage?: UsageMeter;
  trust: TrustStore;
  /** `meta` files the line in the trace (the pipeline's recording reply reads it; frontends ignore it). */
  reply: (chatId: number, text: string, project?: string, priority?: Priority, meta?: ReplyMeta) => void | Promise<void>;
  /** `signal` aborts when the engine gives up waiting (approval timeout): drop the prompt. `cause`
   *  files the prompt and the verdict in the thread of the run that asked. */
  askApproval: (chatId: number, reason: string, signal?: AbortSignal, cause?: Cause, ctx?: { project?: string; folder?: string; sessionId?: string }) => Promise<"allow" | "deny">;
  /** Deliver a worker-produced file back to the operator's channel (Telegram/web). */
  sendFile?: (chatId: number, path: string, caption?: string) => void | Promise<void>;
  /** Post a plan card (ADR-0019; frontend-supplied, operator surfaces only). Absent → no plan
   *  detection at all (nothing is registered), and `send_file` of a plan is a plain file. */
  postPlan?: PostPlan;
  /** Redraw a posted plan card when its plan changes state (ADR-0036). */
  editPlan?: EditPlanCard;
  /** Config `plans` (paths, send, size cap, Execute brief). Absent → the shipped defaults. */
  plans?: PlansCfg;
  /** Config `commitFinish` (ADR-0037): a run that settles with its own changes uncommitted is asked
   *  once, in the same session, to commit them. Absent → off. */
  commitFinish?: CommitFinishCfg;
  /** Post a raised decision to the operator's high-priority Decisions channel and return the sent
   *  message id (so a reply/edit can find it). The frontend supplies this — it builds the inline
   *  keyboard from `options` (tappable answers) + an "other / type an answer" affordance. Its
   *  PRESENCE gates the `ask_operator` tool: only operator surfaces (Telegram/web) wire it, so the
   *  customer/ingress path never gets ask_operator — the firewall, by construction. */
  /** Project notes (ADR-0043). Its PRESENCE gates the `project_notes` tool: the daemon wires it on the
   *  operator surfaces only, and the ingress path strips it explicitly (it spreads these deps). */
  notes?: ProjectNotes;
  /** The tools catalogue (ADR-0044). Its PRESENCE gates the `tool_api` relay tool: operator surfaces wire
   *  it, the ingress path strips it, like `notes`. */
  tools?: Catalogue;
  /** The task history (ADR-0067). Its PRESENCE gates the `history_search` and `remember` tools: the daemon
   *  wires it on the operator surfaces only (absent while history is off), and the ingress path strips it. */
  history?: TaskHistory;
  /** The verification hub (WCCA W1, ADR-0085). Its PRESENCE gates the `report` tool, `workKind` and `acceptance`
   *  on the company tools and every verification step: the daemon wires it on operator surfaces only, and the
   *  ingress path strips it (customer firewall, spec §9.1). */
  verify?: VerifyHub;
  /** Plan v2 Q.1, read live: a code order's result links one engine-written evidence file. Absent = off. */
  resultEvidence?: () => ResultEvidenceCfg;
  /** The `history` config section (W7): run commits read `runCommits` and `trailers` from it. Absent → the defaults. */
  historyCfg?: HistoryCfg;
  /** Config `subagents` (W4 §7): the team agents' caps. Absent → no caps (today's behaviour). */
  subagents?: SubagentsCfg;
  /** Config `leads` (plan P2 2.2, 2.5, 2.9, 2.13, v2 M.1; ADR-0122). Absent → the defaults, all off. */
  leads?: LeadsCfg;
  /** Config `planner` and `implementer` (ADR-0063, ADR-0083): the helper agents' model and effort a dispatched worker gets.
   *  Absent → the shipped defaults. */
  planner?: NeoConfig["planner"];
  implementer?: NeoConfig["implementer"];
  /** Config `handoffNotesDir`: the one engine folder under the work root every worker may write (the project fence's allow list). */
  handoffNotesDir?: string;
  /** Set only by a replay (W4, spec §10.2). `ask`: the answer to an `ask_operator` call, counted as an intervention (a replay
   *  wires no `postDecision`, so a question writes no decision, thread or blocked mark). `plans`: the number of plan files the
   *  run wrote, each one an intervention (the recorded run's approval). Absent = the real tools and no count. */
  replayHooks?: { ask: () => string; plans: (count: number) => void };
  /** Config `briefs` (W4 §5, ADR-0091): where the shared rules ride. Read once at dispatch start. Absent → the brief carries them (today). */
  briefs?: BriefsCfg;
  /** Config `corrections` (W7 T30): `record` and `followUpWindowMs`. Absent → the defaults (recording on). */
  corrections?: CorrectionsCfg;
  /** Set when `askApproval` is not an operator surface (a replay run auto-denies). Such a Deny is no operator's
   *  verdict, so it records no correction (review #8, spec `onVerdict(v, by)`). Absent = an operator answers. */
  autoVerdicts?: true;
  /** Config `whatChanged` (WCCA W2, spec §6.1): with `enabled`, the `what_changed` tool on operator paths. Absent or off →
   *  no tool. The ingress path strips it (customer firewall). */
  whatChanged?: WhatChangedCfg;
  /** The telemetry tools (WCCA W2 T31, ADR-0087): config `observability` and the backend adapter. Its PRESENCE and `cfg().enabled`
   *  gate `telemetry_count`, `telemetry_logs` and `telemetry_trace`, and only for a project with a profile. The daemon wires it on
   *  operator surfaces; ingress and a replay strip it; never on a consult, a customer chat or a tainted run. */
  telemetry?: { cfg: () => ObservabilityCfg; adapter: () => TelemetryAdapter | undefined };
  /** The worker deploy tools (W5 T25, ADR-0095). Its PRESENCE (and `cfg().enabled`) gates `deploy_status`, `deploy_health`,
   *  `deploy_logs` and `deploy_propose`: the daemon wires it on operator surfaces only, and ingress and a replay strip it. */
  deploy?: DeployToolDeps;
  /** The company's `change_set` tool (W6 T17, ADR-0103). Its PRESENCE (and `cfg().enabled`) gates the tool: the daemon wires it on
   *  operator surfaces only, and ingress and a replay strip it. Leg orders read the ledger, not this field. */
  changesets?: ChangesetToolDeps;
  /** The project graph and `catalog.whatChangedDepth` for the `dependencies` section of `what_changed` (W6 T16). Absent → no
   *  dependencies section and no `dependencies` argument. Ingress strips it. */
  whatChangedGraph?: { graph: () => ProjectGraph; depth: () => number };
  /** Config `verbatimOrder` (WCCA W1, spec §6.8): the operator's own words ride along in the brief. Absent → off. */
  verbatimOrder?: VerbatimOrderCfg;
  /** Config `noProgress` (WCCA W1, spec §6.7): a failure repeated `repeat` times gets a fresh read-only diagnosis and a note.
   *  Absent or `enabled: false` → no change. */
  noProgress?: NoProgressCfg;
  /** The read-only consult runner (ADR-0050) the no-progress diagnosis uses. Operator surfaces wire it, ingress strips it
   *  (and dispatch never uses it on a customer chat); absent → the note goes without a diagnosis. */
  consult?: ConsultRunner;
  postDecision?: (
    /** `ref`: the ref of the decision's thread (trace only) — the card ends with it (spec §4.3). */
    rec: { id: string; project?: string; folder?: string; ref?: string },
    question: string,
    options?: string[],
    /** A structured multi-question / multi-select ask (Feature 1). When set, the frontend renders the
     *  richer tappable keyboard from it instead of the flat `options`. */
    spec?: StructuredAsk,
  ) => Promise<{ chatId: number; messageId: number } | undefined>;
  /** Abort a sub-run with NO activity for this long (ms) — the only automatic abort: a dispatch has
   *  no wall-clock limit, so a busy worker runs until it finishes (ADR-0007). Default
   *  DISPATCH_STALL_MS_DEFAULT (0 = off: no stall abort). Never aborts a run with a live command process. */
  dispatchStallMs?: number;
  /** Worker shell timeouts (Claude Code BASH_*_TIMEOUT_MS). Absent = no limit. Reaches every worker via profileDeps. */
  workerShell?: WorkerShellCfg;
  /** The /proc reader the stall check uses to see a live command process. Tests inject a fake. */
  procFs?: ProcFs;
  /** Progress-digest interval (ms) for a running dispatch, to the operator and the live dispatcher;
   *  sent only when there was activity since the last one. 0 turns digests off. Default
   *  DISPATCH_PROGRESS_MS_DEFAULT (10m). */
  dispatchProgressMs?: number;
  /** Spinning dispatch (spec §8.1): this many digests in a row with the same fingerprint (label,
   *  note, HEAD) alert the operator and the dispatcher once. Default DISPATCH_SPIN_DIGESTS_DEFAULT. */
  dispatchSpinDigests?: number;
  /** On a spin: "alert" only, or "wrapup" — also send the stall limit's wrap-up follow-up. */
  dispatchSpinPolicy?: "alert" | "wrapup";
  /** The same (tool, input) this many times in a row inside one turn → the same alert. Default
   *  TOOL_LOOP_LIMIT_DEFAULT. */
  toolLoopLimit?: number;
  /** Tools whose repeats are waiting, not looping (polling a background job). Default
   *  TOOL_LOOP_EXEMPT_DEFAULT. */
  toolLoopExempt?: string[];
  /** How a dispatch reaches its dispatcher (the company). The pipeline wires one that can also wake
   *  an idle company; absent → `liveCompanyLink` (follow-up into a live company only). */
  dispatcher?: DispatcherLink;
  /** Thresholds behind the derived session state reported to the operator (wedged/quiet).
   *  Absent → DEFAULT_LIVENESS_THRESHOLDS. */
  liveness?: LivenessThresholds;
  /** Grace window (ms): on a limit, tell the worker to commit green work + write a WIP note,
   *  then hard-abort. Default DISPATCH_GRACE_MS_DEFAULT (75s). */
  dispatchGraceMs?: number;
  /** API-throttle backoff ladder (ms/attempt) for a rate-limited sub-run — retry COUNT derives
   *  from its length. Absent → the built-in default (config `apiRetryLadderMs`). */
  apiRetryLadderMs?: number[];
  /** Jitter magnitude (0-1) for retry waits. Absent → the built-in default (config
   *  `apiRetryJitterFrac`). */
  apiRetryJitterFrac?: number;
  /** When set, gate dispatch's session reuse through the same context policy the interactive
   *  pipeline uses — a resumed sub-project session must not grow unbounded (see
   *  docs/superpowers/specs/2026-07-08-context-policy-design.md, Boundaries #3). */
  contextPolicy?: ContextPolicyCfg;
  /** Per-launch-path worker profiles (model/effort/skills/maxTurns) — routes the dispatched
   *  sub-run and its handoff turn through config.json's `workers.dispatch` / `workers.handoff`.
   *  Absent → every path inherits today's behavior (see worker-profile.ts). */
  workers?: Record<WorkerPathName, WorkerProfile>;
  /** The pinned worker model (config `models`) — routes the dispatched sub-run and its handoff turn
   *  through `models.default` / `models.aliases`. MUST be threaded: without it a dispatched worker
   *  silently inherits the SDK's own default, which is the whole defect ADR-0005 fixes, and dispatch
   *  is the path nearly all project work takes. */
  models?: NeoConfig["models"];
  /** Own-work provider choice, threaded into dispatched worker launches when present. */
  providers?: NeoConfig["providers"];
  /** Governor knobs (ADR-0012): the out-of-folder write answer for the dispatched worker and the
   *  approval reminder/timeout. Absent ⇒ writes "ask" (so the customer ingress path, which does not
   *  thread it, keeps the fence) and the default approval patience. */
  governor?: NeoConfig["governor"];
  /** Side lanes (ADR-0057): where a `code` lane's worktree goes. Absent = DEFAULT_LANES_CFG. */
  lanes?: LanesCfg;
  /** Customer sessions (ADR-0093): where a customer brief runs. Absent = DEFAULT_CUSTOMER_SESSIONS_CFG. */
  customerSessions?: CustomerSessionsCfg;
  /** Why the OS sandbox cannot run on this host (undefined = it can). Absent = the real check (bubblewrap + socat).
   *  A customer session never starts without it (ADR-0093). */
  customerSandboxCheck?: () => string | undefined;
  /** Autonomous runs in the OS sandbox (ADR-0117): a background dispatch gets it when `autonomous` is "on". The host
   *  check is `customerSandboxCheck` (the same OS sandbox). Absent = off. */
  sandbox?: SandboxCfg;
  /** Folders a customer brief may never target: Neo's repo, the company folder (ADR-0093). The customer deps set it. */
  protectedFolders?: string[];
  /** Stop/background one running tool call (ADR-0058). Absent = DEFAULT_TOOL_CONTROL_CFG. */
  toolControl?: ToolControlCfg;
  /** Order sizes (ADR-0072): the preambles, the upgrade guard's rules and limits, the quick result's
   *  clamp. Absent = DEFAULT_SIZES_CFG. */
  sizes?: SizesCfg;
  /** Kinds of work beyond code (ADR-0121). Absent or `enabled: false` = the code kinds only, as before. */
  kinds?: KindsCfg;
  /** Extra env vars merged into every spawned worker (see NeoConfig.workerEnv). */
  workerContext?: NeoConfig["workerContext"];
  workerToolOutput?: NeoConfig["workerToolOutput"];
  workerEnv?: Record<string, string>;
  /** Graceful-reload gate: while draining, dispatch refuses new sub-runs (see engine/reload.ts). */
  lifecycle?: { draining(): boolean; reloadPending?(): boolean };
  /** The reload drain window (ms): with a lifecycle, the liveness tick runs at least four times within it. */
  drainWindowMs?: number;
  /** Shared API-throttle gate (engine/api-retry.ts): while a throttle is fresh, a NEW sub-run is
   *  held rather than started, so retries + the loop scheduler can't amplify the storm. */
  cooldown?: ApiCooldown;
  /** Held API waits (ADR-0060): `todo retry` ends one now, a run that goes on by itself drops its own,
   *  and a successful turn wakes the account's other limit holds. Absent → a plain timer (tests). */
  apiWaits?: ApiWaits;
  /** ADR-0060: a successful turn wakes the same provider's other limit holds early (config
   *  `apiLimitWakeEarly`, default true), each after a random wait up to `apiLimitWakeJitterMs`. */
  apiLimitWakeEarly?: boolean;
  apiLimitWakeJitterMs?: number;
  /** ADR-0061: deliver the chief of staff's message into a project's open session, like the operator's own.
   *  Its PRESENCE gates the `project_message` tool; operator-only — the ingress strips it. */
  projectMessage?: (a: { project: string; text: string; replyChat: number; cause?: Cause }) => Promise<{ ok: boolean; outcome?: string; text: string }>;
  /** Root under which the company `dispatch` tool resolves project names (config workRoot). Default "/home". */
  workRoot?: string;
  /** Config `projects` (healthUrl etc.) — the `sessions` tool's project summaries read it (P6). */
  projects?: NeoConfig["projects"];
  /** Config `github` — the summaries judge a health probe stale against its scanEveryMs (P6). */
  github?: NeoConfig["github"];
  /** Neo's own repo, for the project summaries. Absent → the daemon's working folder. */
  neoFolder?: string;
  /** Ensure the target folder is indexed in codebase-memory BEFORE the worker starts (engine side;
   *  the governor denies subagents the index tools, so the worker can't self-index). Best-effort —
   *  a failure here never blocks the dispatch. Absent → the step is skipped. */
  codebaseMemory?: CodebaseMemoryIndexer;
  /** Existing engine-configured binary, captured with the accepted worker profile (ADR-0168). */
  codebaseMemoryBin?: string;
  /** The always-on company folder (config `companyFolder`). */
  companyFolder?: string;
  /** The per-project todo queue (ADR-0008). When set, the company's `dispatch` tool hands every
   *  brief to it (a busy project queues it) and the company gets the `todo` tool. Absent → the
   *  legacy direct dispatch (tests, paths without the queue). */
  todo?: TodoQueue;
  /** The cause seam (ADR-0015): thread state refreshes, `send_file` lines, tool actions and the
   *  ref on the dispatcher's result. Absent → none of these, exactly as before. */
  trace?: Trace;
}

/** Re-derive a thread's state; best-effort (ADR-0010). */
/** The `pr_diverged` item (ADR-0097 §5.4): the local PR branch is behind or diverged from the PR head, so no round
 *  runs. Source `loop`, key `link:<id>` (one item per link), both shas in the facts. Contained. */
function raisePrDiverged(ledger: Ledger, linkId: number, error: string, shas: { local: string; remote: string }, at: number): void {
  faults.guard("dispatch.prDiverged", () => {
    const link = ledger.prLinkById(linkId);
    if (!link) return;
    raise(ledger, {
      project: link.project, folder: link.folder, source: "loop", kind: "pr_diverged", key: `link:${link.id}`, severity: "normal", url: link.url,
      title: `${link.project}#${link.number}: the local branch ${link.headBranch} differs from the PR`,
      detail: `${error}. No round runs until the branch is reconciled.`,
      facts: { pr: link.number, repo: link.repo, branch: link.headBranch, local: shas.local.slice(0, 12), remote: shas.remote.slice(0, 12) },
    }, at, { reopenOnChange: true });
  }, { linkId });
}

function refreshThread(deps: Pick<DispatchDeps, "trace">, threadId: number | undefined): void {
  if (deps.trace && threadId !== undefined) faults.guard("dispatch.refreshThread", () => deps.trace!.refreshThread(threadId), { threadId });
}

type RunFn = typeof runOrder;

/** The runs THIS module started (dispatch-owned). Only a brief delivered into one of them is
 *  covered by that run's progress digests and final report; a brief pushed into an operator-opened
 *  session is not, and the reply to the dispatcher must say so instead of promising a result. */
const dispatchRuns = new WeakMap<object, string>();

/** The instruction-file guard a brief needs, as a comparable key ("none" = the operator's own behaviour). */
const guardKey = (g: { mode: string } | null): string => g?.mode ?? "none";

/** How a dispatch run ended, as the todo queue hears it. `failure` is WHY a bad end happened, when the
 *  engine knows it as a fact (ADR-0027): `stall` (the liveness limit aborted it), `reload` (wrapped up
 *  for an engine reload), `checkpoint` (a context checkpoint could not complete), `launch` (the worker
 *  failed to start), `stopped_by_operator` (ADR-0167) or `api:<kind>` (the SDK's error kind). Absent on a
 *  bad end = the worker reported failure. */
export interface TodoEnd {
  attempt?: TodoAttempt;
  workspaceSource?: WorkspaceVerificationRef;
  workspace?: {attempt:BoundWorkspaceAttempt;headSha?:string;dirty?:string[]};
  orderId: string;
  ok: boolean;
  summary: string;
  continuation?: string;
  failure?: string;
  /** Set when the operator's requested stop ended the run (ADR-0167). */
  stopped?: RunStop;
  /** A `code` side lane's worktree end (ADR-0057): the queue merges or raises it. */
  lane?: LaneWorktreeEnd;
  /** A guarded run's end (ADR-0072): its final size, `requeue` (it ended in plan first with no plan of
   *  its own awaiting approval: the todo runs again, as big — the queue does so only after a good or a
   *  passing end), any `late` move, and `planWaits`. A big run's guard only measures. Absent = no guard
   *  (Codex, sizes off, a guard that could not be made). */
  size?: SizeEnd;
  /** The verdict (WCCA W1); set only in enforce mode. */
  verdict?: TodoVerdictEnd;
  /** The run's own uncommitted files at its end (the commit finish's baseline excludes what was dirty
   *  before it). Absent = unknown: the queue falls back to the folder's whole status. */
  ownDirty?: string[];
}

/** Verdicts whose result line goes out as an alert (spec §7.1); `dropped` and `handback` are the worker's own words. */
const BAD_VERDICTS: readonly OrderVerdict[] = ["failed", "blocked", "stale", "unreported"];

/** The liveness tick (ms; 0 = no tick): a quarter of the stall limit and of the digest interval that are ON, and,
 *  when a reload lifecycle is present, of the drain window, so a drain is noticed in time with the stall off. */
export function livenessCheckMs(o: { stallMs: number; progressMs: number; drainWindowMs?: number; lifecycle: boolean }): number {
  const bases = [o.stallMs, o.progressMs, ...(o.lifecycle ? [o.drainWindowMs && o.drainWindowMs > 0 ? o.drainWindowMs : DRAIN_WINDOW_MS_DEFAULT] : [])].filter((v) => v > 0);
  const base = Math.min(...bases);
  return Number.isFinite(base) ? Math.max(1, Math.floor(base / 4)) : 0;
}

/** Liveness stall limit (ms). 0 = off (operator order, 2026-11-06): no limit the operator did not set. When it is
 *  set, a run with a live command process or a backgrounded task still counts as active. */
export const DISPATCH_STALL_MS_DEFAULT = 0;
/** Wrap-up grace window (ms) — 75 seconds between the limit firing and the hard abort. */
export const DISPATCH_GRACE_MS_DEFAULT = 75_000;

/** The wrap-up follow-up: stop, commit green work, leave a WIP note. Used by the stall limit and by
 *  the "wrapup" spin policy. */
export function wrapUpBrief(why: string, graceMs: number): string {
  return (
    `⏱ Neo ${why} — stop working now. ` +
    WIP_NOTE_LINE + " " +
    `You have ~${Math.round(graceMs / 1000)}s before this session is aborted.`
  );
}
/** Progress-digest interval (ms) — 10 minutes. */
export const DISPATCH_PROGRESS_MS_DEFAULT = 600_000;
/** Activity label for the window between "session registered" and "worker attached" (indexing +
 *  context gate). Makes the `starting` state self-explaining wherever it is rendered. */
export const PREPARING_LABEL = "preparing: indexing + context gate";

/** The operator's own message behind a turn (ADR-0072 §2.3, WCCA W1 §6.8): the first of `ids` that is a message
 *  the operator wrote (role `user`, on Telegram or the web). Anything else — a schedule's turn, an engine-written
 *  root, no message — gives none. The size override and the verbatim order section both read it here. */
export function operatorMessageAmong(ledger: Pick<Ledger, "messageById">, ids: ReadonlyArray<number | undefined>): { id: number; content: string } | undefined {
  for (const id of ids) {
    const m = id === undefined ? undefined : ledger.messageById(id);
    if (m && m.role === "user" && (m.surface === "telegram" || m.surface === "web")) return { id: m.id, content: m.content };
  }
  return undefined;
}

/** The operator's own message behind the LIVE turn (ADR-0125): the live cause's message when it is a line the operator
 *  wrote and the engine did not start the turn (a dispatch result carries `engine`). The size override and the
 *  queue's pause lift both read it here, so there is one rule for "this turn is the operator's". */
export function operatorTurnMessage(ledger: Pick<Ledger, "messageById">, live: Cause | undefined): { id: number; content: string } | undefined {
  if (live?.engine) return undefined;
  return operatorMessageAmong(ledger, [live?.msgId]);
}

/** The latest end for this project, including a verdict completed after its dispatch_end event.
 *  Read once per fresh brief; no previous text or identifiers are copied into the prompt. */
function previousRecovery(ledger: Pick<Ledger, "eventsInWindow" | "orderFacts">, folder: string, at: number, ownsOrder?: (id: string | undefined) => boolean): string | undefined {
  const previous = ledger.eventsInWindow({ kinds: ["dispatch_end"], folder, since: 0, until: at + 1, limit: 1, newestFirst: true })[0];
  if (!previous || (ownsOrder && !ownsOrder(previous.orderId))) return undefined;
  const data = previous.data ?? {};
  const rawVerdict = (previous.orderId ? ledger.orderFacts(previous.orderId).verdict : undefined) ?? data.verdict;
  const verdict = typeof rawVerdict === "string" && (ORDER_VERDICTS as readonly string[]).includes(rawVerdict) ? rawVerdict as OrderVerdict : undefined;
  return recoverySection({
    ...(typeof data.ok === "boolean" ? { ok: data.ok } : {}),
    ...(typeof data.timedOut === "boolean" ? { timedOut: data.timedOut } : {}),
    ...(verdict ? { verdict } : {}),
  });
}

/** Only CLAUDE.md auto-loads into a worker (verified 2026-07-08) — AGENTS.md, DESIGN.md and the
 *  rest of a project's rule/docs .md files never reach it unless the brief says so. Every
 *  dispatched brief gets this preamble so the worker (1) reads its own rules, (2) uses the
 *  codebase-memory MCP for navigation, verifying against current source (that line, codebaseMemoryLine, is prepended after
 *  the engine indexed the folder, so it carries the exact project name — ADR-0028), (3) works in two phases — DESIGN (sharpen the
 *  domain model with domain-modeling/codebase-design into a CONTEXT.md glossary + ADRs, then a
 *  spec) then BUILD (superpowers TDD → verify → code-review); the mattpocock design skills adopted
 *  2026-09-10 are model-invocable, the interactive-only ones (grill-with-docs/to-spec/to-tickets)
 *  are deliberately NOT told to workers — (4) meets the operator's **engineering baseline** (i18n
 *  catalogues, `.env`/dev-by-default, Docker, no hardcoding, reuse what exists — stated in this
 *  repo's CLAUDE.md, which a worker dispatched into ANOTHER folder never loads, so the preamble is
 *  the only place it can't be forgotten by whoever writes the brief:
 *  docs/adr/0002-engineering-baseline-lives-in-the-dispatch-preamble.md) — and (5) challenges itself BEFORE raising any operator question — root-cause the
 *  real issue, reach for the industry-standard fix (not a patch), self-critique its options, and
 *  only escalate a decision that is genuinely the operator's (mirrors the `ask_operator` precondition
 *  so a worker can't turn a solvable bug into a shallow patch-menu), and (6) fixes what the security
 *  scans block instead of getting past them (ADR-0024). (2) is made satisfiable by the
 *  engine: `ensureIndexed` (see codebase-memory.ts) indexes the folder (or refreshes a stale index)
 *  before the worker starts and returns its project name, because the governor denies subagents the index
 *  tools so a worker can never self-index. The engine appends this automatically so the operator
 *  never has to and it can't be omitted. */
/** The codebase-memory instruction, built once the engine has indexed the folder (ADR-0028): the
 *  EXACT project name, so the worker never lists, checks or indexes. No name → the engine could not
 *  make an index; the worker reads files and does not try to index it itself. */
export function codebaseMemoryLine(index: IndexResult): string {
  if (!index.project) {
    return "codebase-memory: no index is available for this project right now — read the files directly; do not try to index it yourself.";
  }
  const map = index.unverified ? "unverified map" : "navigation map";
  return `codebase-memory: ${map} indexed as \`${index.project}\`. Use for navigation only. Current source governs edits, uncommitted changes and disagreements. Never call \`list_projects\`, \`index_status\` or \`index_repository\`.`;
}

/** The notice tail for a run that ended on a plan card (ADR-0029): its Execute tap queues the work. */
export function planWaitTail(d: { id: string; question: string }): string {
  return `paused: waiting on plan approval #${d.id.slice(0, 8)} — ${d.question} (its Execute tap queues the work)`;
}

// The preamble's paragraphs (ADR-0072) live in standing-rules.ts and its assembly in brief-sections.ts (WCCA W4 T12), so
// the `brief` and `system` carriers share one wording. These two names stay here for their callers.

/** The dispatch preamble: the standing rules every dispatched worker gets (operator rules 2026-09-18 and
 *  2026-10-29, ADR-0063). This is a BIG order's preamble (ADR-0072: `briefForSize("big", t)`). */
export function briefWithProjectDocs(task: string): string {
  return sizedBrief("big", task);
}

/** The first 12 hex of the rules block's sha256: a run's record of which rules text it started with (spec §5.3). */
export function rulesHash(o?: RuleOpts): string {
  // ADR-0126: the knob values are part of the hash, so a run records them even where the text does not differ yet.
  // Both absent = the block alone = today's value, byte for byte.
  const knobs = `${o?.rules ? `\nrules:${o.rules}` : ""}${o?.finalReview === false ? "\nfinalReview:false" : ""}`;
  return createHash("sha256").update(standingRulesBlock(o) + knobs).digest("hex").slice(0, 12);
}

/** True when a Codex thread was given the standing rules block at the current rules hash (the `codex_rules_in_thread` event). */
function codexThreadHoldsRules(ledger: Pick<Ledger, "listEvents">, sessionId: string, o?: RuleOpts): boolean {
  const hash = rulesHash(o);
  return ledger.listEvents({ kind: "codex_rules_in_thread", limit: 2000 }).some((e) => e.data?.sessionId === sessionId && e.data?.rulesHash === hash);
}

/** The dispatch preamble of an order's size (ADR-0072). Big is `briefWithProjectDocs`, byte for byte. */
export function briefForSize(size: OrderSize, task: string): string {
  return sizedBrief(size, task);
}

/** How the todo queue (ADR-0008) follows one dispatch. All optional; absent → today's behaviour. */
export interface DispatchHooks {
  /** A pre-launch continuity note is in progress. No order has started yet. */
  onPreparingHandoff?: () => void;
  /** Recheck a queued launch after preparation, before recording an order. */
  recheckLaunch?: () => { reason: string; text: string } | undefined;
  /** Recheck the accepted attempt after detached preparation and immediately before the SDK starts. */
  beforeSdkStart?: (orderId: string, privatePlanRead?: (path: string, maxBytes: number) => string | undefined,
    workspace?: TodoAttempt["workspace"]) => { reason: string; text: string } | undefined;
  /** Bounded state labels only. The queue owns the clock and the attempt identity. */
  onQueuePhase?: (phase: "started" | "held" | "resumed" | "verifying" | "retry" | "verified" | "closed") => void;
  /** The brief was accepted: `run` = a fresh dispatch run started (its end calls `onEnd`), `delivered`
   *  = pushed into an already-live session (no end the engine can observe). Called synchronously,
   *  after any required worker-transition preflight, so held orders stay queued. The
   *  registry id survives a resume and can differ from this order and the SDK id. */
  onLaunched?: (orderId: string, mode: "run" | "delivered", registryId: string) => void;
  /** The brief was NOT accepted (the same reason recorded on `dispatch_refused`). */
  onRefused?: (reason: string) => void;
  /** Extra line for the dispatcher's final result (e.g. what the queue does next). `ok` is false
   *  for any bad end: failure, stall abort, or a reload cut. */
  resultNote?: (ok: boolean, failure?: string, size?: SizeEnd) => string | undefined;
  /** The run is over and its result has reached the operator and the dispatcher inbox. A
   *  `continuation` means the run was handed off at a safe checkpoint (ADR-0021): the task is NOT
   *  finished, and this brief continues it in a fresh session. */
  onEnd?: (end: TodoEnd) => void | Promise<void>;
  /** Runs after durable finalization and every source consumer has settled. Required for private work. */
  onFinalized?: (attempt: TodoAttempt, result: FinalizationResult) => void | Promise<void>;
  /** After a handoff at the "task done" boundary (ADR-0029): act on what happens next — queue the
   *  continuation, or park it on the decision this run raised — and return the notice's tail
   *  ("continuing as #12"). Absent (no queue): dispatch says it itself. */
  onHandoff?: (h: { orderId: string; next: HandoffNext; note: string; size?: SizeEnd }) => string | undefined;
  /** Skip the "→ dispatching to …" line (the queue sends its own start line). */
  quietStart?: boolean;
  /** The upgrade guard moved the order up a size (ADR-0072): the queue updates the todo's row. */
  onSizeUp?: (up: SizeUp) => void;
  /** A quick or standard order went out BIG, not at its size (ADR-0072, fail closed): it was delivered into a
   *  live session, where no guard of its own can attach, or its guard could not be made. The queue records it. */
  onSizeForced?: (why: string) => void;
}

/** dispatchToProject's options (test seams + per-call choices). */
export type DispatchOpts = NonNullable<Parameters<typeof dispatchToProject>[4]>;

/**
 * Open `project` as a tracked Neo sub-project, run `task` to completion (single-shot), streaming
 * its output to the operator tagged with the project name and escalating risky tools to them, then
 * return the project's final result text. Kept as an idle entry afterwards (resumable; the idle
 * watchdog or /kill removes it).
 */
/** The handoff turn of an operator's dispatch has no instruction guard (the operator ordered it: ADR-0094, same as the
 *  work itself); every other dispatch's handoff keeps the helper-run deny guard. */
function handoffGuardBase(workClass: WorkClass, customer: boolean, cfg: { governor?: { instructionFiles?: InstructionFilesCfg } }): RunDeps {
  return { restrictedWorkerNetwork: customer, ...(instructionGuardFor({ path: "dispatch", workClass, customer }, cfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG) === null ? { instructionFiles: null } : {}) };
}

/** Shared report/cause domain handlers. Private dispatch supplies confined facts and canonical recording identity. */
async function workerReport(raw: unknown, ctx: {
  hub: Pick<VerifyHub,'recordClaim'>; orderId: string; folder: string; frozen: Frozen; mode:'observe'|'enforce'; now():number;
  head(): string | undefined | Promise<string | undefined>; hasCommit(commit:string): boolean | Promise<boolean>;
}) {
  const refuse=(problems:string[])=>({isError:true,content:[{type:'text' as const,text:problems.map(p=>`- ${p}`).join('\n')}]});
  const normalized=normalizeClaim(raw);if(!normalized.ok)return refuse(normalized.problems);
  const commit=normalized.claim.ref?.commit;
  if(commit!==undefined && !await ctx.hasCommit(commit))return refuse([`ref.commit ${commit} is not a commit in this repository`]);
  ctx.hub.recordClaim(ctx.orderId,ctx.folder,normalized.claim,ctx.now());
  const checks=ctx.frozen.kind==='frozen'?ctx.frozen.policy.checks.map(c=>c.name):[];
  return {content:[{type:'text' as const,text:reportReply(normalized.claim,{headSha:await ctx.head(),checks,mode:ctx.mode})}]};
}
/** The `acceptance` handler (ADR-0115 1.7): read the todo's items, decide "code edited" from git (fail closed: a
 *  read error counts as edited), validate like `todo add`, merge (`mergeProposal`), store and record one event.
 *  An invalid call writes nothing. Shared by the plain and the private dispatch paths. */
async function workerAcceptance(raw: unknown, ctx: {
  ledger: Pick<Ledger, "todoById" | "updateTodo" | "recordEvent">; todoId: number; orderId: string; folder: string; project: string;
  workKind: WorkKind; cfg: VerifyCfg; programs: string[] | undefined; allowed: (argv: string[]) => boolean; docs: string[];
  edited(): Promise<string[] | undefined>; now(): number;
}) {
  const refuse = (problems: string[]) => ({ isError: true, content: [{ type: "text" as const, text: problems.map((p) => `- ${p}`).join("\n") }] });
  const todo = ctx.ledger.todoById(ctx.todoId);
  if (!todo) return refuse(["no todo to hold acceptance items"]);
  const list = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) return refuse(["items must be a list"]);
  const ids = list.map((e) => { const id = (e as { id?: unknown } | null)?.id; return typeof id === "string" && id !== "" ? id : undefined; });
  const bare = list.map((e) => { if (!e || typeof e !== "object") return e; const { id: _id, ...rest } = e as Record<string, unknown>; return rest; });
  const acfg = acceptanceFor(ctx.cfg, ctx.project);
  const tcfg = testerFor(ctx.cfg, ctx.project);
  const parsed = parseAcceptance(bare, { programs: ctx.programs, allowed: ctx.allowed, testerKinds: tcfg.enabled && tcfg.kinds.includes(ctx.workKind), origin: "worker" });
  if (!parsed.ok) return refuse(parsed.problems);
  const human = parsed.items.filter((i) => i.kind === "required-human");
  if (human.length && !acfg.workerHuman) return refuse(human.map((i) => `${i.id}: required-human items come from the operator (verify.acceptance.workerHuman is off)`));
  let paths: string[] | undefined;
  try { paths = await ctx.edited(); } catch { paths = undefined; }
  const edited = paths === undefined ? true : codeEdited(paths, { docs: ctx.docs, scratch: ctx.cfg.scratchGlobs });
  const merged = mergeProposal(todo.acceptance ?? [], parsed.items, { codeEdited: edited, now: ctx.now(), maxItems: 10, ids });
  if (!merged.ok) return refuse(merged.problems);
  ctx.ledger.updateTodo(ctx.todoId, { acceptance: merged.items });
  const late = merged.items.filter((i) => merged.added.includes(i.id) && i.phase === "late").map((i) => i.id);
  ctx.ledger.recordEvent("acceptance_proposed", { orderId: ctx.orderId, folder: ctx.folder, data: { todo: ctx.todoId, added: merged.added, late, codeEdited: edited } });
  return { content: [{ type: "text" as const, text: acceptanceReply(merged.items, { codeEdited: edited }) }] };
}
async function workerCause(raw: unknown, ctx: {
  check: Parameters<typeof normalizeCause>[1];mode:'observe'|'enforce';head():string|undefined|Promise<string|undefined>;
  record(cause:Extract<ReturnType<typeof normalizeCause>,{ok:true}>['cause'],head:string|undefined):ReturnType<VerifyHub['recordCause']>;
}) {
  const normalized=normalizeCause(raw,ctx.check);
  if(!normalized.ok)return {isError:true,content:[{type:'text' as const,text:normalized.problems.map(p=>`- ${p}`).join('\n')}]};
  const row=ctx.record(normalized.cause,await ctx.head());
  return {content:[{type:'text' as const,text:causeReply(row,{mode:ctx.mode})}]};
}

// Reserve preparation before the first await without claiming the todo has started.
// Registry scoping keeps independent engines/test ledgers independent.
const dispatchPreparing = new WeakMap<DispatchDeps["registry"], Set<string>>();

export async function dispatchToProject(
  project: string,
  task: string,
  deps: DispatchDeps,
  replyChat: number,
  opts: {
    mainWorkspace?: PreparedMainWorkspace;
    /** A canonical queued wizard has already passed its exact versioned plan approval. */
    approvedWizardPlan?: boolean;
    start?: typeof startOrder;
    run?: RunFn;
    now?: () => number;
    root?: string;
    desks?: string;
    /** Test seams for the context policy (default: real transcript measurement + handoff run). */
    signals?: typeof sessionContext;
    handoff?: typeof runHandoff;
    /** Test seam: read the folder's last commit for digests and stop points (default: git). */
    lastCommit?: (folder: string) => string | undefined;
    /** Injectable wait for the API-retry backoff (tests pass a no-op). Defaults to a real timer. */
    sleep?: (ms: number) => Promise<void>;
    /** Injectable jitter source for the API-retry backoff. Defaults to Math.random. */
    rand?: () => number;
    /** Opt-in team mode for SDKs that support `agents`: run this brief with a lead-orchestrated
     *  subagent team. Codex falls back to the normal single-worker brief. */
    team?: "frontend-backend";
    /** What TRIGGERED this dispatch — the operator's own turn (`interactive`) or the scheduler
     *  (`background`). The `dispatch` tool passes the class of the worker that called it, so a
     *  dispatch the company makes while servicing an operator message inherits `interactive` and is
     *  never held by the interactive reserve. Omitted ⇒ DEFAULT_WORK_CLASS (background). */
    workClass?: WorkClass;
    /** The todo queue's view of this dispatch (ADR-0008). */
    hooks?: DispatchHooks;
    /** The operator message (and thread) this dispatch answers (ADR-0015): the sub-order, its todo,
     *  its events, digests, final result and dispatcher-inbox row are all filed under it. */
    cause?: Cause;
    /** The company order that dispatched this one (`orders.parent_order_id`). */
    parentOrderId?: string;
    /** Run as a side lane beside the project's main task (ADR-0057): its own fresh session, governed
     *  by its kind; `todoId` names it (and a `code` lane's branch). Absent = the main lane. */
    lane?: {
      kind: LaneKind; todoId?: number; customer?: true;
      /** A `pr` lane (ADR-0097): the PR's head branch, its remote, its link and its number (the worktree is `<project>-pr-<number>`). */
      pr?: { branch: string; remote: string; linkId: number; number: number };
    };
    /** A `pr` lane's run forks this session instead of starting fresh (ADR-0097 §5.4): `resume` + `forkSession`,
     *  only when this worker SDK minted it. The owner's session itself is not changed. */
    forkFrom?: { sessionId: string; provider: Provider };
    /** The order's size (ADR-0072). Absent = big (today's flow). Codex own work, a team order and
     *  `sizes.enabled: false` always run big, with no guard. */
    size?: OrderSize;
    /** Queue provenance: workflow default big is not a 1M grant. */
    trustedSize?: boolean;
    /** Plan P2 2.2 (ADR-0122): "1M for this order", set at launch by the operator or the company. Counts only for a trusted
     *  big order with `leads.longContext.enabled`; never on a customer brief. */
    longContext?: boolean;
    /** The todo this dispatch runs (its lines name `#id`). A side lane's `lane.todoId` also counts. */
    todoId?: number;
    /** What kind of work this order is (WCCA W1; spec §3.10). Set by the todo queue; not used yet
     *  (T20 reads it). Absent = `feature`. */
    workKind?: WorkKind;
    /** The acceptance items fixed when the todo was made (WCCA W1). Not used yet (T20 reads it). */
    acceptance?: AcceptanceItem[];
    /** A replay run (W4 T19, spec §10): the recorded order again, in a worktree of its own at the recorded base
     *  commit (never the project folder), under the recorded policy and verify mode, on `REPLAY_CHAT`. It is no lane,
     *  no todo and no session of the project: nothing it does reaches the queue, the history or the operator.
     *  `sealed` (ADR-0114 §5, §7): a golden run in the sealed clone the runner made. Dispatch uses that folder as the
     *  run folder, never creates or removes it, and the governor denies every tool the `fence` roots. */
    replay?: { batch: string; todoId: number; baseSha: string; policyHash: string; verifyMode: VerifyMode; worktreeRoot: string; runId?: number; sealed?: { path: string; branch: string; fence: string[] } };
  } = {},
): Promise<string> {
  const preparationStart = performance.now();
  const elapsedMs = (start: number) => Math.round(performance.now() - start);
  const now = opts.now ?? (() => Date.now());
  const hooks = opts.hooks ?? {};
  const queuePhase = (phase: Parameters<NonNullable<DispatchHooks["onQueuePhase"]>>[0]): void => {
    if (hooks.onQueuePhase) faults.guard("dispatch.queuePhase", () => hooks.onQueuePhase!(phase));
  };
  let effectApproved = false;
  const cause = opts.cause;
  // Every event this dispatch writes carries its cause (events.msg_id); none → NULL, as before.
  const event = (kind: string, input: { orderId?: string; sessionId?: string; folder?: string; data?: Record<string, unknown> } = {}) =>
    deps.ledger.recordEvent(kind, { ...input, cause });
  const workClass = opts.workClass ?? DEFAULT_WORK_CLASS;
  // Worker-profile view (model/effort/skills/env by path) — absent deps.workers/workerEnv means
  // every profileDeps() call below is a no-op (empty profile ?? {}), preserving today's behavior.
  const workerCfg: Pick<NeoConfig, "workers" | "workerEnv"> & Partial<Pick<NeoConfig, "workerShell">> = {
    workers: deps.workers ?? ({} as Record<WorkerPathName, WorkerProfile>),
    workerEnv: deps.workerEnv ?? {},
    workerShell: deps.workerShell,
  };
  const providerCfg: Pick<NeoConfig, "workers" | "workerEnv"> &
    Partial<Pick<NeoConfig, "workerContext" | "workerToolOutput" | "providers" | "claudeAuth" | "models" | "governor" | "workerShell" | "workRoot" | "handoffNotesDir" | "planner" | "implementer" | "subagents" | "briefs" | "leads" | "codebaseMemoryBin">> = {
    ...workerCfg,
    workerContext: deps.workerContext,
    workerToolOutput: deps.workerToolOutput,
    providers: deps.providers ? { ...deps.providers } : undefined,
    claudeAuth: currentClaudeAuth(),
    models: deps.models,
    governor: deps.governor,
    // The project fence (ADR-0031) and the helper agents' settings reach a dispatched worker exactly as they reach a project session.
    workRoot: deps.workRoot,
    handoffNotesDir: deps.handoffNotesDir,
    planner: deps.planner,
    implementer: deps.implementer,
    subagents: deps.subagents,
    briefs: deps.briefs,
    leads: deps.leads,
    codebaseMemoryBin: deps.codebaseMemoryBin,
  };
  const leadsCfg = deps.leads ?? LEADS_DEFAULTS;
  // The worker SDK, read ONCE (ADR-0072): the size, the preamble, the guard and the run must all see the same
  // value, so a config flip during this dispatch can never give a quick preamble with no guard.
  const requestedOwnWork = providerCfg.providers?.ownWork;
  const selectedOwnWork = effectiveWorkerProvider({ source: "neo" }, {
    provider: requestedOwnWork,
    lane: opts.lane ? { ...opts.lane, customer: replyChat === CUSTOMER_CHAT || opts.lane.customer } : undefined,
    restrictedWorkerNetwork: replyChat === CUSTOMER_CHAT,
  });
  const ownWork = requestedOwnWork === undefined ? undefined : selectedOwnWork;
  if (providerCfg.providers && ownWork) providerCfg.providers.ownWork = ownWork;
  /** Whose account this run spends: a usage limit is one provider's (ADR-0060). */
  const runProvider: string = ownWork ?? "claude";
  // Opt-in team: only SDKs that support the `agents` run field get the subagent map + lead
  // preamble. Codex receives the original brief as a normal single-worker coding task.
  const teamAgents =
    opts.team === "frontend-backend" && supportsRunConfigField(ownWork, "agents")
      ? frontendBackend(deps.subagents)
      : undefined;
  if (deps.lifecycle?.draining()) {
    event("dispatch_refused", { data: { project, workClass, reason: "draining" } });
    hooks.onRefused?.("draining");
    return "Neo is reloading — dispatch refused; retry after the restart (open sessions are preserved).";
  }
  // The API is throttling us — starting another worker now just earns another 429.
  if (deps.cooldown?.activeAt(now())) {
    event("dispatch_refused", { data: { project, workClass, reason: "cooldown" } });
    hooks.onRefused?.("cooldown");
    return apiHoldMessage(deps.cooldown.remainingMs(now()));
  }
  const folder = resolveProject(project, opts.root, opts.desks);
  if (!folder) {
    event("dispatch_refused", { data: { project, workClass, reason: "not_found" } });
    hooks.onRefused?.("not_found");
    return `No project or desk named "${project}" was found — check the name.`;
  }
  const prepared = opts.mainWorkspace;
  if (prepared) {
    let reason: string | undefined;
    if (!deps.mainWorkspaceRuntime || typeof deps.mainWorkspaceRuntime.create !== 'function') reason = 'main_workspace_runtime';
    else if (!hooks.onFinalized || !hooks.onEnd || !hooks.onLaunched) reason = 'main_workspace_lifecycle';
    else if (replyChat === CUSTOMER_CHAT || replyChat === REPLAY_CHAT || opts.replay || opts.lane || opts.forkFrom || opts.team || (ownWork !== undefined && ownWork !== 'subscription')) reason = 'main_workspace_mode';
    else {
      const row = deps.ledger.mainWorkspaceForTodo(prepared.currentTodoId);
      const todo = deps.ledger.todoById(prepared.currentTodoId);
      const keys = ['rootTodoId','currentTodoId','generation','projectFolder','path','branch','baseBranch','baseSha','namespace'] as const;
      if (!row || !todo || todo.folder !== folder || opts.todoId !== row.currentTodoId || row.state !== 'reserved' || row.orderId || row.container || row.nextTodoId !== undefined
        || prepared.state !== 'reserved' || prepared.orderId || keys.some(key => row[key] !== prepared[key]) || JSON.stringify(row.ports) !== JSON.stringify(prepared.ports)
        || row.projectFolder !== folder || row.path === folder || row.branch !== `neo/todo-${row.rootTodoId}`) reason = 'main_workspace_identity';
    }
    if (reason) {
      event('dispatch_refused', {folder, data:{project,workClass,reason}});hooks.onRefused?.(reason);
      return `Not started: private workspace admission refused (${reason}).`;
    }
  }
  const replay = opts.replay;
  // A replay is its own kind of run: on the replay chat and in no lane (fail closed, so it can never ride a customer or side path).
  if (replay && (replyChat !== REPLAY_CHAT || opts.lane || opts.forkFrom || opts.team)) {
    event("dispatch_refused", { data: { project, workClass, reason: "replay_misuse" } });
    hooks.onRefused?.("replay_misuse");
    return "Not started: a replay run is on the replay chat and in no lane.";
  }
  // The interactive reserve caps BACKGROUND work only, and a dispatch's class follows the trigger
  // that originated it, not the fact that it is a dispatch: scheduler-fired work is held here, while
  // a dispatch the operator asked for conversationally is their own turn continuing and runs (ADR
  // 0001 + its follow-up). AFTER resolveProject on purpose: a typo'd project name must still report
  // "not found" while over budget, not a hold that hides the real error.
  if (heldByReserve(workClass, deps.meter, now())) {
    event("dispatch_refused", { data: { project, workClass, reason: "budget" } });
    hooks.onRefused?.("budget");
    const hold = deps.meter.hold?.(now());
    return hold ? holdMessage(hold) : budgetHoldMessage(deps.meter.spent(now()), deps.meter.allowance());
  }

  // ADR-0117: an engine-started (background) dispatch never starts without the OS sandbox when `sandbox.autonomous` is on.
  // A replay is one; an interactive operator order, customer work (its own sandbox) and Codex are not.
  const autonomousSandboxed = inAutonomousScope({ path: "dispatch", workClass, customer: replyChat === CUSTOMER_CHAT, codex: ownWork === "codex" }) && deps.sandbox?.autonomous === "on";
  if (autonomousSandboxed) {
    const refusal = autonomousSandboxRefusal(deps.sandbox, deps.customerSandboxCheck);
    if (refusal) {
      event("dispatch_refused", { data: { project, workClass, reason: "sandbox_missing", text: refusal } });
      hooks.onRefused?.("sandbox_missing");
      return refusal;
    }
  }

  // A customer brief (ADR-0093) always runs in a fresh, fenced customer session of its own, beside the
  // project's main lane: it never reaches the reuse guard, the main session's resume id or its registry entry.
  // The seam answers first; a start forces the lane, whatever the caller asked for.
  const customer = replyChat === CUSTOMER_CHAT;
  const customerCfg = deps.customerSessions ?? DEFAULT_CUSTOMER_SESSIONS_CFG;
  // ADR-0121: a kind beyond code needs the switch on and own work; otherwise it is refused, never run as code work.
  // Fail closed: it needs Neo's verification (no hub = it would end on the worker's word) and a lane that can commit.
  const kindRefused = kindRefusal(opts.workKind, { enabled: deps.kinds?.enabled === true, customer })
    ?? (isBeyondCodeKind(opts.workKind) && !deps.verify ? `the kind "${opts.workKind}" needs Neo's verification, which is not set up here` : undefined)
    ?? (isBeyondCodeKind(opts.workKind) && opts.lane?.kind && opts.lane.kind !== "code" ? `the kind "${opts.workKind}" cannot run in a ${opts.lane.kind} lane` : undefined);
  if (kindRefused) {
    event("dispatch_refused", { data: { project, workClass, reason: "work_kind", text: kindRefused } });
    hooks.onRefused?.("work_kind");
    return `Not started: ${kindRefused}.`;
  }
  if (customer) {
    const placed = placeCustomerBrief(
      {
        ...(opts.lane?.kind ? { kind: opts.lane.kind } : {}),
        codex: ownWork === "codex",
        gitRepo: git(folder, ["rev-parse", "--git-dir"]) !== undefined,
        running: deps.registry.list().filter((s) => s.lane?.customer && s.lane.projectFolder === folder && (s.status === "running" || s.status === "idle")).length,
        hostRunning: deps.ledger.listTodos({ statuses: ["running"] }).length,
        ...customerHostFacts(folder, { ...deps, providers: { ownWork } }),
      },
      customerCfg,
      deps.lanes ?? DEFAULT_LANES_CFG,
    );
    if ("refuse" in placed) {
      event("dispatch_refused", { data: { project, workClass, reason: "customer_fence", text: placed.refuse } });
      hooks.onRefused?.("customer_fence");
      return `Not started: ${placed.refuse}.`;
    }
    if ("wait" in placed) {
      event("dispatch_refused", { data: { project, workClass, reason: "customer_wait", text: placed.wait } });
      hooks.onRefused?.("customer_wait");
      return `Not started now: ${placed.wait}. The brief was not kept.`;
    }
    opts = { ...opts, lane: { kind: placed.start.kind, ...(opts.lane?.todoId !== undefined ? { todoId: opts.lane.todoId } : {}), customer: true } };
  }
  // Public read-only side work has already selected governed Claude. Never put a remaining
  // side lane on the unrestricted Codex adapter, even when the network policy changes.
  const sideKind = opts.lane?.kind;
  if (sideKind && ownWork === "codex") {
    event("dispatch_refused", { data: { project, workClass, reason: "lane_unsupported", kind: sideKind } });
    hooks.onRefused?.("lane_unsupported");
    return "This side lane requires a governed worker. Neo cannot run it with full Codex access.";
  }
  const orderId = crypto.randomUUID();
  // A `code` side lane works in its own temporary worktree on `side/<key>` — never in the main folder.
  let laneWt: LaneWorktree | undefined;
  if (sideKind === "code") {
    const wt = createLaneWorktree(folder, String(opts.lane?.todoId ?? orderId.slice(0, 8)), (deps.lanes ?? DEFAULT_LANES_CFG).worktreeRoot, undefined, customer ? { branchPrefix: customerCfg.branchPrefix } : undefined);
    if ("error" in wt) {
      event("dispatch_refused", { data: { project, workClass, reason: "lane_worktree", error: wt.error } });
      hooks.onRefused?.("lane_worktree");
      return customer
        ? `Not started: a customer code session could not get a worktree of its own (${wt.error}), so it did not run.`
        : `I could not make a worktree for this code side lane (${wt.error}), so it did not run. Queue it in the main lane instead (lane "queue").`;
    }
    laneWt = wt;
  }
  // A replay works in a detached-from-the-project worktree at the recorded base commit, on a branch of its own; it is
  // removed, branch too, when the run ends. A refusal never runs the replay (a replay is never run on a guess).
  // A sealed replay (ADR-0114) runs in the runner's clone as it is: no worktree of the project, nothing removed here.
  if (replay?.sealed) {
    const s = replay.sealed;
    const isDir = (() => { try { return statSync(s.path).isDirectory(); } catch { return false; } })();
    if (!isDir) {
      event("dispatch_refused", { data: { project, workClass, reason: "replay_worktree", error: `no sealed clone at ${s.path}` } });
      hooks.onRefused?.("replay_worktree");
      return `Not started: the replay has no sealed clone at ${s.path}.`;
    }
    laneWt = { path: s.path, branch: s.branch, base: s.branch, baseSha: replay.baseSha };
  } else if (replay) {
    const key = `${replay.batch}-${replay.todoId}`.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.-]+/, "_");
    const wt = createLaneWorktree(folder, key, replay.worktreeRoot, undefined, { baseSha: replay.baseSha, branch: `replay/${key}` });
    if ("error" in wt) {
      event("dispatch_refused", { data: { project, workClass, reason: "replay_worktree", error: wt.error } });
      hooks.onRefused?.("replay_worktree");
      return `Not started: the replay could not get a worktree at the recorded base (${wt.error}).`;
    }
    laneWt = wt;
  }
  // A `pr` side lane works in a worktree on the PR's own branch (ADR-0097 §5.4). A refusal never runs the round:
  // a branch behind or diverged from the PR head also raises a `pr_diverged` item with both shas.
  if (sideKind === "pr") {
    const pr = opts.lane?.pr;
    const wt = pr
      ? createPrWorktree(folder, pr.branch, pr.remote, (deps.lanes ?? DEFAULT_LANES_CFG).worktreeRoot, `${basename(folder)}-pr-${pr.number}`)
      : { error: "this PR lane has no branch to work on" };
    if ("error" in wt) {
      event("dispatch_refused", { data: { project, workClass, reason: "pr_worktree", error: wt.error } });
      if ("diverged" in wt && wt.diverged && pr) raisePrDiverged(deps.ledger, pr.linkId, wt.error, wt.diverged, now());
      hooks.onRefused?.("pr_worktree");
      return `Not started: the PR round could not get a worktree (${wt.error}).`;
    }
    laneWt = wt;
  }
  /** The run's worktree goes now. A replay's is forced out with its branch (its work is thrown away); a code lane's is kept
   *  when dirty and its report goes to the queue. Never throws. */
  const closeWorktree = (): LaneWorktreeEnd | undefined => {
    if (!laneWt) return undefined;
    const wt = laneWt;
    if (replay?.sealed) return undefined; // the runner owns the clone and removes it after grading
    if (replay) {
      faults.guard("dispatch.replayWorktree", () => endReplayWorktree(folder, wt), { folder });
      return undefined;
    }
    return faults.guard("dispatch.laneWorktree", () => endLaneWorktree(folder, wt, undefined, { keepBranch: sideKind === "pr" }), { folder });
  };
  const preparing = dispatchPreparing.get(deps.registry) ?? new Set<string>();
  dispatchPreparing.set(deps.registry, preparing);
  const reservePreparation = !sideKind && !replay;
  const preparationKey = prepared ? `main-workspace:${prepared.rootTodoId}` : folder;
  if (reservePreparation && preparing.has(preparationKey)) {
    hooks.onRefused?.("worker_transition");
    return "Not started: this project's worker launch is already being prepared.";
  }
  if (reservePreparation) preparing.add(preparationKey);
  try {
  const todoId = replay ? undefined : opts.todoId ?? opts.lane?.todoId;
  const continuity = !customer && !prepared && !sideKind && todoId !== undefined
    ? taskContinuity(deps.ledger, folder, todoId, selectedOwnWork, providerCfg.claudeAuth!.mode)
    : undefined;
  const openFolderSession = () => {
    if (prepared || sideKind || replay) return;
    const running = continuity && deps.registry.list().find(s =>
      s.order.folder === folder && !s.lane && !s.mainWorkspace && s.status === "running");
    return running || deps.registry.findByFolder(folder);
  };
  const folderSession = openFolderSession();
  const acceptedOwner = continuity?.owner();
  const existing = !continuity || (folderSession?.sdkSessionId && folderSession.sdkSessionId === acceptedOwner?.sessionId &&
    folderSession.sdkProvider === acceptedOwner.provider && folderSession.order.chatId === SUB_CHAT &&
    !folderSession.customerDriven && (folderSession.currentRun?.orderId ?? folderSession.order.id) === acceptedOwner.orderId)
    ? folderSession : undefined;
  const ownedResume = () => {
    // Rechecking can only confirm the owner accepted before preparation.
    if (!acceptedOwner) return;
    const current = continuity?.owner();
    if (!current || acceptedOwner.orderId !== current.orderId || acceptedOwner.sessionId !== current.sessionId) return;
    if (existing && deps.registry.get(existing.id)?.sdkSessionId !== current.sessionId) return;
    return current.sessionId;
  };
  // SDK ownership is task-specific. An unrelated task still targets the same project and
  // may only take the place of the idle entry we observed before preparation.
  const replaceIdle = existing ? undefined : folderSession;
  if (replaceIdle && !deps.registry.canReplaceIdle(replaceIdle)) {
    hooks.onRefused?.("busy");
    return "Not started: this project's current session is busy.";
  }
  const wasRunning = existing?.status === "running";
  // The order's size (ADR-0072). Only a Claude worker can be guarded (the PreToolUse hook), and a team
  // order is big by rule: those, and sizes turned off, run big with no guard — today's flow. A brief for a
  // live session is delivered into that session's run, where no guard of its own can attach: big too.
  const defaultSizes = deps.sizes ?? DEFAULT_SIZES_CFG;
  const portfolioDelivery = !customer && !replay && !sideKind && opts.todoId !== undefined &&
    storedPortfolioAssignment(deps.ledger, opts.todoId)?.delivery === true;
  const sizesCfg = portfolioDelivery ? portfolioGuardSizes(defaultSizes) : defaultSizes;
  const asked: OrderSize = opts.size ?? "big";
  const codexWorker = ownWork === "codex";
  let size: OrderSize = !sizesCfg.enabled || codexWorker || teamAgents || wasRunning ? "big" : asked;
  const verifyHub = deps.verify;
  const verifyProject = basename(folder);
  // A change-set leg (W6 §9.3): the todo carries a leg, and its verification is always `enforce`, whatever the project's mode.
  const legRow = verifyHub && replyChat !== CUSTOMER_CHAT && !replay && todoId !== undefined
    ? faults.guard("dispatch.leg", () => (deps.ledger.todoById(todoId)?.changesetLegId !== undefined ? deps.ledger.legByTodo(todoId) : undefined), { folder })
    : undefined;
  const legCs = legRow ? faults.guard("dispatch.leg", () => deps.ledger.changesetById(legRow.changesetId), { folder }) : undefined;
  const legOrder = legRow && legCs ? { row: legRow, cs: legCs } : undefined;
  // ADR-0121 (D7 a): a kind beyond code is always checked by Neo, so it verifies in enforce even where verification is off.
  const verifyMode: VerifyMode = verifyHub && replyChat !== CUSTOMER_CHAT ? (replay ? replay.verifyMode : legOrder || forcesEnforce(deps.kinds, opts.workKind, customer) ? "enforce" : verifyHub.modeFor(verifyProject)) : "off";
  const verifyOn = verifyMode !== "off";
  // Prepare the guard before accepting a launch: setup failures change the model workflow,
  // and that exact selection must pass the resume transition gate too.
  const guardOn = sizesCfg.enabled && !codexWorker;
  const sharesFolder = !!sideKind && sideKind !== "code";
  const finishOn = !!deps.commitFinish?.enabled && !sideKind && !replay;
  const needsBaseline = !wasRunning && (finishOn || (verifyOn && !!verifyHub) || (guardOn && !sharesFolder));
  // Only yield a canonical checkout while a queue claim can be revalidated.
  // Registry entries are mutable. Remember the turn and SDK identity by value.
  const queuedRead = !prepared && reservePreparation && needsBaseline && !!hooks.recheckLaunch;
  const priorTurn = folderSession?.turnStartedAt, priorSdk = folderSession?.sdkSessionId, priorProvider = folderSession?.sdkProvider;
  const recheckLaunch = (inventory = false): string | undefined => {
    if (deps.lifecycle?.draining()) {
      event("dispatch_refused", { data: { project, workClass, reason: "draining" } });
      hooks.onRefused?.("draining");
      return "Neo is reloading — dispatch refused; retry after the restart (open sessions are preserved).";
    }
    if (reservePreparation && !prepared) {
      const owner = openFolderSession();
      // Only a subsequent verified handoff can legitimately clear the old ID.
      if (owner !== folderSession || (replaceIdle && !deps.registry.canReplaceIdle(replaceIdle)) ||
          (!wasRunning && owner?.status === "running") || owner?.turnStartedAt !== priorTurn ||
          ((inventory || owner?.sdkSessionId) && (owner?.sdkSessionId !== priorSdk || owner?.sdkProvider !== priorProvider))) {
        hooks.onRefused?.("worker_transition");
        return "Not started: this project's session changed during preparation.";
      }
    }
    if (hooks.recheckLaunch) {
      const decision = faults.guard("dispatch.recheck", () => ({ hold: hooks.recheckLaunch!() }), { folder });
      if (!decision || decision.hold) {
        hooks.onRefused?.(decision?.hold?.reason ?? "worker_transition");
        return decision?.hold?.text ?? "Neo could not confirm that the task is still ready.";
      }
    }
  };
  let read: BaselineRead | undefined;
  if (!prepared && needsBaseline) {
    try {
      read = queuedRead ? await readRunBaselineAsync(folder) : readRunBaseline(laneWt?.path ?? folder);
    } catch (error) {
      faults.report("dispatch.runBaseline", error, { folder });
      read = { kind: "failed", error: "an engine fault, reported" };
    }
    if (queuedRead) {
      const hold = recheckLaunch(true);
      if (hold) return hold;
    }
  }
  let baseline: RunBaseline | undefined = read?.kind === "ok" ? read.baseline : undefined;
  let setupForced: string | undefined;
  let guard: SizeGuard | undefined;
  let planWatch: ReturnType<typeof createPlanWatch> | undefined;
  let onSizeUp = (_up: SizeUp): void => {};
  if (!prepared && !wasRunning && guardOn) {
    if (!sharesFolder && read?.kind === "failed") {
      if (size !== "big") {
        setupForced = `Neo could not read git at the start (${read.error}), so its size cannot be measured`;
        size = "big";
      }
    } else {
      guard = faults.guard("dispatch.sizeGuard", () => createSizeGuard({
        size, folder: laneWt?.path ?? folder, project: basename(folder),
        ...(sideKind ? { side: sideKind } : {}), cfg: sizesCfg,
        planPaths: (deps.plans ?? DEFAULT_PLANS_CFG).paths,
        ...(sharesFolder ? {} : { baseline }), startSha: baseline?.startSha ?? headSha(laneWt?.path ?? folder),
        planApproved: () => opts.approvedWizardPlan === true || (planWatch?.approvedHeld() ?? false),
        onUp: (up) => onSizeUp(up), now,
      }), { folder });
      if (!guard && size !== "big") {
        setupForced = "its size guard could not be made (an engine fault, reported)";
        size = "big";
      }
    }
  }
  // Workflow fallback may need Opus without granting the exceptional 1M capability.
  // A live correction keeps its current worker; explicitly sized new work is checked separately.
  const selectionSize = wasRunning ? opts.size : size;
  const selectedRunDeps = profileDeps(providerCfg, "dispatch", {
    // ADR-0121: a kind beyond code brings its model, skills, helpers and web rule; first, so the size fields below win.
    ...(kindRunDeps(deps.kinds, opts.workKind, { customer, pathSkills: providerCfg.workers.dispatch?.skills, pin: (m) => pinnedModel(providerCfg.models, m) ?? m }) ?? {}),
    ...(selectionSize ? { orderSize: selectionSize } : {}),
    ...(!(opts.size === "big" && opts.trustedSize !== false) ? { contextTokens: 200000 as const } : {}),
    ...(opts.longContext === true && !customer && !replay ? { longContext: true } : {}),
    ...(leadsCfg.planner.effortUnlessRisk && !customer ? { plannerRisk: plannerRiskAtLaunch(deps.ledger, opts, leadsCfg) } : {}),
    // Plan P2 2.1: a customer brief keeps today's waiting sentence, so it never gets the sleep-poll hint either.
    ...(customer ? { sleepPollHintAfter: 0 } : {}),
  });
  if (customer || replay || prepared || sideKind) {
    delete selectedRunDeps.codebaseMemoryBin;
    // These lineages must not regain the shared own-work default after stripping a socket.
    selectedRunDeps.codexOwnWorkDenied = true;
  }
  // Plan v2 M.1: a customer brief never gets the engine's advisor (its own settings layer stays as today).
  if (customer) { delete selectedRunDeps.advisorModel; delete selectedRunDeps.advisorMaxCalls; }
  let transitionResume: string | undefined;
  let priorHandoffMs: number | undefined, transitionHandoffMs: number | undefined;
  if (!prepared && !sideKind && !replay && ownWork !== "codex" && (!wasRunning || (opts.size !== undefined && opts.trustedSize !== false))) {
    try {
      // An earlier end-of-run handoff still owns the old SDK session. Wait before measuring
      // or starting another handoff, then reread the ID that its durable note cleared.
      const priorStart = handoffInFlight(folder) ? performance.now() : undefined;
      if (priorStart !== undefined && hooks.onPreparingHandoff) faults.guard("dispatch.handoffWait", hooks.onPreparingHandoff);
      if (await awaitHandoff(folder) === "timed-out") {
        hooks.onRefused?.("worker_transition");
        return "Not started: the previous worker handoff is still pending.";
      }
      if (priorStart !== undefined) {
        priorHandoffMs = elapsedMs(priorStart);
        const hold = recheckLaunch();
        if (hold) return hold;
      }
      const resumeEntry = existing ? deps.registry.get(existing.id) : undefined;
      transitionResume = continuity ? ownedResume() : (canResumeWith(resumeEntry?.sdkProvider, ownWork) ? resumeEntry?.sdkSessionId : undefined) || deps.ledger.lastSessionFor(folder, SUB_CHAT, ownWork) || undefined;
      if (transitionResume) {
        const sig = measureContext(folder, transitionResume, {
          windowTokensByModel: contextWindows(deps.ledger, deps.contextPolicy?.windowTokensByModel, transitionResume),
          ...(deps.spendBook ? { facts: (id: string) => deps.spendBook!.sessionFacts(id) } : {}),
          ...(opts.signals ? { transcript: opts.signals } : {}),
        });
        const previous = legacyAwareWorkerSelection(deps.ledger, transitionResume, sig.contextTokens, workerSelection(selectedRunDeps));
        if (!previous && sig.contextTokens === undefined && sig.windowKnown !== false && (sig.windowTokens ?? 0) > workerSelection(selectedRunDeps).contextTokens) {
          hooks.onRefused?.("worker_transition");
          return "Not started: legacy large context requires verified continuity.";
        }
        // `unversioned` (a working repo ignores the folder) has nothing to lose: safe, no file list (ADR-0128).
        // `unreadable` (git failed, or no repo at all: AC6) stays unsafe, fail closed.
        // The common keep case needs no synchronous repository scan. A real
        // transition and an absolute checkpoint still verify the current tree.
        const gitReadable = () => gitState(folder).kind !== "unreadable";
        // The old session is idle here (a running one waits as "active"), so no later boundary will come: a dirty
        // tree must not hold the todo for ever (eticket-v3 #1423, prod-ops #1420, 2026-11-18). Git must be readable;
        // the handoff note lists the uncommitted files for the next worker (ADR-0021 amendment).
        const transition = decideWorkerTransition({ previous, target: workerSelection(selectedRunDeps),
          measuredContextTokens: sig.contextTokens, active: wasRunning,
          safe: gitReadable, canResumeOldForHandoff: previous !== undefined });
        const recovered = transition.kind === "wait" && transition.reason === "legacy-context" &&
          !customer && !wasRunning && !previous && sig.source === "none" && sig.contextTokens === undefined &&
          deps.contextPolicy && recoverExpiredSession(folder, SUB_CHAT, transitionResume, existing, deps.contextPolicy, deps);
        // A customer order in the resume lane is never handed off: this wait does not clear by itself (ADR-0167).
        if (!recovered && transition.kind === "wait" && transition.reason === "legacy-context" && deps.ledger.customerResumeHolds(folder, SUB_CHAT)) {
          hooks.onRefused?.("customer_history");
          return transitionWaitText("legacy-context", folder, true);
        }
        if (!recovered && (transition.kind === "wait" || (transition.kind === "handoff" && !deps.contextPolicy))) {
          if (transition.kind === "wait" && transition.reason === "active" && existing) deps.registry.getControl(existing.id)?.switchProvider?.();
          hooks.onRefused?.("worker_transition");
          return transition.kind === "wait"
            ? transitionWaitText(transition.reason, folder)
            : "Not started: worker selection transition is waiting for a safe handoff.";
        }
        const checkpointDecision = transition.kind === "keep" && deps.contextPolicy
          ? decideContext(sig, deps.contextPolicy, effectiveCacheTtlMs(deps.ledger.listCacheObservations(deps.contextPolicy.cacheObsWindow ?? CACHE_OBS_WINDOW), deps.contextPolicy), { boundary: "resume" })
          : undefined;
        const absolute = checkpointDecision?.reason === "absolute-checkpoint";
        if (absolute && (wasRunning || !previous || !gitReadable())) {
          hooks.onRefused?.("worker_transition");
          return "Not started: the absolute context checkpoint is waiting for a safe continuity note.";
        }
        if (transition.kind === "handoff" || absolute) {
          if (hooks.onPreparingHandoff) faults.guard("dispatch.handoffWait", hooks.onPreparingHandoff);
          const transferStart = performance.now();
          const previousOrder = continuity && acceptedOwner ? deps.ledger.orderById(acceptedOwner.orderId) : undefined;
          const target: SessionInfo = existing ? { ...existing, ...(previousOrder ? {order:previousOrder} : {}), sdkSessionId: transitionResume }
            : { id: "", name: basename(folder), sdkSessionId: transitionResume, status: "idle", startedAt: now(), lastActivityAt: now(),
              order: previousOrder ?? { id: "", source: "neo", folder, task: "", chatId: replyChat, createdAt: now() } };
          const handoffDeps = {
            registry: deps.registry, ledger: deps.ledger, requireContinuity: true, allowUncommitted: true,
            dispatchOrderId: continuity ? acceptedOwner?.orderId : undefined,
            decision: transition.kind === "handoff" ? { verdict: "handoff" as const, band: "healthy" as const, reason: transition.reason } : checkpointDecision,
            // Labelled like every other handoff; the order is not recorded yet, so no orderId.
            runDeps: profileDeps(providerCfg, "handoff", { ...handoffGuardBase(workClass, customer, providerCfg), spend: { labels: { source: customer ? "ingress" : "handoff", workClass, folder, project, ...(todoId !== undefined ? { todoId } : {}) } } }), boundary: "resume" as const,
          };
          // The same fat session already failed to write its note too often: do not resume it again (each try is a
          // full-context call). Neo writes the note itself and hands off, so the queue never waits for a person
          // (D9, operator 2026-11-19; prod-ops #1435 waited 13 hours on `todo retry`).
          const failed = handoffFailureBlock(deps.ledger, folder, transitionResume, deps.contextPolicy!, now());
          if (failed.blocked) {
            const done = engineWrittenHandoff(target, deps.contextPolicy!, handoffDeps, failed.failures);
            event("handoff_engine_note", { folder, data: { project, ...(todoId !== undefined ? { todoId } : {}), sessionId: transitionResume, failures: failed.failures, done } });
            console.log(`  handoff   -> ${done ? "engine-written note" : "engine note FAILED"} in ${folder} after ${failed.failures} failed worker notes (session ${transitionResume.slice(0, 8)})`);
            if (!done) {
              hooks.onRefused?.("worker_transition");
              return `Not started: the project's earlier large session could not write its handoff note ${failed.failures} times, and Neo could not write one either (git or the notes folder could not be read). It tries again after ${Math.round(failed.windowMs / 60_000)} minutes, or at once when you run \`todo retry\` on this todo.`;
            }
          } else {
            await (opts.handoff ?? runHandoff)(target, deps.contextPolicy!, handoffDeps);
          }
          // The handoff turn can settle just before its tracked folder hold.
          // Rechecking placement against our own hold would defer a ready job.
          if (handoffInFlight(folder) && await awaitHandoff(folder) === "timed-out") {
            hooks.onRefused?.("worker_transition");
            return "Not started: the previous worker handoff is still pending.";
          }
          transitionHandoffMs = elapsedMs(transferStart);
          const remains = continuity ? ownedResume() : existing ? deps.registry.get(existing.id)?.sdkSessionId : deps.ledger.lastSessionFor(folder, SUB_CHAT, ownWork);
          const pending = deps.ledger.pendingHandoff(folder);
          if (remains || !pending || (continuity && !continuity.ownsHandoff(pending))) {
            hooks.onRefused?.("worker_transition");
            return "Not started: worker transition has not obtained a verified continuity note.";
          }
        }
      }
    } catch {
      hooks.onRefused?.("worker_transition");
      return "Not started: worker transition could not be checked safely.";
    }
  }
  // A controlled reload may have begun while the warm handoff was being awaited.
  const launchHold = recheckLaunch();
  if (launchHold) return launchHold;
  // A replay is never the recorded todo: its order must not join that todo's orders, base or history.
  /** The start line's size tag: only when the caller sized the order, so an unsized dispatch reads as before. */
  const startTag = opts.size ? ` ${sizeTag({ size })}` : "";
  /** A smaller order goes out big (fail closed): the event, and the queue records it. Called only once the
   *  brief is accepted, so a refused dispatch never changes its todo's size. */
  const forceBig = (why: string, name: string): void => {
    event("size_forced", { orderId, folder, data: { project: name, from: asked, to: "big", why } });
    faults.guard("dispatch.onSizeForced", () => hooks.onSizeForced?.(why), { folder });
  };
  const forcedWhy = setupForced ?? (
    asked === "big" || size !== "big"
      ? undefined
      : wasRunning
        ? "delivered into a live session, where no size guard can attach"
        : !sizesCfg.enabled
          ? "sizes are off"
          : codexWorker
            ? "the worker SDK is Codex"
            : "a team order");
  // A customer run's shell commands run in the OS sandbox (ADR-0093): `code` writes only its worktree and the git
  // directories its own branch needs; every other kind writes only a scratch dir of its own and never the project.
  let customerScratch: string | undefined;
  const cleanScratch = (): void => {
    if (customerScratch) rmSync(customerScratch, { recursive: true, force: true });
    customerScratch = undefined;
  };
  const sandboxFor = (): Record<string, unknown> | undefined => {
    if (!customer && autonomousSandboxed && deps.sandbox) {
      // ADR-0117: the run folder (a worktree with the git directories its branch needs) plus scratch; reads stay open.
      if (laneWt && !replay?.sealed) {
        // Fails closed: git that cannot name the directories leaves only the worktree writable (commits then fail).
        const git = runGitWritePaths(laneWt) ?? [];
        return autonomousSandbox({ cwd: laneWt.path, writable: [laneWt.path, ...git], cfg: deps.sandbox });
      }
      const cwd = laneWt?.path ?? folder;
      return autonomousSandbox({ cwd, writable: [cwd], cfg: deps.sandbox });
    }
    if (!customer) return undefined;
    if (laneWt) {
      const git = laneGitWritePaths(laneWt);
      if (!git) throw new Error("cannot find the git directories of the customer worktree");
      return customerSandbox({ cwd: laneWt.path, writable: [laneWt.path, ...git], home: homedir() });
    }
    customerScratch ??= mkdtempSync(join(tmpdir(), "neo-customer-"));
    return customerSandbox({ cwd: folder, writable: [customerScratch], denyWrite: [folder], home: homedir() });
  };
  // A replay's worker meets the code-lane rules (ADR-0057): no ref moves, no branch delete, no stash, no container lifecycle,
  // and no write in the main folder, whose repository its worktree shares. It is not a lane session in the registry.
  // A sealed replay also carries its fence: the live project folder (and the like) is denied to every tool (ADR-0114 §7).
  const replayLane: SessionLane | undefined = replay ? { kind: "code", projectFolder: folder, ...(replay.sealed ? { sealed: [...replay.sealed.fence] } : {}) } : undefined;
  const sessionLane = sideKind
    ? {
        kind: sideKind, projectFolder: folder, ...(opts.lane?.todoId !== undefined ? { todoId: opts.lane.todoId } : {}), ...(customer ? { customer: true as const } : {}),
        ...(sideKind === "pr" && opts.lane?.pr ? { pr: { branch: opts.lane.pr.branch, remote: opts.lane.pr.remote, linkId: opts.lane.pr.linkId } } : {}),
      }
    : undefined;

  // Build + record the order with its BASE task (project-docs preamble only). This happens BEFORE the busy-guard
  // check below (existing && wasRunning can still refuse this dispatch with an early return), so a refused
  // dispatch still leaves a plain intent record in the ledger. The notes block and the tools hint are injected
  // later, INSIDE the background continuation, once the resume id that will actually be used for this run is
  // settled (see the comment down there), so a resumed sub-session never gets a block stacked mid-conversation.
  const laneTask = sideKind ? `${customer ? customerPreamble(sideKind, project, laneWt) : lanePreamble(sideKind, project, laneWt && sideKind === "pr" && opts.lane?.pr ? { ...laneWt, remote: opts.lane.pr.remote } : laneWt)}\n\n${task}` : task;
  const workerTask = teamAgents ? teamLeadPreamble(laneTask) : laneTask;
  // The brief carrier (W4 §5.3, ADR-0091), read ONCE here. A brief delivered into a live session keeps the rules in the
  // brief: that session's system prompt is already fixed. The parts of the brief are collected here and assembled again
  // at each moment the ledger records the order, so the record equals what the worker gets.
  const briefsCfg = deps.briefs ?? BRIEFS_DEFAULTS;
  // A customer brief never takes the carrier change (spec §13.1): its rules stay in the brief, as they always were.
  const carrier = wasRunning || customer ? "brief" : briefsCfg.carrier;
  const briefProvider = ownWork === "codex" ? "codex" : "claude";
  // Plan P2: the rule variants config switches on, read once with the carrier. A customer brief keeps today's text.
  const ruleOpts: RuleOpts = {
    ...(searcherOn(providerCfg, "dispatch", briefProvider) ? { searcher: true } : {}),
    ...(!customer && briefsCfg.waitRule === "per-provider" ? { wait: briefProvider } : {}),
    // ADR-0126 C/D: Claude own-work briefs only; Codex and customer briefs keep today's text.
    ...(!customer && briefProvider === "claude" && briefsCfg.rules === "lean" ? { rules: "lean" as const } : {}),
    ...(!customer && briefProvider === "claude" && briefsCfg.finalReview === false ? { finalReview: false as const } : {}),
  };
  /** The parts of the brief. The size is the order's; `runBig` swaps it (and so only the workflow part) if the guard cannot be made (fail closed). */
  const parts: BriefParts = { size, task: workerTask };
  if (!customer && !replay && !wasRunning) {
    const recovery = faults.guard("dispatch.recovery", () => previousRecovery(deps.ledger, folder, now(), continuity?.ownsOrder), { folder });
    if (recovery) parts.recovery = recovery;
  }
  let systemAppend: string | undefined;
  const order: Order = {
    id: orderId,
    source: "neo",
    folder: prepared?.path ?? laneWt?.path ?? folder,
    task: "",
    chatId: customer ? CUSTOMER_CHAT : replay ? REPLAY_CHAT : sideKind ? SIDE_CHAT : SUB_CHAT,
    createdAt: now(),
  };
  /** Assemble the parts into the order's task (and the system append, on the `system` carrier on Claude). */
  const assemble = (): void => {
    const a = assembleBrief(parts, carrier, briefProvider, ruleOpts);
    order.task = a.prompt;
    systemAppend = a.systemAppend;
  };
  assemble();
  if (prepared) for (const key of ['id','source','folder','chatId','createdAt'] as const) Object.defineProperty(order,key,{writable:false,configurable:false});
  const recordDispatchOrder = () => deps.ledger.recordOrder(prepared ? {...order,folder} : order, {cause,parentOrderId:opts.parentOrderId});
  let privateAttempt: BoundWorkspaceAttempt | undefined;
  let privateRuntime: MainWorkspaceRuntime | undefined;
  let pendingObservation: Promise<unknown> | undefined;
  let privateContext: Readonly<MainWorkspaceWatchContext> | undefined;
  let privateEnded = false;
  let endDelivered = false;
  let privateConsumerFailed = false;
  let liveRun: ReturnType<typeof startOrder> | undefined;
  let sdkSettled = false;
  let abortVerification = (): void => {};
  let stoppingRun: Promise<void> | undefined;
  // The stop that was asked for (ADR-0167). Dispatch keeps it itself: a wedged run may never report it.
  let keptStop: RunStop | undefined;
  let endStoppedRun = (): void => {};
  const stopLiveRun = (stop?: RunStop): Promise<void> => {
    keptStop = strongerStop(keptStop, stop);
    if (!liveRun) return Promise.resolve();
    stoppingRun ??= (async () => {
      abortVerification();
      // Signal facade/helper cancellation before interrupting the SDK. Its final instruction
      // observer can itself be waiting for those operations, so settle both concurrently.
      const draining = privateRuntime?.drain('abort');
      let interrupted: Promise<unknown> = Promise.resolve();
      if (!sdkSettled) {
        try {interrupted = Promise.resolve(liveRun!.interrupt(keptStop));}
        catch (error) {interrupted = Promise.reject(error);}
      }
      // A wedged worker may never settle `done` after an interrupt (that is exactly the stall case), so
      // the wait is bounded by the wrap-up grace window; an abort must always reach its own bookkeeping.
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((res) => { giveUp = setTimeout(res, deps.dispatchGraceMs ?? DISPATCH_GRACE_MS_DEFAULT); });
      try { await Promise.race([Promise.allSettled([interrupted,liveRun!.done,draining]), bound]); }
      finally { clearTimeout(giveUp); }
    })();
    // The operator's stop ends the dispatch even when the run never settles (a reload may have cut it first).
    // So does a stall stop asked for from outside (the hung holder rule); the own stall limit ends itself.
    if (stop && keptStop && (keptStop.by.kind === "operator" || keptStop.code === "stall")) void stoppingRun.then(endStoppedRun, endStoppedRun);
    return stoppingRun;
  };
  const associateTodo = (id: number): void => {
    const todo = deps.ledger.todoById(id);
    if (!todo || todo.folder !== folder || (todo.status !== 'queued' && todo.status !== 'retry')) throw Error('todo is no longer available for dispatch');
    deps.ledger.updateTodo(id,{orderId:order.id,status:'running',startedAt:now(),retryAt:null});
    const bound = deps.ledger.todoById(id);
    if (bound?.orderId !== order.id || bound.status !== 'running') throw Error('todo association was not recorded');
  };

  if (prepared) {
    privateAttempt = {todoId:prepared.currentTodoId,orderId:order.id,workspace:{rootTodoId:prepared.rootTodoId,currentTodoId:prepared.currentTodoId,generation:prepared.generation}};
    try {
      deps.ledger.transaction(() => {
        recordDispatchOrder();
        deps.ledger.setOrderStart(order.id,{todoId:prepared.currentTodoId});
        associateTodo(prepared.currentTodoId);
        if (!deps.ledger.setMainWorkspace(prepared,'reserved',{state:'running',orderId:order.id,updatedAt:now()})
          || !deps.ledger.requireTodoFinalization(privateAttempt!,now())) throw Error('private binding refused');
      });
    } catch {
      hooks.onRefused?.('main_workspace_binding');
      return 'Not started: private workspace binding could not be recorded.';
    }
  }
  const dispatchAttempt: TodoAttempt | undefined = privateAttempt ?? (!wasRunning && !replay && todoId !== undefined && hooks.onFinalized ? {todoId,orderId:order.id} : undefined);
  const sampleMainWorktree = !prepared && !customer && !replay && (deps.historyCfg?.runCommits ?? RUN_COMMITS_DEFAULTS).enabled;
  const startObservation = prepared ? undefined : recordStartedOrder(deps.ledger, order, { cause, parentOrderId: opts.parentOrderId }, todoId, sampleMainWorktree);
  // A failed private launch may have no runtime yet. It still cannot use the host checkout.
  const readPrivateHead = prepared ? () => privateRuntime?.commitFinishGit.head(order.folder) : undefined;
  // Run commits (W7 spec §8.1): contained inside; marked at the run's end below. Customer lanes keep out of the operator's history.
  let runCommits = prepared || customer || replay ? undefined : faults.guard("dispatch.runCommits", () => createRunCommitsRecorder(deps.ledger, runCommitsEnv(deps.historyCfg, basename(folder)), { orderId: order.id, folder: order.folder, observed: startObservation, ...(todoId !== undefined ? { todoId } : {}) }), { folder });
  // Verified done (WCCA W1, spec §2 and §6.1): the mode is read ONCE, here, and recorded on the order, so a config
  // change during the run never changes it. No hub (the customer/ingress path strips it) or a customer chat → off.
  /** Released once the todo queue has heard the end: an observe-mode verification starts only then. */
  let releaseObserve: () => void = () => {};
  const observeGate = new Promise<void>((res) => (releaseObserve = res));
  let privateFinalization: Promise<void> | undefined;
  const settleAttempt = (result: FinalizationResult, consumer?: Promise<unknown>): Promise<void> => {
    if (!dispatchAttempt) return Promise.resolve();
    return privateFinalization ??= (async () => {
      let final = result;
      try { await (consumer ?? pendingObservation); await runCommits?.mark(cause); await runCommits?.drain(); } catch { final='unavailable'; }
      if (privateConsumerFailed) final='unavailable';
      await runCommits?.dispose();
      try {
        if (!deps.ledger.finalizeTodoAttempt(dispatchAttempt,final,now())) {
          // Recovery may have finalized an ended run first. A canonical attempt (no private workspace) still tells the
          // queue, so its claim is released and the queue pumps; a private one settles through its recorded path (#1427).
          const recorded = privateAttempt ? undefined : deps.ledger.readTodoAttemptFinalization(dispatchAttempt);
          if (recorded === undefined) return;
          final = recorded;
        }
        try {await hooks.onFinalized!(dispatchAttempt,final);} catch(error) {faults.report('dispatch.onFinalized',error,{folder,orderId:order.id});} }
      finally { await privateRuntime?.dispose(); }
    })();
  };
  const privateSourceFacts = (): Pick<TodoEnd,'attempt'|'workspaceSource'|'workspace'> => {
    if (!privateAttempt) return dispatchAttempt ? {attempt:dispatchAttempt} : {};
    let facts: {headSha?:string;dirty?:string[]} = {};
    try {if(privateRuntime)facts={headSha:privateRuntime.commitFinishGit.head(order.folder),dirty:privateRuntime.commitFinishGit.status(order.folder)};}
    catch {privateConsumerFailed=true;}
    return {attempt:privateAttempt,workspaceSource:{kind:'running',attempt:privateAttempt},workspace:{attempt:privateAttempt,...facts}};
  };
  const deliverEnd = async (end: TodoEnd): Promise<void> => {
    if (endDelivered) return;
    if (dispatchAttempt && deps.ledger.todoById(dispatchAttempt.todoId)?.orderId !== order.id) throw Error('dispatch end no longer owns todo');
    if (privateAttempt) {
      if (privateEnded) return;
      if (!deps.ledger.setMainWorkspace(privateAttempt,'running',{state:'finalizing',updatedAt:now()})) throw Error('private end no longer owns attempt');
      privateEnded=true;
    }
    endDelivered=true;
    try { await hooks.onEnd?.({...end,...privateSourceFacts()}); } catch (error) { if (dispatchAttempt) privateConsumerFailed=true;throw error; }
  };
  // A project's first sight: trusted by default when `trustNewProjects` is on (the customer path
  // passes denyAllTrust, whose noteProject never trusts).
  noteProjectStart(deps, prepared ? {...order,folder} : order);
  // Do not retire a resumable project until the new attempt has durable ownership.
  if (dispatchAttempt && !prepared) {
    try {
      deps.ledger.transaction(() => {
        associateTodo(dispatchAttempt.todoId);
        if (!deps.ledger.requireTodoFinalization(dispatchAttempt, now())) throw Error("order finalization unavailable");
      });
    } catch {
      hooks.onRefused?.("order_finalization");
      return "Not started: order finalization could not be recorded.";
    }
  }
  let registrationError: unknown;
  let registrationFailed=false;
  const session = existing ?? (() => {
    try {
      return deps.registry.add(order, now(), {
        mainWorkspace: prepared && { ...prepared, env: {} },
        lane: sessionLane,
        replaceIdle,
      });
    }
    catch(error) {if(!privateAttempt)throw error;registrationFailed=true;registrationError=error;return {id:order.id,name:`${basename(folder)}-todo-${prepared!.rootTodoId}`,order,status:'running',sdkSessionId:'',startedAt:now(),lastActivityAt:now()} as SessionInfo;}
  })();
  // A customer session is marked customer-driven at birth (registry.add, ADR-0093): the operator's
  // own tools (project_message, ADR-0061) never speak into it, and no operator session is ever marked.
  const name = session.name;
  // The cause a line of this run is filed under: the newest brief delivered into the session (a
  // later brief pushed into it brings its own), else this dispatch's own.
  const liveCause = (): Cause | undefined => deps.registry.causeOf(session.id) ?? cause;
  /** A line about this dispatch. With a cause it is filed in the trace under it, as `kind`; without
   *  one the call is exactly what it was before. */
  const say = (text: string, priority?: Priority, meta?: { kind?: MessageKind; cause?: Cause }) =>
    meta?.cause
      ? deps.reply(replyChat, text, name, priority, { cause: meta.cause, folder, ...(meta.kind ? { kind: meta.kind } : {}) })
      : deps.reply(replyChat, text, name, priority);
  // Enqueue the notice before starting work. Transport delivery owns no launch or admission lock.
  const acknowledge = (text: string) =>
    faults.contain("dispatch.ack", () => say(text, undefined, { kind: "ack", cause }), { folder, orderId: order.id });
  // Reuse guard. A folder's session runs ONE turn at a time, so a second concurrent run must never
  // stack onto it. But "reuse" is NOT the same as "busy": a live session's registry status stays
  // "running" for its WHOLE lifetime (it flips back to "idle" only when the whole run ends), so
  // status alone can't tell a worker mid-turn from one sitting idle between turns. The real signal
  // is the control's active() — a turn genuinely in flight right now:
  //   • idle (no turn in flight) → deliver the brief NOW into the warm session; its input channel
  //     pulls it immediately, exactly like a fresh dispatch, so a free project is never parked
  //     behind a false "busy".
  //   • mid-turn → QUEUE behind the in-flight turn (like an operator's reply); the channel flushes
  //     it the moment that turn yields.
  //   • "running" but NO live control to accept a follow-up (a stale mark, e.g. control lost on a
  //     reload) → refuse rather than enqueue into the void or start a second concurrent run.
  if (existing && wasRunning) {
    const control = deps.registry.getControl(existing.id);
    // The SAME authoritative signal the operator's status line reads — state, both clocks, queue —
    // so a busy/queued reply can never disagree with what `sessions` says about the same project.
    const status = describeSession(deps.registry, existing, now(), deps.liveness);
    const state = stateOf(deps.registry, existing, now(), deps.liveness);
    // A control whose channel was already closed (the run is settling and about to end) would drop
    // the brief without a word — the 2026-10-04 lost-brief bug. Refuse it out loud instead.
    if (control?.followUp && control.closed?.() === true) {
      event("dispatch_refused", { orderId: order.id, folder, data: { project: name, workClass, reason: "closing", state } });
      hooks.onRefused?.("closing");
      return (
        `${name} is finishing its current run (its session is closing) — I did NOT queue this brief, so ` +
        `nothing was lost. Retry in a moment; it will start a fresh run once the current one has ended.`
      );
    }
    // A worker held at a big plan (ADR-0036) denies every tool but reads until the operator acts, so a
    // brief pushed into it could only be answered with STOP — and would read as delivered (ADR-0052).
    const heldAt = control?.held?.();
    if (control?.followUp && heldAt !== undefined) {
      event("dispatch_refused", { orderId: order.id, folder, data: { project: name, workClass, reason: "plan_held", plan: heldAt } });
      hooks.onRefused?.("plan_held");
      return (
        `${name} is held at its big plan ${heldAt} until the operator taps Approve & build (or Changes / Cancel plan) — ` +
        `I did NOT deliver this brief, because the worker could not act on it. Through the todo queue it waits ` +
        `and starts by itself once the hold lifts.`
      );
    }
    // A session's instruction-file guard is fixed when its run starts (ADR-0094), so a brief is delivered only
    // into a session whose guard is the one this brief needs: an autonomous brief never runs unguarded in the
    // operator's session, and an operator's brief never gets approval cards from an engine-started one. The
    // todo queue keeps the brief and retries when the session has ended (a fresh run gets the right guard).
    const briefGuard = guardKey(instructionGuardFor({ path: "dispatch", workClass, customer }, providerCfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG));
    const sessionGuard = control ? (dispatchRuns.get(control) ?? "none") : "none";
    if (control?.followUp && briefGuard !== sessionGuard) {
      event("dispatch_refused", { orderId: order.id, folder, data: { project: name, workClass, reason: "guard_mismatch", brief: briefGuard, session: sessionGuard } });
      hooks.onRefused?.("guard_mismatch");
      return (
        `${name} has a session open whose instruction-file guard (${sessionGuard}) differs from this brief's (${briefGuard}) — ` +
        `I did NOT deliver this brief, so it never runs under the wrong guard. Through the todo queue it waits and starts ` +
        `by itself, with the right guard, once that session has ended.`
      );
    }
    if (control?.followUp) {
      const turnActive = control.active?.() === true; // the REAL "a turn is being processed" signal
      // What the dispatcher will hear back: a dispatch-owned run reports progress + its result; an
      // operator-opened session streams to the operator only.
      const reportBack = dispatchRuns.has(control)
        ? `its output streams to the operator as ${name}, and you get progress digests and the result when that run ends.`
        : `its output streams to the operator as ${name}. It is a session the operator opened, so its result is NOT ` +
          `sent back to you automatically — check it with \`sessions\` or ask the operator.`;
      // The brief carries its cause into the session, so the turn that runs it is filed under it.
      // After the turn, never mid-turn: an engine brief must not steer the operator's in-flight work.
      // Notes from main and answers held for this session go in front of it (ADR-0050 §4).
      const send = () => {
        const brief = withLiveNotes(deps, existing.id, folder, order.task, now());
        if (cause) control.followUp(brief, "after-turn", cause);
        else control.followUp(brief, "after-turn");
      };
      try {
        const hold = soloDeliveryHold(existing, workClass, control, requestedOwnWork);
        if (hold) throw new SoloHold(hold);
        if (soloEnabled()) deps.ledger.transaction(send);
        else send();
      } catch (error) {
        if (!(error instanceof SoloHold)) throw error;
        event("dispatch_refused", { orderId: order.id, folder, data: { project: name, workClass, reason: "budget" } });
        hooks.onRefused?.("budget");
        return error.message;
      }
      if (forcedWhy) forceBig(forcedWhy, name);
      hooks.onLaunched?.(order.id, "delivered", existing.id);
      deps.registry.touch(existing.id, now());
      // A brief arriving answers (or supersedes) a raised DECISION; a pending approval is left
      // alone, since that one is still suspending the worker mid-tool.
      clearDecisionBlock(deps.registry, existing.id);
      const approval = existing.blockedOn?.kind === "approval";
      if (turnActive || approval) {
        event("dispatch_queued", { orderId: order.id, folder, data: { project: name, workClass, ...(approval ? { held: "approval" } : {}) } });
        if (approval) {
          acknowledge(`→ queued for ${name}. ${APPROVAL_WAIT}\n${task}`);
          return `Queued behind the current turn in ${name}. ${APPROVAL_WAIT}`;
        }
        acknowledge(`→ queued for ${name} (busy): ${task}`);
        return (
          `${name} is ${state} — I queued this brief behind its current turn (${status}). It runs when the ` +
          `current work yields; ${reportBack} Unless that state is ` +
          `"wedged" this is NORMAL and needs nothing from you` +
          (state === "awaiting-operator" ? " EXCEPT the operator's answer to the question it raised." : ".")
        );
      }
      // Alive but IDLE between turns: the follow-up is pulled and run immediately.
      event("dispatch_delivered", { orderId: order.id, folder, data: { project: name, workClass, reuse: "idle" } });
      acknowledge(`→ dispatching to ${name}${startTag}: ${task}`);
      return (
        `dispatched to ${name} — it was idle, so this runs now; ${reportBack}`
      );
    }
    // No live handle. Usually NOT a fault: the previous dispatch marked the session running and is
    // still preparing it (ensureIndexed on a big repo takes minutes) — `stateOf` calls that
    // `starting`. Say which it is instead of implying the project is broken.
    event("dispatch_refused", { orderId: order.id, folder, data: { project: name, workClass, reason: "stale_running_no_control", state } });
    hooks.onRefused?.("stale_running_no_control");
    return (
      `${name} is ${state} — ${status} — and has no live handle to queue behind yet` +
      (state === "starting"
        ? " (the engine is still preparing it: indexing + context gate)"
        : state === "awaiting-operator"
          ? " (it is waiting on the operator's answer)"
          : " (it may be mid-reload)") +
      `. I did NOT start a second run; retry shortly and it will deliver once the session settles.`
    );
  }
  if (existing) {
    deps.registry.setStatus(existing.id, "running", now());
    deps.registry.touch(existing.id, now());
  }
  // The entry is marked running here but its worker is attached only at the end of the background
  // continuation below, after ensureIndexed + the context gate. Label that gap so the gap explains
  // itself in `sessions`/`/list` instead of showing as an unexplained handle-less "running".
  deps.registry.noteActivity(session.id, PREPARING_LABEL, now());
  // The run's first input carries this dispatch's cause: its thread reads as active work until the
  // run ends (spec §5), and later briefs delivered into the run bring their own.
  if (cause) deps.registry.setCause(session.id, cause);
  if (forcedWhy) forceBig(forcedWhy, name);
  let launchHookError: unknown;
  let launchHookFailed=false;
  deps.registry.noteRun(session.id, { orderId: order.id, ...(todoId !== undefined ? { todoId } : {}) });
  try { hooks.onLaunched?.(order.id, "run", session.id); } catch(error) { if (!dispatchAttempt) throw error;launchHookFailed=true;launchHookError=error; }
  refreshThread(deps, cause?.threadId);
  if (!hooks.quietStart) acknowledge(`→ dispatching to ${name}${startTag}: ${task}`);

  // Only ever resume an id this worker SDK minted — a Codex thread id fed to Claude (or vice
  // versa) is rejected outright, and before the ownership check that read as an API failure.
  const worker = ownWork;
  // A `pr` lane may fork the PR owner's session (ADR-0097 §5.4): a side copy, only an id this worker SDK minted.
  const forkResume = sideKind === "pr" && opts.forkFrom && canResumeWith(opts.forkFrom.provider, worker) ? opts.forkFrom.sessionId : undefined;
  const resume = prepared ? undefined : sideKind || replay
    ? forkResume // any other side lane always starts fresh — never the main session's context
    : continuity ? ownedResume() : (canResumeWith(existing?.sdkProvider, worker) ? existing?.sdkSessionId : undefined) ||
      deps.ledger.lastSessionFor(folder, SUB_CHAT, worker) ||
      undefined;
  /** What this order's runs are booked as (spec §4.5): a dispatch, team, side lane or company-dispatch run, and the handoff run it starts. */
  const spendLabels = (source: "dispatch" | "handoff"): SpendLabels => ({
    source: customer ? "ingress" : replay ? "replay" : source, workClass, folder, project: name, orderId: order.id, ...(todoId !== undefined ? { todoId } : {}),
    ...(replay?.runId !== undefined ? { replayRunId: replay.runId } : {}),
  });
  const start = opts.start ?? startOrder;
  // No wall-clock limit (ADR-0007): some tasks take hours. Only true silence (the stall limit) aborts.
  const stallMs = deps.dispatchStallMs ?? DISPATCH_STALL_MS_DEFAULT;
  const progressMs = deps.dispatchProgressMs ?? DISPATCH_PROGRESS_MS_DEFAULT;
  const readCommit = opts.lastCommit ?? lastCommitIn;
  // The HEAD this run starts from: at its end, plan files changed since then are sent (ADR-0019).
  let planStart = !prepared && deps.postPlan ? headSha(folder) : undefined;
  const dispatcher = customer ? NO_DISPATCHER : (deps.dispatcher ?? liveCompanyLink(deps.registry, deps.lifecycle));
  // The result is durable before this call. Begin delivery synchronously but do not
  // keep a task's slot until a different worker has resumed or a chat server replies.
  const flushReports = () => {
    if (!customer && !replay) faults.contain("dispatch.flush", () => flushDispatcherInbox(deps.ledger, dispatcher, now()), { orderId: order.id });
  };
  const graceMs = deps.dispatchGraceMs ?? DISPATCH_GRACE_MS_DEFAULT;
  const retryLadder = deps.apiRetryLadderMs && deps.apiRetryLadderMs.length > 0 ? deps.apiRetryLadderMs : [...API_RETRY_DELAYS_MS];
  const maxRetries = retryLadder.length;

  // Background continuation: supervised await, then bookkeeping + report-back. NEVER awaited here —
  // the company's turn ends immediately (operator requirement: the main agent is always free).
  // The context-policy gate + start(...) + attachControl also live in here (not before it) so
  // the gate's occasional real await (the "handoff" verdict runs a bounded worker turn) never
  // delays the string this function returns to the calling company session.
  void (async () => {
    if (launchHookFailed || registrationFailed) throw launchHookFailed ? launchHookError : registrationError;
    /** The gate's reading (ADR-0090): the journal's facts first, then the transcript (the test seam `opts.signals`). */
    const measureGate = (sid: string, p: ContextPolicyCfg) =>
      measureContext(folder, sid, {
        windowTokensByModel: contextWindows(deps.ledger, p.windowTokensByModel, sid),
        ...(deps.spendBook ? { facts: (id: string) => deps.spendBook!.sessionFacts(id) } : {}),
        ...(opts.signals ? { transcript: opts.signals } : {}),
      });
    // A side lane is a short, single brief: no context gate, checkpoint or end-of-run handoff.
    const policy = prepared || sideKind || replay ? undefined : deps.contextPolicy;
    const notify = (t: string, pr?: "alert") => void say(t, pr, { cause: liveCause() });
    // Never measure (or resume) a folder another gate is handing off — e.g. the previous dispatch's
    // end-of-run handoff. Its resume id is read again AFTER the wait: the handoff clears it.
    let gatedResume = resume;
    // Index using the SDK accepted with this order. Later SDK selections apply to later orders.
    let indexWaitMs = 0, contextGateMs = 0, contextPackMs = 0;
    let indexingPrefix: string | undefined;
    if (deps.codebaseMemory && !prepared && !sideKind && !replay) {
      let index: IndexResult = {};
      // Prepare only an index the accepted worker can query. Missing capability keeps the file fallback.
      if (worker !== "codex" || codexCodebaseMemory(order, selectedRunDeps)) {
        const indexStart = performance.now();
        try {
          index = await deps.codebaseMemory.ensureIndexed(folder, () =>
            faults.contain("dispatch.indexNotice", () => say(`indexing ${name} into codebase-memory…`, undefined, { cause: liveCause() })),
          );
        } catch {
          // Indexing remains best-effort.
        }
        indexWaitMs = elapsedMs(indexStart);
      }
      indexingPrefix = codebaseMemoryLine(index);
    }
    const gateStart = performance.now();
    if (gatedResume && (policy || continuity)) {
      // A handoff that outlived its hold may still own the session: start fresh, touch nothing.
      const waited = await awaitHandoff(folder);
      const current = continuity ? ownedResume() :
        (canResumeWith(session.sdkProvider, worker) ? deps.registry.get(session.id)?.sdkSessionId : undefined) ||
        deps.ledger.lastSessionFor(folder, SUB_CHAT, worker) ||
        undefined;
      gatedResume = waited === "timed-out" ? undefined : current;
    }
    if (gatedResume && policy) {
      try {
        const sig = measureGate(gatedResume, policy);
        const ttlMs = effectiveCacheTtlMs(deps.ledger.listCacheObservations(policy.cacheObsWindow ?? CACHE_OBS_WINDOW), policy);
        // Absolute resume checkpoints were decided before onLaunched for this frozen query.
        // Facts becoming available during indexing are governed at its next safe live boundary.
        const decision = decideContext(sig, { ...policy, checkpointTokens: 0 }, ttlMs, { boundary: "resume" });
        const deferred = decision.verdict !== "keep" && handoffDeferred(folder, decision, { ledger: deps.ledger, boundary: "resume", occupancy: sig.occupancy, sessionId: gatedResume });
        if (deferred) {
          // uncommitted work: keep resuming (ADR-0021)
        } else if (decision.verdict === "clear") {
          deps.ledger.clearSessionsFor(folder);
          deps.ledger.recordContextEvent(folder, "clear", sig.occupancy, undefined, { reason: decision.reason, boundary: "resume", sessionId: gatedResume });
          notify(describeContextReset("clear", sig.occupancy, policy, decision.reason, "resume"), "alert");
          gatedResume = undefined;
        } else if (decision.verdict === "handoff") {
          const handoff = opts.handoff ?? runHandoff;
          const target: SessionInfo = { ...session, sdkSessionId: gatedResume };
          await handoff(target, policy, {
            registry: deps.registry,
            ledger: deps.ledger,
            dispatchOrderId: continuity ? acceptedOwner?.orderId : undefined,
            runDeps: profileDeps(providerCfg, "handoff", { ...handoffGuardBase(workClass, customer, providerCfg), spend: { labels: spendLabels("handoff") } }),
            decision,
            boundary: "resume",
            notify,
          });
          gatedResume = undefined;
        }
        // "keep" leaves gatedResume unchanged.
      } catch {
        // Historical ratio observations retain their fail-open contract; absolute preflight already accepted this selection.
      }
    }
    // A cold SDK launch in an already registered same-task slot must expose no earlier SDK ID.
    if (!gatedResume && continuity && existing && deps.registry.get(existing.id)?.currentRun?.orderId === order.id) {
      deps.registry.setSdkSessionId(existing.id, "");
    }
    contextGateMs = elapsedMs(gateStart);

    // Fresh start only: the resume id that will actually be used for this run is settled (gatedResume ===
    // undefined), which covers a plain fresh dispatch and a resume the context-policy gate just above cleared or
    // handed off. Never onto a resume that is being KEPT: a block prepended to a live conversation on every repeat
    // dispatch would stack a fresh copy each time.
    // A resumed Codex thread already holds the rules block in its history (spec §5.3): its input is the body only.
    // Only a thread a system-mode dispatch started (or one that was given the block before, at this rules hash) holds the rules;
    // any other resumed thread gets the block once, at the head of this input, and is recorded below as holding it.
    if (worker === "codex" && gatedResume !== undefined && carrier === "system" && codexThreadHoldsRules(deps.ledger, gatedResume, ruleOpts)) {
      parts.resumedCodexThread = true;
    }
    if (gatedResume === undefined) {
      // The notes block (ADR-0043): the target's open notes and the state of the ones it sent, on a
      // genuine fresh start only — like the snapshot. No deps.notes (ingress) → none.
      const notesBlock = deps.notes && !sideKind && !replay ? faults.guard("dispatch.notesBlock", () => deps.notes!.block(name, now(), folder), { project: name }) : undefined;
      if (notesBlock) {
        parts.notes = notesBlock;
      }
      // The operator model (plan v2 L.4): own work only, never a customer brief or a replay. Off = no block.
      const profile = profileFor({ customer, replay: !!replay, resumed: false });
      if (profile) {
        parts.profile = profile;
      }
      // The tools hint (ADR-0044): up to a few catalogue lines that match the raw brief, only on the worker
      // paths in `hintPaths`. No deps.tools (ingress) → none. Recorded so the ledger equals what the worker gets.
      const toolsHint =
        deps.tools && deps.tools.cfg.hintPaths.includes("dispatch")
          ? faults.guard("dispatch.toolsHint", () => deps.tools!.hint(task, { project: name, folder: replay?.sealed ? order.folder : folder }), { project: name })
          : undefined;
      if (toolsHint) {
        parts.tools = toolsHint;
      }
      // Plan P2 2.9 and v2 M.1 (ADR-0122): the context pack (own work, fresh start, not a replay) and the advisor line.
      const lead: string[] = [];
      if (leadsCfg.contextPack.enabled && !customer && !replay) {
        const packStart = performance.now();
        const pack = await writeContextPack(order.folder, name, task, leadsCfg.contextPack, {
          ...(deps.history ? { search: (q: HistoryQuery) => deps.history!.search(q) } : {}),
          ...(notesBlock ? { notes: notesBlock } : {}),
        });
        contextPackMs = elapsedMs(packStart);
        event("context_pack", { orderId: order.id, folder, data: { project: name, ...pack } });
        if ("path" in pack) lead.push(CONTEXT_PACK_LINE);
      }
      if (selectedRunDeps.advisorModel && !customer) lead.push(advisorLine(selectedRunDeps.advisorMaxCalls ?? leadsCfg.advisor.maxCalls));
      if (lead.length) {
        parts.lead = lead.join("\n");
      }
    } else {
      // A kept resume is a delivery point (ADR-0050 §4): notes from main and answers held while the
      // session sat idle go in front of the brief. (A fresh start lists them in the notes block.)
      const held = withLiveNotes(deps, session.id, folder, "", now());
      if (held) {
        parts.notes = held;
      }
    }

    // A fresh start after a context handoff begins FROM the note, inline (ADR-0021), and the probe
    // measures how quickly it got going.
    let probe: ResumeProbe | undefined;
    if (gatedResume === undefined && policy) {
      const pre = handoffPreamble(folder, deps.ledger, policy, now(), continuity?.ownsHandoff);
      if (pre) {
        parts.handoff = pre.text;
        probe = createResumeProbe((r) => deps.ledger.updateContextEventDetail(pre.eventId, { ...r, success: r.steps <= policy.handoffOrientationMaxSteps }));
      }
    }
    // The initial order is already durable. Assemble the context once so observers
    // never see intermediate combinations of notes, hints and handoff text.
    const hasContext = parts.resumedCodexThread || parts.notes || parts.profile || parts.tools || parts.lead || parts.handoff;
    if (indexingPrefix) parts.codebaseLine = indexingPrefix;
    if (hasContext || indexingPrefix) {
      assemble();
      if (hasContext) recordDispatchOrder();
      else faults.guard("dispatch.recordOrder", () => recordDispatchOrder());
    }
    let lastSessionId = gatedResume ?? "";
    // Only a rejected owner-session fork can safely retry cold. The SDK may already have
    // retried internally, or the worker may have reached a tool before reporting the error.
    let pristineFork = !!forkResume && gatedResume === forkResume;
    // Safe checkpoints (ADR-0021) need somewhere to continue: only a todo-queue dispatch has one
    // (onEnd), and only a Claude worker can be steered (the PreToolUse hook).
    let noteAtArm: string | undefined;
    let watch =
      policy && hooks.onEnd && worker !== "codex"
        ? createCheckpointWatch({
            folder,
            cfg: longCheckpointCfg(policy, selectedRunDeps),
            windows: () => contextWindows(deps.ledger, policy.windowTokensByModel, lastSessionId),
            pendingWork: () => (runRef?.tools?.running().some((call) => call.tool === "Agent" || call.tool === "Task") ?? false) || (runRef?.tools?.liveBackground?.().length ?? 0) > 0,
            launchWindowTokens: selectedRunDeps.orderSize === "big" && selectedRunDeps.contextTokens === 1000000 ? 1000000 : 200000,
            now,
            onArm: (a) => {
              noteAtArm = noteStamp(folder);
              event("context_checkpoint_armed", { orderId: order.id, folder, data: { project: name, occupancy: a.occupancy, reason: a.decision.reason } });
            },
          })
        : undefined;
    // The upgrade guard (ADR-0072), created below with the run's baseline. A quick or standard order is
    // guarded; a big one (today's flow) gets a guard with no opinion that only measures at the end, for the
    // record. None for Codex (no governor hook) or with sizes off.
    const runInstructionGuard = instructionGuardFor({ path: "dispatch", workClass, customer }, providerCfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG);
    let modelTransitionPending = false;
    /** Moved up to big by the guard: each new plan version waits for the operator (forceApproval). */
    const movedToBig = (): boolean => size !== "big" && guard?.size() === "big";
    // The plan gate (ADR-0036): a big plan this worker writes holds it until Approve & build. Only
    // where a card can be posted, and only a Claude worker can be steered (the PreToolUse hook).
    // A quick run's watch sends a plan but never holds; a standard run held by its own plan is big now.
    const planBlock = planApprovalBlock(deps.registry, session.id, now);
    planWatch =
      !prepared && deps.postPlan && worker !== "codex" && !sideKind && !replay
        ? createPlanWatch(planDepsFrom(deps, deps.plans), () => ({ project: name, folder, startSha: planStart, cause: liveCause(), orderId: order.id, chatId: replyChat, ...(movedToBig() ? { forceApproval: true } : {}) }), {
            onHold: (p) => {
              planBlock.hold(p);
              guard?.raise("big", { rule: "plan" });
            },
            onRelease: () => planBlock.release(),
            mayHold: () => (deps.plans ?? DEFAULT_PLANS_CFG).send && guard?.size() !== "quick",
            stream: () => (guard?.size() ?? "big") === "big",
          })
        : undefined;

    if (prepared) {
      const row = deps.ledger.mainWorkspaceForTodo(prepared.currentTodoId);
      const todo = deps.ledger.todoById(prepared.currentTodoId);
      if (!row || row.orderId !== order.id || row.state !== 'running' || todo?.orderId !== order.id || todo.status !== 'running') throw Error('private todo association changed before construction');
      const createdRuntime = await deps.mainWorkspaceRuntime!.create({prepared:{...prepared,...row},order,canonicalFolder:folder,workClass,cause,parentOrderId:opts.parentOrderId,
        makeWatches:ctx => {
          if (privateContext) throw Error('private watches constructed more than once');
          if (ctx.executionFolder !== prepared.path || ctx.canonicalFolder !== folder || ctx.binding.orderId !== order.id || ctx.binding.rootTodoId !== prepared.rootTodoId
            || ctx.binding.currentTodoId !== prepared.currentTodoId || ctx.binding.generation !== prepared.generation || ctx.binding.branch !== prepared.branch
            || ctx.binding.baseSha !== prepared.baseSha || ctx.binding.source !== 'neo' || ctx.binding.role !== 'lead' || ctx.baseline.root !== order.folder) throw Error('private watch identity mismatch');
          privateContext = ctx;baseline=ctx.baseline;planStart=ctx.startSha;
          guard = createSizeGuard({size,folder:order.folder,project:name,cfg:sizesCfg,planPaths:(deps.plans ?? DEFAULT_PLANS_CFG).paths,
            baseline:ctx.baseline,startSha:ctx.startSha,files:ctx.guardFiles,measure:ctx.measure,planApproved:()=>planWatch?.approvedHeld() ?? false,onUp:up=>onSizeUp(up),now});
          const privatePlanDeps = planDepsFrom({...deps,readPlan:ctx.readPlan,planFileFacts:ctx.planFileFacts,changeFacts:ctx.changeFacts},deps.plans);
          if (deps.postPlan) planWatch=createPlanWatch(privatePlanDeps,()=>({project:verifyProject,folder:order.folder,startSha:ctx.startSha,cause:liveCause(),orderId:order.id,chatId:replyChat,...(movedToBig()?{forceApproval:true}:{})}),{
            onHold:p=>{planBlock.hold(p);guard!.raise('big',{rule:'plan'});},onRelease:()=>planBlock.release(),privateWorkspace:true,mayHold:()=>(deps.plans ?? DEFAULT_PLANS_CFG).send && guard!.size()!=='quick',stream:()=>guard!.size()==='big',now});
          if (deps.contextPolicy) watch=createCheckpointWatch({folder:order.folder,cfg:longCheckpointCfg(deps.contextPolicy,selectedRunDeps),windows:()=>contextWindows(deps.ledger,deps.contextPolicy!.windowTokensByModel,lastSessionId),
            uncommitted:()=>ctx.commitFinishGit.status(order.folder),pendingWork:()=> (runRef?.tools?.running().length ?? 0)>0 || (runRef?.tools?.liveBackground?.().length ?? 0)>0,
            launchWindowTokens:selectedRunDeps.contextTokens === 1000000 ? 1000000 : 200000,now,
            onArm:a=>event('context_checkpoint_armed',{orderId:order.id,folder,data:{project:name,occupancy:a.occupancy,reason:a.decision.reason}})});
          probe=createResumeProbe();
          const observePlan = (path: string, written?: string, previous?: string | null): void => {
            if (!planWatch) return;
            const content = ctx.readPlan(order.folder, path, (deps.plans ?? DEFAULT_PLANS_CFG).maxBytes);
            if (content === undefined || (written !== undefined && content !== written)) throw Error('Private plan observation unavailable');
            planWatch.written(path, written, previous);
            const observed = deps.ledger.planByPath(order.folder, path);
            if (written === undefined ? observed?.sha256 !== reviewHash(content) : observed?.exactSha256 !== exactPlanHash(content)) {
              throw Error('Private plan observation was not registered');
            }
          };
          const unavailable=(name:string):ExistingWorkspaceHandler=>({schema:z.object({}).passthrough(),handler:async()=>{throw Error(`${name} unavailable for this dispatch`);}});
          const handlers:ReturnType<MainWorkspaceRuntimeDeps['makeWatches']>['handlers'] = {
            report:unavailable('report'),cause:unavailable('cause'),ask_operator:unavailable('ask_operator'),
            plan:{schema:z.object({path:z.string()}),handler:async raw=>{const {path}=raw as {path:string};observePlan(path);await planWatch?.settled();return {registered:!!planWatch};}},
          };
          if (verifyOn && verifyHub) {
            handlers.report={schema:z.object(REPORT_ARGS),handler:raw=>workerReport(raw,{hub:verifyHub,orderId:order.id,folder,frozen:ctx.frozen,mode:verifyMode as 'observe'|'enforce',now,
              head:()=>ctx.git.head(order.folder),hasCommit:async commit=>ctx.git.isAncestor(order.folder,commit,(await ctx.git.head(order.folder)) ?? ctx.startSha)})};
            const causeHub=bugHubOf(verifyHub), cfg=verifyHub.cfg();
            if (causeHub && (opts.workKind ?? 'feature')==='bug' && causeHub.bugFor(verifyProject)) handlers.cause={schema:z.object(CAUSE_ARGS),handler:async raw=>{
              const tests=ctx.frozen.kind==='frozen'&&ctx.frozen.policy.paths.tests.length ? ctx.frozen.policy.paths.tests : cfg.bug.testGlobs;
              return workerCause(raw,{mode:verifyMode as 'observe'|'enforce',head:()=>ctx.git.head(order.folder),
                check:{folder:order.folder,testGlobs:tests,scratchGlobs:cfg.scratchGlobs,projectFolder:()=>undefined,isFile:p=>ctx.guardFiles.exists(p),
                  lineCount:p=>{const text=ctx.guardFiles.read(p,cfg.bug.causeFileMaxBytes);return text===undefined?undefined:text.split('\n').length;}},
                record:(c,headSha)=>causeHub.recordCause({orderId:order.id,todoId,project:verifyProject,folder,kind:'noDefectFound' in c?'no_defect':'suspected',...('noDefectFound' in c?{}:{file:c.file,line:c.line}),body:c,...(headSha?{headSha}:{})})});
            }};
          }
          // ADR-0115 1.7: the done contract on the private path, under the same knob; edits read from the confined git.
          const accNow = verifyOn && verifyHub ? acceptanceFor(verifyHub.cfg(), verifyProject) : undefined;
          if (accNow?.workerItems && verifyHub && todoId !== undefined) {
            const hubA = verifyHub, todoA = todoId, kindA: WorkKind = opts.workKind ?? 'feature';
            handlers.acceptance={schema:z.object(ACCEPTANCE_ARGS),handler:raw=>{const cfg=hubA.cfg();return workerAcceptance(raw,{ledger:deps.ledger,todoId:todoA,orderId:order.id,folder,project:verifyProject,workKind:kindA,cfg,
              programs:hubA.acceptancePrograms(folder),allowed:governorAllows(order.folder),
              docs:ctx.frozen.kind==='frozen'&&ctx.frozen.policy.paths.docs.length?ctx.frozen.policy.paths.docs:cfg.pathKinds.docs,
              edited:async()=>{
                const dirty=ctx.commitFinishGit.status(order.folder);const head=await ctx.git.head(order.folder);
                const base=faults.guard('dispatch.todoBase',()=>deps.ledger.todoBaseSha(todoA),{folder}) ?? ctx.startSha;
                const diff=head?await ctx.git.diff(order.folder,base,head):undefined;
                if(dirty===undefined||diff===undefined)return undefined;
                return [...dirty,...parseDiff(diff).flatMap(f=>[f.newPath,f.oldPath]).filter(p=>p!==''&&p!=='/dev/null')];
              },now});}};
          }
          if (deps.postDecision) {
            const ask=askOperatorTool({raise:p=>raiseOperatorDecision(deps,p),replyChat,folder,projectName:name,orderId:order.id,sessionId:session.id,causeFor:()=>liveCause()});
            handlers.ask_operator={schema:z.object(ask.inputSchema),handler:raw=>ask.handler(raw as Record<string,unknown>,{})};
          }
          return {sizeGuard:guard,planWatch:{steerAction:a=>planWatch?.steerAction(a),written:observePlan},checkpoint:{steer:(t,i,c)=>watch?.steer(t,i,c),onSafeBoundary:()=>watch?.onSafeBoundary()},resume:probe,handlers,
            runDeps:{...selectedRunDeps,instructionFiles:runInstructionGuard,spend:{labels:spendLabels('dispatch')},...(systemAppend!==undefined?{systemPrompt:{append:systemAppend,excludeDynamicSections:briefsCfg.excludeDynamicSections}}:{})}};
        }});
      if (!privateContext || createdRuntime.binding !== privateContext.binding || createdRuntime.owner.orderId !== order.id) throw Error('private runtime did not construct exact dispatch watches');
      privateRuntime=createdRuntime;
      assertMainWorkspaceLaunch(order,privateRuntime.runDeps);
      if (verifyOn && verifyHub) {
        if (typeof deps.mainWorkspaceRuntime!.assertVerificationSource !== 'function') throw Error('complete private verification source unavailable');
        await deps.mainWorkspaceRuntime!.assertVerificationSource({runtime:privateRuntime,ref:{kind:'running',attempt:privateAttempt!},order,canonicalFolder:folder,project:verifyProject,mode:verifyMode as 'observe'|'enforce'});
      }
      const env=runCommitsEnv(deps.historyCfg,basename(folder),privateRuntime.provenance.read,now);env.source=privateRuntime.provenance.source;
      runCommits=createRunCommitsRecorder(deps.ledger,env,{orderId:order.id,folder:order.folder,todoId});await runCommits.drain();
      deps.ledger.setOrderStart(order.id,{todoId,baseSha:privateRuntime.startSha});
      if (deps.ledger.todoById(prepared.currentTodoId)?.orderId !== order.id || deps.ledger.mainWorkspaceForTodo(prepared.currentTodoId)?.orderId !== order.id) throw Error('private association changed before SDK launch');
    }

    // Verified done (WCCA W1, spec §6.1): the start facts, the frozen policy and the brief's sections. A read-only lane
    // routed from Codex has no MCP tools, so it gets no `report` and no verdict.
    const workKind: WorkKind = opts.workKind ?? "feature";
    const acceptance = opts.acceptance ?? [];
    const codexReadOnly = requestedOwnWork === "codex" && sideKind === "read-only";
    const verifying = verifyOn && !!verifyHub && !codexReadOnly;
    let frozen: Frozen = { kind: "none", why: "invalid", detail: "not frozen" };
    let verifyBase: string | undefined;
    if (verifyOn && verifyHub) {
      const startHead = privateRuntime?.startSha ?? laneWt?.baseSha ?? headOf(order.folder);
      // A todo's retry or checkpoint continuation verifies from the todo's FIRST base, so work an earlier attempt
      // already committed is still checked (review F1). Only when that base is still an ancestor of this start.
      const earlier = todoId !== undefined ? faults.guard("dispatch.todoBase", () => deps.ledger.todoBaseSha(todoId), { folder }) : undefined;
      verifyBase = earlier && startHead && (earlier === startHead || (privateRuntime ? await privateRuntime.git.isAncestor(order.folder, earlier, startHead) : isAncestor(order.folder, earlier, startHead))) ? earlier : startHead;
      const hubNow = verifyHub;
      frozen = privateRuntime?.frozen ??
        (startHead
          ? faults.guard("dispatch.freeze", () => (replay ? hubNow.freezeHash(folder, replay.policyHash, verifyProject) : hubNow.freeze(folder, startHead, verifyProject)), { folder })
          : undefined) ??
        { kind: "none", why: "invalid", detail: startHead ? "the policy could not be frozen (an engine fault, reported)" : "no git HEAD to freeze the policy at" };
      faults.guard("dispatch.orderStart", () => deps.ledger.setOrderStart(order.id, {
        ...(todoId !== undefined ? { todoId } : {}), workKind, ...(verifyBase ? { baseSha: verifyBase } : {}),
        ...(frozen.kind === "frozen" ? { policyHash: frozen.hash } : {}), verifyMode,
      }), { folder });
    }
    // The bug flow (WCCA W2, spec §2.1): a `bug` order (a `code` lane keeps its kind; read-only/ops/test lanes are
    // `investigate`) in observe or enforce, on a project whose `bugFor` is true. A read-only lane routed from Codex never verifies.
    const bugHub = bugHubOf(verifyHub);
    const bugCfg = verifying ? verifyHub?.cfg() : undefined;
    const bugOn = !!bugHub && !!bugCfg && workKind === "bug" && (!sideKind || sideKind === "code") && bugHub.bugFor(verifyProject);
    // Frozen with the order: every verification of it (settle, stop, end, a later reverify) reads this, never the live flag.
    if (bugOn) event("bug_flow", { orderId: order.id, folder, data: { project: verifyProject } });
    const pick = (fromPolicy: string[] | undefined, fallback: string[]): string[] => (fromPolicy && fromPolicy.length > 0 ? fromPolicy : fallback);
    const bugTestGlobs = bugOn ? pick(frozen.kind === "frozen" ? frozen.policy.paths.tests : undefined, bugCfg!.bug.testGlobs) : [];
    const bugDocGlobs = bugOn ? pick(frozen.kind === "frozen" ? frozen.policy.paths.docs : undefined, bugCfg!.pathKinds.docs) : [];
    // The operator's own words (spec §6.8) first, then the verification rules; the ledger equals what the worker gets.
    const verbatimCfg = deps.verbatimOrder ?? DEFAULT_VERBATIM_ORDER_CFG;
    const operatorWords = verbatimCfg.enabled && replyChat !== CUSTOMER_CHAT && cause && !cause.engine ? operatorMessageAmong(deps.ledger, [cause.msgId]) : undefined;
    const verbatim = operatorWords ? verbatimSection(operatorWords.content, verbatimCfg.maxChars) : undefined;
    /** ADR-0115 decision 4: the done-contract rule is on for this order (its size at or above `acceptance.minSize`). */
    const contractRuleOn = (vcfg: VerifyCfg): boolean => {
      const m = acceptanceFor(vcfg, verifyProject).minSize;
      return m !== "off" && ORDER_SIZES.indexOf(size) >= ORDER_SIZES.indexOf(m);
    };
    /** The verification section and the trailers: one part of the brief, after the verbatim words. */
    const sections: string[] = [];
    if (verifying && verifyHub && verifyOn) {
      const vcfg = verifyHub.cfg();
      // What the run already changed (a retry's earlier commits) counts; at a first start nothing changed yet, so the
      // kinds the frozen policy's paths imply are listed too (spec §6.4): the worker cannot know in advance what it touches.
      const touchedNow = verifyBase ? (privateRuntime ? [...new Set(parseDiff(await privateRuntime.git.diff(order.folder,verifyBase,privateRuntime.startSha) ?? "").flatMap(f=>[f.newPath,f.oldPath]).filter(p=>p!=="" && p!=="/dev/null"))] : (git(order.folder, ["diff", "--name-only", `${verifyBase}..HEAD`]) ?? "").split("\n").filter(Boolean)) : [];
      const required = new Set<RequiredKind>(requiredEvidence({
        workKind, size, claim: "ready", ...(sideKind ? { laneKind: sideKind } : {}), touched: touchedNow,
        ...(frozen.kind === "frozen" ? { policy: frozen.policy } : {}), heldOutAvailable: false,
        ...(bugOn ? { bug: true } : {}),
        autoItems: acceptance.filter((a) => a.kind === "required-auto").length, cfg: vcfg,
      }));
      if (frozen.kind === "frozen" && workKind !== "investigate" && !isBeyondCodeKind(workKind) && !sideKind) {
        const p = frozen.policy.paths;
        if (p.ui.length > 0) required.add("captures");
        if (p.migration.length > 0) required.add("migration");
        if (p.contract.length > 0) required.add("contract");
      }
      if (legOrder) required.add("contract"); // a leg proves its contract on top of its work kind's evidence (§7.3)
      const section = faults.guard("dispatch.verifySection", () =>
        verificationSection({
          mode: verifyMode as "observe" | "enforce", workKind, frozen,
          required: [...required].sort(),
          run: order.id.slice(0, 8), acceptance,
          ...(contractRuleOn(vcfg) ? { contract: true } : {}),
          locales: frozen.kind === "frozen" && frozen.policy.locales.length > 0 ? frozen.policy.locales : vcfg.captureLocales,
          ...(bugOn ? { bug: {
            testGlobs: bugTestGlobs,
            ...(frozen.kind === "frozen" && frozen.policy.reproduce ? { reproduce: frozen.policy.reproduce.run.join(" ") } : {}),
            whatChanged: !!deps.whatChanged?.enabled,
          } } : {}),
        }), { folder });
      if (section) sections.push(section);
    }
    // The change-set leg section (W6 §9.2), after the verification section and before the trailers. Only a leg order has one.
    if (legOrder && verifying) {
      const lcfg = deps.changesets?.cfg() ?? DEFAULT_CHANGESETS_CFG;
      const section = faults.guard("dispatch.legSection", () => {
        const legs = deps.ledger.legsOf(legOrder.cs.id);
        return legSection({
          id: legOrder.cs.id, title: legOrder.cs.title, kind: legOrder.cs.kind, provider: legOrder.cs.provider,
          seq: legOrder.row.seq, steps: new Set(legs.map((l) => l.seq)).size, role: legOrder.row.role, envs: legOrder.cs.envs,
          before: legs.filter((l) => l.seq < legOrder.row.seq).map((l) => ({
            project: l.project, role: l.role,
            live: (l.live ?? []).filter((f) => f.state === "live").map((f) => ({ env: f.env, ...(f.sha ? { sha: f.sha } : {}) })),
          })),
          ...(legOrder.row.handoffPath || legOrder.row.after.length > 0
            ? { handoffPath: legOrder.row.handoffPath ?? handoffRel(legOrder.cs.id, legOrder.row.key, lcfg.handoff) } : {}),
          maxChars: lcfg.legSectionMaxChars,
        });
      }, { folder });
      if (section) sections.push(section);
    }
    // Neo's commit trailers (W7 spec §8.3): per order, after the brief and the verification section. Customer lanes never.
    const trailerCfg = deps.historyCfg?.trailers ?? TRAILERS_DEFAULTS;
    const trailerMode: TrailerMode = customer || replay ? "off" : trailerModeFor(trailerCfg, basename(folder));
    const trailerSet = trailerMode === "off" ? undefined : faults.guard("dispatch.trailers", () => {
      const planId = todoId === undefined ? undefined : deps.ledger.todoById(todoId)?.planId;
      return trailerSetFor({ orderId: order.id, ...(cause ? { threadId: cause.threadId } : {}), ...(todoId !== undefined ? { todoId } : {}), ...(planId !== undefined ? { planId } : {}) });
    }, { folder });
    if (trailerSet && trailerMode !== "off") sections.push(trailersSection(trailerSet, trailerMode));
    if (verbatim || sections.length > 0) {
      if (verbatim) parts.verbatim = verbatim;
      if (sections.length > 0) parts.verification = sections.join("\n\n");
      assemble();
      faults.guard("dispatch.recordOrder", () => recordDispatchOrder());
    }

    // The commit finish (ADR-0037) records the folder's dirty paths NOW, before the worker starts, so
    // only the run's own changes count at its end. Best-effort: a git fault costs only the check.
    // One baseline for the run (ADR-0072), shared by the commit finish and the size guard.
    const commitFinish = finishOn ? faults.guard("dispatch.commitFinish", () => createCommitFinish(order.folder, deps.commitFinish!, privateRuntime?.commitFinishGit ?? realCommitFinishGit, baseline, trailerSet), { folder }) : undefined;
    // The trailer finish (W7 spec §8.4): reads the run's own, unpushed commits against the trailer set. Same rules as
    // the commit finish: one follow-up per run, never on a customer lane (the set is undefined there).
    const trailerStart = trailerSet ? faults.guard("dispatch.trailerStart", () => privateRuntime?.startSha ?? laneWt?.baseSha ?? headOf(order.folder), { folder }) : undefined;
    const trailerSince = now() - (deps.historyCfg?.runCommits ?? RUN_COMMITS_DEFAULTS).clockSkewMs;
    const trailerRead = privateRuntime?.provenance.read ?? (trailerSet && trailerStart ? createGitRead({ timeoutMs: engineTimeouts().gitReadMs }) : undefined);
    /** The run's own commits against the set; undefined when there is nothing to check or git cannot say. Never throws. */
    const trailerCheck = async (): Promise<ReturnType<typeof checkTrailers> | undefined> => {
      try {
        if (!trailerSet || !trailerStart || !trailerRead) return undefined;
        const end = privateRuntime ? await privateRuntime.provenance.source.head(order.folder) : headOf(order.folder);
        if (!end) return undefined;
        const commits = await ownCommits(trailerRead, order.folder, { start: trailerStart, end, since: trailerSince, notPushed: true });
        return commits ? checkTrailers(commits, trailerSet) : undefined;
      } catch {
        return undefined;
      }
    };
    if (guardOn && !sharesFolder && read?.kind === "failed") {
      event("size_measure_failed", { orderId: order.id, folder, data: { project: name, size: asked, at: "start", error: read.error } });
    }
    /** The guard as a steer: a quick or standard order's only. */
    const steering = size !== "big" ? guard : undefined;
    /** One move up: the event, one line to the operator under the cause, a quiet note to the dispatcher, the queue's row. */
    onSizeUp = (up: SizeUp): void => {
      event("size_up", { orderId: order.id, folder, data: { project: name, from: up.from, to: up.to, rule: up.rule, path: up.path, command: up.command, value: up.value, max: up.max, late: up.late } });
      void say(operatorUpLine({ project: name, todoId, up, side: !!sideKind }), undefined, { cause: liveCause() });
      const note = `[size] ${name}${todoId !== undefined ? ` #${todoId}` : ""} moved up ${up.from} → ${up.to}: ${sizeReason(up)}.`;
      void Promise.resolve()
        .then(() => dispatcher.deliver(note, cause ? { wake: false, cause } : { wake: false }))
        .catch(() => {}); // best-effort, like a spin alert
      faults.guard("dispatch.onSizeUp", () => hooks.onSizeUp?.(up), { folder });
      if (!sideKind && up.to === "big" && selectedRunDeps.model !== profileDeps(providerCfg, "dispatch", { orderSize: "big" }).model) {
        modelTransitionPending = true;
        watch?.requestHandoff();
      }
    };
    let lastTurn: RunResult | undefined; // the latest turn's end — the commit finish needs a good one
    let firstEnd: RunResult | undefined; // the run's end before the commit-finish follow-up
    let wrappingUp = false; // a stall or spin wrap-up was sent: that end is not a settled finish
    let commitBrief: string | undefined; // the commit-finish follow-up, once sent (an API retry re-sends it)
    let verifyBrief: string | undefined; // the verify finish's latest follow-up (an API retry re-sends it)
    let trailerBrief: string | undefined; // the trailer finish follow-up, once sent (an API retry re-sends it)
    let trailerSent = false; // at most one trailer finish per run
    let questionNudged = false; // at most one unasked-question follow-up per run (eticket-v3 #1850)
    // The task's own work ended before a reload drain began: its last pre-drain turn ended ok with nothing
    // running and no tool call after it. The drain's wrap-up turn then does not make it a "reload" cut, so a
    // finished task is never re-queued to run again (eticket-v3 #1850, 3 Dec 2026).
    let finishedBeforeDrain = false;
    let trailerChecking = false; // a settle is reading git for the trailer finish

    // The verify finish (WCCA W1, spec §6.1 step 5, §3.9): the per-run controller for the settle sequence, the Claude
    // Stop hook and the end. The Stop hook only for enforce + Claude + the project's `stopHook`.
    const verifyCfgNow = verifyHub?.cfg();
    const projectCfg = verifyCfgNow ? projectVerifyCfg(verifyCfgNow, verifyProject) : undefined;
    const verifyProvider = worker === "codex" ? "codex" : "claude";
    const stopHookOn = verifying && verifyMode === "enforce" && verifyProvider === "claude" && !!projectCfg?.stopHook;
    if (verifying && verifyMode === "enforce" && verifyProvider === "codex" && projectCfg?.stopHook) {
      event("stop_hook_unavailable", { orderId: order.id, folder, data: { project: name, why: "the Stop hook is a Claude feature" } });
    }
    /** Is the run's own tree free of uncommitted changes? undefined → git could not tell (fail closed). */
    const treeClean = (f: string): boolean | undefined => {
      const dirty = (privateRuntime?.commitFinishGit ?? realCommitFinishGit).status(f);
      if (!dirty || !baseline) return undefined;
      const scratch = (verifyCfgNow?.scratchGlobs ?? []).map((g) => new Bun.Glob(g));
      return !dirty.some((p) => baseline!.own(p) && !scratch.some((m) => m.match(p)));
    };
    /** The paths this run changed since its start (dirty and not dirty-the-same at the start): foreign dirty files never block. */
    const ownPaths = (f: string): string[] | undefined => {
      const dirty = (privateRuntime?.commitFinishGit ?? realCommitFinishGit).status(f);
      if (!dirty || !baseline) return undefined;
      return dirty.filter((p) => baseline!.own(p));
    };
    /** Aborts a running verification: `/kill` and the reload drain interrupt the run's control (review F6). */
    const verifyAbort = new AbortController();
    abortVerification=()=>verifyAbort.abort();
    /** A reason the verify finish must not act: the run is cut, handed off, held or waits on the operator. */
    const verifySkip = (): RunEnd | undefined => {
      if (wrappingUp) return { kind: "cut", failure: "wrapup" };
      if (deps.lifecycle?.draining()) return { kind: "cut", failure: "reload" };
      if (watch?.armed()) return { kind: "no_task_end", why: "handed_off" };
      if (planAwaiting()) return { kind: "no_task_end", why: "plan_held" };
      if (deps.registry.get(session.id)?.blockedOn || deps.ledger.openDecisionsForOrder(order.id).length > 0) return { kind: "no_task_end", why: "decision_open" };
      return undefined;
    };
    // The no-progress detector (spec §6.7): off unless `noProgress.enabled`. A repeated check failure runs one fresh
    // read-only consult (operator paths only, never a customer chat) and delivers a note into this run.
    const npCfg = deps.noProgress?.enabled ? deps.noProgress : undefined;
    const noProgress = npCfg ? createCheckFailureWatch({ repeat: npCfg.repeat, pattern: npCfg.commandPattern, maxPerRun: npCfg.maxPerRun }) : undefined;
    const onNoProgress = (hit: NoProgressHit): void => {
      if (!npCfg) return;
      void faults.guard("dispatch.noProgress", () => {
        void (async () => {
          let diagnosis: string | undefined;
          if (!prepared && npCfg.consult && deps.consult && replyChat !== CUSTOMER_CHAT) {
            try {
              const stat = (verifyBase ? git(folder, ["diff", "--stat", `${verifyBase}..HEAD`]) : undefined) ?? "";
              const r = await deps.consult({
                folder, workClass, ...(cause ? { cause } : {}), ...(todoId !== undefined ? { todoId } : {}),
                prompt: diagnosisPrompt({ command: hit.command, line: hit.line, brief: task.slice(0, npCfg.noteMaxChars * 4), diffStat: stat.slice(0, npCfg.noteMaxChars), maxChars: npCfg.noteMaxChars }),
              });
              if (r.ok && r.answer.trim()) diagnosis = r.answer;
            } catch {
              /* a failed consult: the note goes without a diagnosis */
            }
          }
          event("no_progress", { orderId: order.id, folder, data: { project: name, signature: hit.signature, count: hit.count, consulted: diagnosis !== undefined } });
          if (!runRef || runRef.closed?.() === true || deps.lifecycle?.draining()) return;
          lastActivityAt = now();
          sendFollowUp(noProgressNote({ command: hit.command, count: hit.count, line: hit.line, ...(diagnosis ? { diagnosis } : {}), noteMaxChars: npCfg.noteMaxChars }), worker === "codex" ? "after-turn" : "steer");
        })().catch(() => {});
      }, { folder });
    };
    /** The observe-mode verification waits for the todo queue to hear the end (spec §6.3); the head and the tree are read at once. */
    const finishHub = verifyHub && verifying
      ? {
          ...verifyHub,
          verify: async (input: HubVerifyInput) => {
            // W7 §8.5, trailer mode `require`: the W1 evidence `trailers` is fed by the same check as the trailer finish.
            const trailerCheckNow = trailerMode === "require" && trailerSet ? await trailerCheck() : undefined;
            const withTrailers: HubVerifyInput = trailerMode === "require" && trailerSet
              ? { ...input, trailers: trailerSet, ...(trailerCheckNow ? { trailerCheck: trailerCheckNow } : {}) }
              : input;
            // W6 §7.3: a leg's verification carries the leg, its role and the change-set's target environments.
            const i: HubVerifyInput = legOrder
              ? { ...withTrailers, leg: true, legInfo: { changesetId: legOrder.cs.id, role: legOrder.row.role }, envs: legOrder.cs.envs }
              : withTrailers;
            const boundInput = privateAttempt ? {...i,folder:order.folder,repoFolder:order.folder,policyFolder:folder,workspaceSource:{kind:"running" as const,attempt:privateAttempt}} : i;
            const out = await (i.trigger === "observe" ? observeGate.then(() => verifyHub.verify(boundInput)) : verifyHub.verify(boundInput)).catch(error=>{privateConsumerFailed=true;throw error;});
            if(out.result==='unavailable')privateConsumerFailed=true;
            // A failed verification feeds the same counter as a worker's own failing check (spec §6.7).
            const sig = noProgress ? failureSignature(out) : undefined;
            if (noProgress && sig) {
              const e = out.evidence.find((x) => !x.ok && !x.private);
              const raw = { command: (e?.cmd ?? [e?.name ?? ""]).join(" "), line: firstErrorLine(e?.excerpt) };
              if (noProgress.fail(sig, raw)) onNoProgress({ signature: sig, count: noProgress.count(sig), ...raw });
            }
            return out;
          },
        }
      : undefined;
    // ADR-0115 1.7: the project's done-contract knobs (all off by default: the start copy of the items, no contract).
    const accCfg = verifyCfgNow ? acceptanceFor(verifyCfgNow, verifyProject) : DEFAULT_VERIFY_CFG.acceptance;
    const finish: VerifyFinish | undefined =
      verifying && finishHub && projectCfg && verifyCfgNow && (verifyMode === "observe" || verifyMode === "enforce")
        ? faults.guard("dispatch.verifyFinish", () => createVerifyFinish({
            order: {
              // A sealed clone is its own repository: the worker's commits are only there (ADR-0114).
              id: order.id, folder: order.folder, repoFolder: replay?.sealed ? order.folder : folder, project: verifyProject, brief: task, size, workKind,
              ...(todoId !== undefined ? { todoId } : {}), ...(sideKind ? { laneKind: sideKind } : {}),
            },
            mode: verifyMode, frozen, ...(verifyBase ? { baseSha: verifyBase } : {}), provider: verifyProvider, bug: bugOn,
            // ADR-0115 1.7: with worker items on, the finish reads the todo's items live (items added during the run count).
            acceptance: accCfg.workerItems && todoId !== undefined ? () => faults.guard("dispatch.acceptanceLive", () => deps.ledger.todoById(todoId)?.acceptance, { folder }) ?? acceptance : acceptance,
            ...(accCfg.minSize !== "off" ? { contract: { minSize: accCfg.minSize, lateCounts: accCfg.lateCounts } } : {}),
            checkRetries: projectCfg.checkRetries,
            ...(stopHookOn ? { stopHook: { maxContinues: verifyCfgNow.stopHook.maxContinues } } : {}),
          }, {
            hub: finishHub, headOf: (f) => privateRuntime?.commitFinishGit.head(f) ?? (prepared ? undefined : headOf(f)), skip: verifySkip, now,
            event: (kind, data) => event(kind, { orderId: order.id, folder, data }),
            onChecking: verifyMode === "enforce" ? (busy) => queuePhase(busy ? "verifying" : "resumed") : undefined,
            inFlight: () => runRef?.active?.() === true || (runRef?.queued?.() ?? 0) > 0,
            treeClean, ownPaths, workClass, signal: verifyAbort.signal,
          }), { folder })
        : undefined;
    // The cause gate (WCCA W2, spec §5.2): a Claude bug-flow order with `verify.bug.causeGate` carries the governor's
    // context in `RunDeps.causeGate`; Codex has no `canUseTool`, so it records one `cause_gate_unavailable` instead.
    // Only with the verify finish: it is what attaches the `cause` tool, and a gate without the tool would deadlock enforce.
    const gateWanted = !!finish && bugOn && !!bugHub && !!bugCfg?.bug.causeGate && (verifyMode === "observe" || verifyMode === "enforce");
    const blocked = new Set<string>();
    const causeGate: CauseGateCtx | undefined = gateWanted && worker !== "codex"
      ? {
          mode: verifyMode as "observe" | "enforce",
          root: order.folder,
          allow: [...bugTestGlobs, ...bugDocGlobs, ...(bugCfg?.scratchGlobs ?? [])],
          open: () => bugHub!.causeOpen({ ...(todoId !== undefined ? { todoId } : {}), orderId: order.id }),
          onBlock: (tool, path) => {
            if (blocked.has(path)) return;
            blocked.add(path);
            event("cause_gate", { orderId: order.id, folder, data: { tool, path, mode: verifyMode } });
          },
        }
      : undefined;
    if (gateWanted && worker === "codex") {
      event("cause_gate_unavailable", { orderId: order.id, folder, data: { project: name, why: "the cause gate needs the Claude permission hook" } });
    }
    /** Settle sequence (enforce, spec §6.3): a verification may take minutes; the run stays open until it answers. */
    let settling = false;
    let settleAgain = false;
    const settleVerify = async (): Promise<void> => {
      if (settling) {
        settleAgain = true; // a turn ended while verifying: verify again before closing
        return;
      }
      settling = true;
      try {
        do {
          settleAgain = false;
          const ask = await finish!.atSettle().catch(() => undefined);
          if (ask && runRef) {
            verifyBrief = ask.brief;
            event("verify_followup_sent", { orderId: order.id, folder, data: { project: name, why: ask.why } });
            lastActivityAt = now();
            sendFollowUp(ask.brief, "after-turn");
            return;
          }
        } while (settleAgain);
        // A follow-up arrived while it verified: keep the run open, the next settle verifies again.
        if ((runRef?.active?.() ?? false) || (runRef?.queued() ?? 0) > 0) return;
        runRef?.close?.();
      } finally {
        settling = false;
      }
    };

    /** A plan this run's watch registered still waits for the operator (ADR-0072: no re-queue then). */
    const planAwaiting = (): boolean =>
      (planWatch?.plans() ?? []).some((id) => {
        const p = deps.ledger.planById(id);
        return !!p && p.gate === "approval" && (planState(p) === "awaiting" || p.status === "draft");
      });
    const startedAt = now();
    event("dispatch_start", { orderId: order.id, folder, data: { project: name, workClass, resume: !!gatedResume,
      preparationMs: elapsedMs(preparationStart), indexWaitMs, contextGateMs, contextPackMs,
      ...(priorHandoffMs !== undefined ? { priorHandoffMs } : {}),
      ...(transitionHandoffMs !== undefined ? { transitionHandoffMs } : {}),
      stallMs, progressMs, carrier, rulesHash: rulesHash(ruleOpts), ...(replay ? { replay: replay.batch } : {}), ...(customer ? { customer: true } : {}) } });
    // Every registry write below is pure observation: a failure in it must never surface into the
    // worker's own path (the same contract the activity tracker has always had).
    const noteRegistry = (fn: () => void) => {
      try {
        fn();
      } catch {
        /* observer only */
      }
    };
    let lastActivityAt = startedAt;
    let apiRetries = 0;
    let retryingUntil = 0; // while set in the future, the sub-run is waiting out an API throttle
    let pausedMs = 0; // total backoff time — reported, never counted as the worker's silence
    let retryPending = false; // an API retry will re-send the brief into this run — keep it open
    let sdkSwitchRequested = false;
    // What the dispatcher needs to follow (digests) or resume (stop point) this run.
    let lastNote: string | undefined; // the worker's latest prose line — never a tool line
    let lastActivity: string | undefined; // the worker's latest activity label
    let lastDigestAt = startedAt;
    const stopPoint = (): StopPoint => ({ lastCommit: privateRuntime ? privateRuntime.commitFinishGit.headLine(order.folder) : readCommit(replay?.sealed ? order.folder : folder), lastNote, lastActivity });
    // Spinning (spec §8.1): active, but nothing changes — counted, never judged by AI.
    const spinDigests = Math.max(2, deps.dispatchSpinDigests ?? DISPATCH_SPIN_DIGESTS_DEFAULT);
    const loopLimit = Math.max(2, deps.toolLoopLimit ?? TOOL_LOOP_LIMIT_DEFAULT);
    const loopExempt = new Set(deps.toolLoopExempt ?? TOOL_LOOP_EXEMPT_DEFAULT);
    const spin = createSpinWatch({ digests: spinDigests, toolLoopLimit: loopLimit });
    const helper = todoId !== undefined && hooks.onEnd ? helperWatch(deps.ledger, todoId, order.id, loopLimit, now) : undefined;
    type EarlyStop = { failure: "no_progress" | "effect_unknown" | "solo_hold" | "retry_refused"; summary: string };
    const early: { stop?: EarlyStop } = {};
    const stoppedRun = Promise.withResolvers<RunResult>();
    endStoppedRun = () => stoppedRun.resolve({ ok: false, sessionId: "", summary: "", costUsd: 0 });
    const stopEarly = (failure: EarlyStop["failure"], summary: string): void => {
      if (early.stop) return;
      early.stop = { failure, summary };
      wrappingUp = true;
      // Interrupt the SDK and owned helper tree immediately. Even a wedged SDK must finish
      // bookkeeping when the existing grace window expires.
      const stopped = () => stoppedRun.resolve({ ok: false, sessionId: "", summary, costUsd: 0 });
      void stopLiveRun().then(stopped, stopped);
    };
    const holdEffect = () => stopEarly("effect_unknown", "This attempt may already have applied a sensitive change. Check the work already done before retrying.");
    const sendFollowUp = (text: string, timing: FollowUpTiming) => {
      if (early.stop || sdkSettled || keptStop?.by.kind === "operator") return;
      try { runRef?.followUp(text, timing); }
      catch (error) {
        if (error instanceof SoloHold) stopEarly("solo_hold", error.message);
        else stopEarly("retry_refused", "The worker refused a follow-up. Review the last attempt before retrying.");
      }
    };
    // A digest counts toward a spin only when the worker did real work since the last one (a tool
    // call or a message) — heartbeats of one long tool call, or a wait on the operator or an API
    // retry, refresh the activity clock but are not the worker repeating itself.
    let workSinceDigest = false;
    // A tool call is counted when its RESULT arrives, hashed over input and output: the same call
    // with changing output is polling. A bounded Bash wait loop (sleep / read -t) is not counted at
    // all. Safe because the digest alert stays the backstop: a wait with unchanged output keeps the
    // same fingerprint (lastWaitOutput) and still alerts; only changing output counts as progress.
    const pendingCalls = new Map<string, { toolName: string; inputHash: string }>();
    const waitCalls = new Set<string>();
    let lastWaitOutput: string | undefined;
    let spinMark: "digest" | "tool_loop" | undefined;
    const clearSpin = (): void => {
      spinMark = undefined;
      noteRegistry(() => deps.registry.noteSpinning(session.id, undefined));
    };
    /** One spin: an event, the registry mark (the engine producer raises the attention item), one
     *  alert to the operator and the dispatcher, and with policy "wrapup" the stall's wrap-up. */
    const spinning = (text: string, label: string, data: { reason: "digest" | "tool_loop" } & Record<string, unknown>): void =>
      void faults.guard("dispatch.spinning", () => spinAlert(text, label, data), { folder });
    const spinAlert = (text: string, label: string, data: { reason: "digest" | "tool_loop" } & Record<string, unknown>): void => {
      spinMark = data.reason;
      event("dispatch_spinning", { orderId: order.id, folder, data: { project: name, label, ...data } });
      noteRegistry(() => deps.registry.noteSpinning(session.id, { label, since: now() }));
      void say(`🌀 ${text}`, "alert", { cause: liveCause() });
      void Promise.resolve()
        .then(() => dispatcher.deliver(`🌀 ${text}`, cause ? { wake: false, cause } : { wake: false }))
        .catch(() => {}); // best-effort, like a digest
      if (deps.dispatchSpinPolicy === "wrapup") {
        wrappingUp = true;
        sendFollowUp(wrapUpBrief(`noticed this dispatch is repeating itself (${label})`, graceMs), "after-turn");
      }
    };
    // A dispatch is single-brief: once the session is SETTLED with nothing queued, the sub-run IS
    // complete (the real SDK stream stays open waiting for input that will never come — awaiting
    // run.done alone would falsely "stall" out minutes after the worker already finished). Close
    // the channel gracefully so done resolves with the worker's own final result; the session
    // stays resumable (idle bookkeeping below is unchanged). Settled, not merely a turn boundary:
    // a worker running background agents emits a `result` and keeps working (ADR-0007).
    let runRef: ReturnType<typeof startOrder> | undefined;
    /** At a settled end: send the commit-finish follow-up when this run's own changes are uncommitted
     *  and the end was a real finish (ADR-0037 §3). True when it was sent — the run stays open. */
    const commitFinishNow = (): boolean =>
      faults.guard("dispatch.commitFinish", () => {
        if (!commitFinish || commitFinish.nudged() || wrappingUp || !lastTurn?.ok || lastTurn.apiError) return false;
        if (deps.lifecycle?.draining() || watch?.armed() || deps.registry.get(session.id)?.blockedOn) return false;
        const ask = commitFinish.atSettle();
        if (!ask || !runRef) return false;
        firstEnd = lastTurn;
        const { brief, files } = ask;
        commitBrief = brief;
        event("commit_finish_sent", { orderId: order.id, folder, data: { project: name, files } });
        void say(`📝 ${name} ended with uncommitted changes — asked it once to commit them`, undefined, { cause: liveCause() });
        lastActivityAt = now();
        sendFollowUp(brief, "after-turn");
        return true;
      }, { folder }) === true;
    /** At a settled end: when the final message asks the operator for something and no decision card is
     *  open for this order, send ONE follow-up asking the worker to raise it with ask_operator (or to say
     *  nothing is needed). Only where the worker has ask_operator (a decision poster, never customer work). */
    const questionFinishNow = (): boolean =>
      faults.guard("dispatch.questionFinish", () => {
        if (questionNudged || !deps.postDecision || customer || wrappingUp || !lastTurn?.ok || lastTurn.apiError) return false;
        if (deps.lifecycle?.draining() || watch?.armed() || deps.registry.get(session.id)?.blockedOn || !runRef) return false;
        const quote = unaskedOperatorQuestion(lastTurn.summary ?? "");
        if (!quote || deps.ledger.openDecisionsForOrder(order.id).length > 0) return false;
        questionNudged = true;
        event("question_finish_sent", { orderId: order.id, folder, data: { project: name, quote: quote.slice(0, 300) } });
        lastActivityAt = now();
        sendFollowUp(unaskedQuestionBrief(quote), "after-turn");
        return true;
      }, { folder }) === true;
    /** At a settled end, after the commit finish: send the trailer follow-up when own, unpushed commits lack Neo's
     *  trailers (W7 spec §8.4). True when it was sent — the run stays open. */
    const trailerFinishNow = async (): Promise<boolean> => {
      if (!trailerSet || !trailerStart || trailerSent || wrappingUp || !lastTurn?.ok || lastTurn.apiError) return false;
      if (deps.lifecycle?.draining() || watch?.armed() || deps.registry.get(session.id)?.blockedOn) return false;
      const verdict = await trailerCheck();
      if (!verdict || verdict.missing.length === 0 || !runRef || retryPending || wrappingUp) return false;
      trailerSent = true;
      firstEnd ??= lastTurn;
      trailerBrief = trailerFinishBrief(verdict.missing, trailerSet, trailerStart);
      event("trailer_finish_sent", { orderId: order.id, folder, data: { project: name, missing: verdict.missing } });
      lastActivityAt = now();
      sendFollowUp(trailerBrief, "after-turn");
      return true;
    };
    /** The settle sequence after the follow-ups of the engine: enforce verification, else close. */
    let privateWarm: ReturnType<typeof makeWarmWorkspaceHandoff> | undefined;
    let privateWarmComplete = false;
    let privateTaskEnd: RunResult | undefined;
    let privateTurns = 0;
    const settleTail = (): void => {
      if (privateRuntime && deps.contextPolicy && runRef && lastSessionId && !wrappingUp && lastTurn?.ok && !watch?.pending()) {
        if (privateWarm) return;
        const armed=watch?.armed();
        const occupancy=watch?.occupancy();
        const decision=armed?.decision ?? (occupancy === undefined ? undefined : decideContext({occupancy,turns:privateTurns,ageMs:now()-startedAt,idleMs:0},deps.contextPolicy,effectiveCacheTtlMs(deps.ledger.listCacheObservations(deps.contextPolicy.cacheObsWindow ?? CACHE_OBS_WINDOW),deps.contextPolicy),{boundary:'settled'}));
        if (decision?.verdict==='handoff' && decision.reason && privateRuntime.commitFinishGit.status(order.folder)?.length === 0) {
          privateTaskEnd=lastTurn;
          privateWarm=makeWarmWorkspaceHandoff({handoff:privateRuntime.handoff,run:runRef,sessionId:lastSessionId,reason:decision.reason,handoffTimeoutMs:deps.contextPolicy.handoffTimeoutMs,
            facts:async()=>{await privateRuntime!.refresh();return {branch:prepared!.branch,head:privateRuntime!.commitFinishGit.head(order.folder),uncommitted:privateRuntime!.commitFinishGit.status(order.folder),occupancy:occupancy ?? armed?.occupancy ?? 0,at:now(),boundary:armed?'checkpoint':'settled'};}});
          privateWarm.start();void privateWarm.done.then(outcome=>{privateWarmComplete=outcome.complete;});return;
        }
      }
      // Enforce (spec §6.3): the verification may send one more follow-up; observe never holds the run.
      if (finish && verifyMode === "enforce" && lastTurn?.ok && !lastTurn.apiError) {
        faults.contain("dispatch.verifySettle", settleVerify(), { folder });
        return;
      }
      runRef?.close?.();
    };
    const customerSandboxOpt = customer ? sandboxFor() : undefined;
    const autonomousSandboxOpt = !customer && autonomousSandboxed ? sandboxFor() : undefined;
    // The transcript archive (spec §6.4): Claude dispatch and replay runs only, never a customer's. The config is read once per run.
    const archiveCfg = deps.archive && !customer && worker !== "codex" ? deps.archive.cfg() : undefined;
    const archiveOn = archiveCfg?.archive.enabled === true;
    const archiveSource = replay ? "replay" : "dispatch";
    const archiveCtx = (sessionId: string): ArchiveCtx => ({
      sessionId, folder: order.folder, project: name, orderId: order.id, source: archiveSource, ...(todoId !== undefined ? { todoId } : {}),
    });
    const holdApproval = trackApprovals(deps.registry, session.id, queuePhase);
    queuePhase("started");
    const readLaunchPlan = privateRuntime?.readLaunchPlan;
    const privatePlanRead = readLaunchPlan && ((path: string, maxBytes: number) => readLaunchPlan(order.folder, path, maxBytes));
    const workspaceAttempt = privateAttempt && Object.freeze({ ...privateAttempt.workspace });
    const checkSdkStart = hooks.beforeSdkStart;
    const beforeSdkStart = checkSdkStart && (() => checkSdkStart(order.id, privatePlanRead, workspaceAttempt));
    assertSdkStartAllowed(beforeSdkStart);
    const workspaceRunDeps = privateRuntime?.runDeps;
    const run = start(
      order,
      {
        // Every compact boundary is recorded (spec C.6), archive on or off; only the PreCompact copy needs the archive.
        onCompacted: (m: { sessionId: string; trigger: string; preTokens: number; postTokens?: number; durationMs?: number }) => compacted(deps.archive ?? { ledger: deps.ledger }, archiveCtx(m.sessionId), m),
        ...(archiveOn
          ? { onPreCompact: (i: { sessionId: string; transcriptPath: string; trigger: "auto" | "manual" }) => preCompact(deps.archive!, archiveCtx(i.sessionId))(i) }
          : {}),
        // The compact-facts line (C.11) is its own switch (`context.compactFacts`): it needs the archive's facts reader, not the archive.
        ...(archiveCfg && deps.contextCfg?.().compactFacts
          ? { onSessionStartCompact: (sessionId: string) => faults.guard("dispatch.compactFacts", () => compactFacts(deps.archive!.facts(archiveCtx(sessionId)), archiveCfg.factsMaxChars), { folder }) }
          : {}),
        onMessage: (t, kind) => {
          lastActivityAt = now();
          workSinceDigest = true;
          if (kind !== "tool") lastNote = t;
          noteRegistry(() => deps.registry.noteOutput(session.id, now()));
          void say(t, undefined, { cause: liveCause() });
        },
        // Liveness pulse on ANY streamed SDK event (partial deltas, tool_use/tool_result, system):
        // a worker mid-generation (e.g. writing a huge file — one long turn, no completed message)
        // keeps this clock fresh, so the stall abort fires only on TRUE silence (BUG 1). It goes to
        // the REGISTRY as well as the local clock — keeping the one true liveness signal private to
        // this function is what left `sessions`, the watchdog and the idle sweep judging a busy
        // worker from a coarser one (docs/adr/0003-…).
        onTurnActive: () => {
          lastActivityAt = now();
          noteRegistry(() => deps.registry.noteTurnActive(session.id, lastActivityAt));
        },
        onHeartbeat: (progress) => {
          lastActivityAt = now();
          noteRegistry(() => deps.registry.noteHeartbeat(session.id, now()));
          if (progress) noteRegistry(() => deps.registry.noteProgress(session.id, now()));
        },
        // An escalation SUSPENDS the worker mid-tool with no SDK events at all, so without marking
        // it the stall monitor would abort a worker that is doing exactly what it was told to do.
        onEscalation: async (reason, signal, call) => {
          const release = holdApproval(reason, now());
          try {
            const asking = liveCause();
            const answer = await patientApproval((signal) => deps.askApproval(replyChat, reason, signal, asking, { project: name, folder, sessionId: session.id }), reason, {
              patience: deps.governor ?? DEFAULT_GOVERNOR_CFG,
              say: (text, priority) => void say(text, priority, { cause: asking }),
              record: (kind, data) => event(kind, { orderId: order.id, folder, data: { project: name, ...data } }),
              signal,
              // The operator's own Deny is a correction (W7 T30); never for customer-driven work.
              onOperatorDeny: call && !deps.autoVerdicts
                ? () =>
                    faults.guard("dispatch.correction", () =>
                      noteDenyCorrection(
                        { ledger: deps.ledger, cfg: deps.corrections, now },
                        {
                          tool: call.tool, input: call.input, project: name, folder, orderId: order.id,
                          ...(todoId !== undefined ? { todoId } : {}),
                          ...(asking ? { threadId: asking.threadId, msgId: asking.msgId } : {}),
                          customer: customer || order.source === "customer" || session.customerDriven === true,
                        },
                      ),
                    )
                : undefined,
            });
            if (answer === "allow" && todoId !== undefined && hooks.onEnd) {
              markApprovedEffect(deps.ledger, todoId, order.id, now());
              effectApproved = true;
            }
            return answer;
          } finally {
            lastActivityAt = now(); // the wait was the operator's, not the worker's
            release(lastActivityAt);
          }
        },
        onRateLimit: (info) => deps.usage?.noteRateLimit(info),
        // ask_operator is attached exactly when postDecision is wired; the native ask is redirected to it (ADR-0049).
        askOperator: !!deps.postDecision || (replay !== undefined && !!deps.replayHooks),
        onEvent: (kind, data) => {
          if (kind === "resume_missing" || kind === "worker_context_launch") pristineFork = false;
          if (kind === "worker_context_launch" && data) return recordWorkerLaunch(deps.ledger, data, { orderId: order.id, folder, cause });
          event(kind, { orderId: order.id, folder, data });
        },
        withWindowBatch: record => deps.ledger.transaction(record),
        onContextWindow: (model, tokens, sid) => { if (sid) { lastSessionId = sid; recordSessionWindow(deps.ledger, sid, model, tokens); } },
        autoApprove: () => deps.trust.isTrusted(folder),
        onAutoApprove: (reason) => {
          deps.ledger.recordAutoApproval(order.id, reason);
          if (todoId !== undefined && hooks.onEnd) effectApproved = true;
          void say(`🔓 auto-approved: ${reason}`, undefined, { cause: liveCause() });
        },
        // One row per governed tool call, under the order and the cause (spec §3.4). Trace only.
        onToolVerdict: deps.trace
          ? (tool, label, verdict) =>
              void faults.guard("dispatch.toolAction", () =>
                deps.ledger.recordToolAction({ orderId: order.id, folder, tool, label, verdict, cause: liveCause(), at: now() }),
              )
          : undefined,
        onTask: (message) => watch?.onTask(message),
        onUsage: (model, usage, mainThread) => {
          watch?.onUsage(model, usage, mainThread);
          if (mainThread !== false) probe?.onUsage();
        },
        onToolUse: (id, toolName, input, shellFolder, mainThread) => {
          pristineFork = false;
          workSinceDigest = true;
          if (!deps.lifecycle?.draining()) finishedBeforeDrain = false; // the task's work went on
          const inputHash = createHash("sha256").update(JSON.stringify(input ?? null)).digest("hex");
          const command = toolName === "Bash" ? (input as { command?: unknown } | undefined)?.command : undefined;
          let isWait = false;
          if (loopExempt.has(toolName)) {
            // Polling a background job with the same input is waiting, not looping.
          } else if (typeof command === "string" && isBoundedWait(command)) {
            isWait = true;
            if (id !== undefined) waitCalls.add(id);
          } else if (id === undefined) {
            // Nothing to pair a result with: count the input alone.
            if (spin.tool(toolName, inputHash)) {
              spinning(`${name} ran the same ${toolName} call ${loopLimit} times in a row in one turn`, toolName, { reason: "tool_loop", tool: toolName });
            }
          } else {
            pendingCalls.set(id, { toolName, inputHash });
          }
          if (!isWait) lastWaitOutput = undefined;
          noProgress?.onToolUse(id, toolName, input);
          watch?.onToolUse(id, toolName, input, mainThread);
          if (!prepared) { planWatch?.onToolUse(id, toolName, input, shellFolder);
          guard?.onToolUse(id, toolName, input, shellFolder); }
          probe?.onToolUse(id, toolName, input);
        },
        onToolResult: (id, isError, text, mainThread) => {
          if (id !== undefined && waitCalls.has(id)) lastWaitOutput = createHash("sha256").update(text ?? "").digest("hex");
          const call = id === undefined ? undefined : pendingCalls.get(id);
          if (call && id !== undefined) {
            pendingCalls.delete(id);
            const seen = createHash("sha256").update(`${call.inputHash}\u0000${text ?? ""}`).digest("hex");
            const spawn = HELPER_SPAWN_TOOL_NAMES.includes(call.toolName);
            const fingerprint = spawn ? `${call.toolName}:${Number(isError)}:${seen}` : undefined;
            if (helper && !early.stop && (spawn || mainThread !== false) && helper(fingerprint)) stopEarly("no_progress", HELPER_STOP);
            if (!early.stop && spin.tool(call.toolName, seen)) {
              spinning(`${name} ran the same ${call.toolName} call ${loopLimit} times in a row in one turn, with the same output each time`, call.toolName, {
                reason: "tool_loop",
                tool: call.toolName,
              });
            }
          }
          const hit = noProgress?.onToolResult(id, isError, text);
          if (hit) onNoProgress(hit);
          watch?.onToolResult(id, isError, mainThread, text);
          if (!prepared) { planWatch?.onToolResult(id, isError);
          guard?.onToolResult(id, isError); }
        },
        // A held plan speaks first (ADR-0036), then the size guard (ADR-0072), then an armed context
        // checkpoint (ADR-0021). The commit finish's turn is the task's tail: a checkpoint that arms in it
        // never steers (ADR-0037); the guard still does (its commit point measures the change).
        // A big run's guard has no opinion (it only measures at the end): it is not a steer.
        contextSteer:
          watch || planWatch || steering || helper
            ? (tool, input, call) => early.stop ? early.stop.summary : (modelTransitionPending && !watch && !steerAllows(folder, tool, input, call?.shellFolder) ? checkpointSteer(0, folder) : undefined) ?? (commitBrief || trailerBrief ? undefined : watch?.steer(tool, input, call)) ?? planWatch?.steer(tool, input, call) ?? steering?.steer(tool, input, call)
            : undefined,
        onTurnComplete: (result) => {
          if (early.stop) return;
          privateTurns++;privateWarm?.onTurnComplete(result);
          lastActivityAt = now();
          spin.turnEnd();
          pendingCalls.clear();
          waitCalls.clear();
          if (spinMark === "tool_loop") clearSpin(); // a tool loop is one turn's
          if (result.sessionId) lastSessionId = result.sessionId;
          lastTurn = result;
          if (!deps.lifecycle?.draining()) {
            const tools = runRef?.tools;
            finishedBeforeDrain =
              result.ok && !result.apiError && (tools?.running().length ?? 0) === 0 && (tools?.liveTasks?.() ?? 0) === 0 && (tools?.liveBackground?.().length ?? 0) === 0;
          }
          const kind = result.sessionConflict ? undefined : result.apiError;
          if (kind) {
            deps.cooldown?.note(kind, now()); // sibling dispatches/loops back off too
            const attempt = apiRetries + 1;
            // Same rule as the gate above: the reserve may cut a BACKGROUND sub-run's retries
            // short, never an operator-originated one — that retry is their own turn still trying.
            if (shouldRetryApi({ kind, attempt, maxRetries, draining: deps.lifecycle?.draining(), throttled: heldByReserve(workClass, deps.meter, now()) })) {
              if (effectApproved) return holdEffect();
              apiRetries = attempt;
              const { delayMs, resetsAt, source } = resolveApiRetryDelayMs({
                attempt,
                rateLimits: deps.usage?.rateLimits(),
                now: now(),
                rand: opts.rand,
                ladder: retryLadder,
                jitterFrac: deps.apiRetryJitterFrac,
              });
              event("api_retry", {
                orderId: order.id,
                folder,
                data: { scope: "dispatch", project: name, kind, attempt, max: maxRetries, delayMs, source, resetsAt },
              });
              // The wait is engine-driven, not the worker hanging: hold off the stall clock for
              // exactly that long, then re-send the brief into the still-open run.
              retryingUntil = now() + delayMs;
              pausedMs += delayMs;
              retryPending = true;
              queuePhase("retry");
              void say(apiRetryNotice(name, attempt, delayMs, resetsAt, maxRetries), undefined, { cause: liveCause() });
              const resend = (reason: WaitEndReason = "timer"): void => {
                if (early.stop) return;
                // An early end (ADR-0060) gives back the rest of the wait: the stall clock and the spin
                // count work again at once, and the wait is not counted as paused time it never was.
                pausedMs -= Math.max(0, retryingUntil - now());
                retryingUntil = now();
                // A wake that came early (todo retry, the limit cleared, the run went on) is not a fresh
                // try at the API: it does not use up one of the run's API retries.
                if (reason !== "timer") apiRetries = Math.max(0, apiRetries - 1);
                lastActivityAt = now();
                retryPending = false;
                if (effectApproved) return holdEffect();
                queuePhase("resumed");
                // Inside the commit finish, the retry re-sends the commit request — never the whole task.
                sendFollowUp(verifyBrief ?? trailerBrief ?? commitBrief ?? apiRetryFollowUp(task), "after-turn");
              };
              const delay = (opts.sleep ?? realSleep)(delayMs);
              // ADR-0060: the wait has a handle — `todo retry` ends it now; the re-send happens once.
              if (deps.apiWaits) deps.apiWaits.hold({ orderId: order.id, kind, provider: runProvider, until: now() + delayMs }, delay, resend);
              else void delay.then(() => resend());
              return; // keep the sub-run open — it hasn't done the work yet
            }
            event("api_giveup", { orderId: order.id, folder, data: { scope: "dispatch", project: name, kind, attempts: apiRetries } });
            void say(apiFailureNotice(name, kind, apiRetries), "alert", { cause: liveCause() });
          } else if (result.ok && deps.apiWaits) {
            // A turn went through (ADR-0060). If this run was held, something else moved it on (the
            // operator's own message, or another brief delivered into it): its re-send goes now, right
            // after this turn — the retry follow-up asks the worker to check what is already done — and
            // never days later. And the account is not limited any more: its other limit holds wake
            // early, each after its own jitter.
            deps.apiWaits.wake(order.id, "went_on");
            if (deps.apiLimitWakeEarly ?? true) {
              const jitterMs = deps.apiLimitWakeJitterMs ?? API_LIMIT_WAKE_JITTER_MS_DEFAULT;
              deps.apiWaits.limitCleared(runProvider, order.id, () => Math.floor((opts.rand ?? Math.random)() * jitterMs));
            }
          }
          if (!result.ok && !retryPending) void privateRuntime?.drain('abort');
        },
        // The brief is done only when the session is settled (no background work left) and nothing
        // is queued — and not while an API retry is about to re-send it.
        onSettled: () => {
          if (early.stop) return;
          lastActivityAt = now();
          if (privateWarm || retryPending || watch?.pending() || (runRef?.queued() ?? 1) !== 0) return;
          if (commitFinishNow()) return; // one follow-up into this same run (ADR-0037); the next settle closes it
          if (questionFinishNow()) return; // a question left in prose becomes a card, once (eticket-v3 #1850)
          if (trailerSet && !trailerSent) {
            // The trailer finish reads git (async), then either follows up or goes on to the verification / close.
            if (trailerChecking) return; // that read's own tail decides
            trailerChecking = true;
            void trailerFinishNow()
              .catch(() => false)
              .then((sent) => {
                trailerChecking = false;
                if (!sent) faults.guard("dispatch.settleTail", settleTail, { folder });
              });
            return;
          }
          settleTail();
        },
        ...(stopHookOn && finish ? { onStop: finish.atStop, stopHookTimeoutS: stopHookTimeoutS(verifyCfgNow!.totalTimeoutMs) } : {}),
        onActivity: (label) => {
          lastActivityAt = now();
          if (label !== "waiting" && label !== "replying") lastActivity = label;
          noteRegistry(() => deps.registry.noteActivity(session.id, label, now()));
        },
      },
      workspaceRunDeps ? (beforeSdkStart ? { ...workspaceRunDeps, beforeSdkStart } : workspaceRunDeps) : {
        ...selectedRunDeps,
        ...(beforeSdkStart ? { beforeSdkStart } : {}),
        ...(requestedOwnWork === "codex" && worker === "subscription" ? { requestedProvider: requestedOwnWork } : {}),
        resume: gatedResume,
        spend: { labels: spendLabels("dispatch") },
        ...(archiveOn && gcAllowed(archiveCfg!, archiveSource) ? { transcriptGc: true } : {}),
        ...(systemAppend !== undefined ? { systemPrompt: { append: systemAppend, excludeDynamicSections: briefsCfg.excludeDynamicSections } } : {}),
        ...(forkResume && gatedResume === forkResume ? { forkSession: true } : {}),
        // Instruction and memory files (ADR-0094): interactive -> none, background -> ask, customer chat -> deny.
        instructionFiles: runInstructionGuard,
        ...(causeGate ? { causeGate } : {}),
        codexDockerSocket: customer || sideKind ? undefined : deps.projects?.[name]?.codexDockerSocket,
        codexNetworkDomains: customer || sideKind === "read-only" ? undefined : deps.projects?.[name]?.codexNetworkDomains,
        restrictedWorkerNetwork: customer,
        // Attach the in-process "neo" MCP server so a dispatched sub-project worker gets the same
        // operator-facing tools a directly-opened project does: `send_file` and — when the frontend
        // wired `postDecision` — `ask_operator` (the ONE way it raises a blocking question). Without
        // this the sub-worker (the most common path — the operator dispatches project work) had no
        // way to ask the operator anything. `dispatch:false` (no recursive dispatch). The sub-worker inherits THIS
        // dispatch's work class, so a sub-dispatch would follow the same originating trigger (inert
        // while recursive dispatch stays off — the invariant holds by construction, not by memory).
        mcpServers: requestedOwnWork === "codex" && sideKind === "read-only" ? {} : neoMcpServers(deps, replyChat, { dispatch: false, ...(sideKind ? { deploySide: true } : {}), workClass, folder, projectName: name, sessionId: session.id, orderId: order.id, cause: liveCause, ...(finish ? { verify: { mode: verifyMode as "observe" | "enforce", frozen, headFolder: order.folder, ...(bugOn && bugCfg ? { ...(todoId !== undefined ? { todoId } : {}), bug: { testGlobs: bugTestGlobs, scratchGlobs: bugCfg.scratchGlobs, maxBytes: bugCfg.bug.causeFileMaxBytes } } : {}), ...(accCfg.workerItems && todoId !== undefined ? { acceptance: { todoId, workKind, ...(verifyBase ? { baseSha: verifyBase } : {}) } } : {}) } } : {}) }),
        ...(teamAgents ? { agents: { ...selectedRunDeps.agents, ...teamAgents } } : {}),
        // The governor denies what this side lane's kind may not do (ADR-0057).
        ...(sessionLane ?? replayLane ? { lane: (sessionLane ?? replayLane)! } : {}),
        ...(customer ? { env: CUSTOMER_ENV, blockOutsideWrites: true, ...(customerSandboxOpt ? { sandbox: customerSandboxOpt } : {}) } : {}),
        ...(autonomousSandboxOpt ? { sandbox: autonomousSandboxOpt } : {}),
      },
    );
    runRef = run;liveRun=run;
    if (early.stop) void stopLiveRun(); // A synchronous worker can emit results before start returns.
    void run.done.then(()=>{sdkSettled=true;},()=>{sdkSettled=true;});
    // The registry's handle delivers a brief's cause with it (spec §4.2), like the pipeline's own.
    const control = {
      ...run,
      followUp: (text: string, timing: FollowUpTiming, c?: Cause) => {
        run.followUp(text, timing);
        if (c) {
          deps.registry.deliver(session.id, c);
          refreshThread(deps, c.threadId);
        }
      },
      held: () => planWatch?.held(),
      ...(privateRuntime && privateContext ? { heldPlanFiles: { refresh: privateRuntime.refresh, read: privateContext.readPlan } } : {}),
      interrupt: async (stop?: RunStop) => {
        await stopLiveRun(stop);
      },
      closed: () => sdkSwitchRequested || run.closed?.() === true,
      switchProvider: () => {
        sdkSwitchRequested = true;
        if (!retryPending && !run.active?.() && (run.queued?.() ?? 0) === 0) run.close();
      },
    };
    dispatchRuns.set(control, guardKey(runInstructionGuard));
    deps.registry.attachControl(session.id, control);

    // Liveness monitor: it protects against a HUNG worker, never a busy one. There is no wall-clock
    // limit (ADR-0007): a dispatch is aborted only when the sub-run has produced no activity for
    // stallMs. Every streamed SDK event counts — partial deltas, subagent messages, task progress,
    // the CLI's tool_progress heartbeat during a long tool — so a worker busy for hours stays alive.
    // The same tick sends the progress digest.
    const sleep = (ms: number) => new Promise<"tick">((res) => setTimeout(() => res("tick"), ms));
    const monitored = Promise.race([run.done, stoppedRun.promise]);
    const doneOrTick = (ms: number) => Promise.race([monitored.then((r) => ({ done: r })), sleep(ms)]);
    // The tick follows the stall limit and the digest interval that are ON (0 = off). Both off: no tick at all.
    const checkMs = livenessCheckMs({ stallMs, progressMs, drainWindowMs: deps.drainWindowMs, lifecycle: deps.lifecycle !== undefined });
    let result: RunResult;
    let timedOut = false;
    try {
      let limit: "stall" | undefined;
      for (;;) {
        const settled = checkMs > 0 ? await doneOrTick(checkMs) : { done: await monitored };
        if (settled !== "tick") {
          result = settled.done;
          break;
        }
        const t = now();
        if (deps.lifecycle?.draining()) verifyAbort.abort(); // a reload does not wait for a verification
        // Progress digest: to the operator's project chat (default priority — the muted DM, never
        // the Decisions group) and into the LIVE dispatcher (never waking it). Only when the worker
        // did something since the last one, so a quiet run sends nothing.
        if (progressMs > 0 && t - lastDigestAt >= progressMs) {
          if (lastActivityAt > lastDigestAt) {
            if (privateRuntime) await privateRuntime.refresh();
            const lastCommit = privateRuntime ? privateRuntime.commitFinishGit.headLine(order.folder) : readCommit(replay?.sealed ? order.folder : folder);
            const counts = workSinceDigest && !deps.registry.get(session.id)?.blockedOn && t >= retryingUntil && !finish?.busy();
            workSinceDigest = false;
            const fp = counts ? spin.digest(digestFingerprint(lastActivity, lastNote, lastCommit, lastWaitOutput)) : { changed: false, spinning: false };
            if (fp.changed && spinMark === "digest") clearSpin();
            if (fp.spinning) {
              const mins = Math.max(1, Math.round((spinDigests * progressMs) / 60_000));
              spinning(`${name} has repeated «${lastActivity ?? "the same step"}» for ${mins} min with no new commit or note`, lastActivity ?? "", { reason: "digest", digests: spinDigests });
            }
            const digest = progressDigest({ project: name, elapsedMs: t - startedAt, activity: lastActivity, lastNote, lastCommit });
            void say(digest, undefined, { kind: "digest", cause });
            try {
              // Under the dispatch's cause: the company turn reading it is filed in this thread.
              await dispatcher.deliver(digest, cause ? { wake: false, cause } : { wake: false });
            } catch {
              // best-effort: a digest that can't be delivered is simply skipped
            }
          }
          lastDigestAt = t;
        }
        // Waiting out an API throttle is a deliberate engine pause, not a hung worker — keep the
        // stall clock fresh through it.
        if (t < retryingUntil) {
          lastActivityAt = t;
          continue;
        }
        // A verification (or its wait for a slot) is the engine working, not a hung worker (spec §6.3).
        if (finish?.busy()) {
          lastActivityAt = t;
          noteRegistry(() => deps.registry.noteActivity(session.id, "verifying", t));
          continue;
        }
        // Waiting for the OPERATOR (a permission escalation, a raised decision) is not the worker
        // being hung — it is the worker doing what it was told. Its clock is the operator's, so the
        // stall window never runs while the block is set.
        if (deps.registry.get(session.id)?.blockedOn) lastActivityAt = t;
        // A running command with a live process, or a backgrounded task, is activity: never abort it.
        if (stallMs > 0 && t - lastActivityAt >= stallMs && runningCallAlive(run.tools?.running() ?? [], deps.procFs ?? realProcFs, run.tools?.liveBackground?.() ?? [])) lastActivityAt = t;
        if (stallMs > 0 && t - lastActivityAt >= stallMs) limit = "stall";
        if (!limit) continue;
        // State the evidence BEFORE acting on it, so a wrong abort is diagnosable from the log
        // alone — including the cheap "this looks like a command sitting on an interactive prompt"
        // read, which is how a `cp -i` hang becomes obvious instead of mysterious.
        // Judge the evidence on THIS decision's own window (the dispatch stall limit), not the
        // display thresholds — a recorded state that disagrees with the abort it explains is worse
        // than none. quietAfterMs keeps its display meaning.
        const evidence = sessionEvidence(deps.registry, session, t, {
          wedgedAfterMs: stallMs,
          quietAfterMs: deps.liveness?.quietAfterMs ?? DEFAULT_LIVENESS_THRESHOLDS.quietAfterMs,
        });
        event("dispatch_stall_evidence", {
          orderId: order.id,
          folder,
          data: {
            project: name,
            limit,
            state: evidence.state,
            inTurn: evidence.inTurn,
            queued: evidence.queued,
            lastActivityMs: t - lastActivityAt,
            lastOutputMs: evidence.lastOutputMs,
            activity: evidence.activity ?? null,
            stdinWait: evidence.stdinWait,
            elapsedMs: t - startedAt,
            pausedMs,
            stallMs,
          },
        });
        // Graceful wrap-up: give the worker a short grace window to commit green work and leave
        // a WIP note (the commit-per-task recovery we used to do by hand), then hard-abort.
        wrappingUp = true;
        sendFollowUp(wrapUpBrief(`dispatch stall limit reached (no activity for ${Math.round(stallMs / 60000)}m)`, graceMs), "after-turn");
        const graced = await doneOrTick(graceMs);
        if (graced !== "tick") {
          result = graced.done; // wrapped up in time — keep the worker's own result
          break;
        }
        timedOut = true;
        await stopLiveRun({ by: { kind: "engine", reason: "no activity (stall limit)" }, code: "stall", at: now() });
        event("dispatch_abort", { orderId: order.id, folder, data: { project: name, workClass, limit } });
        const detail = `no activity for ${Math.round(stallMs / 60000)}m (stall limit)`;
        result = { ok: false, sessionId: "", summary: `timed out: ${detail} — asked to wrap up, then aborted`, costUsd: 0 };
        break;
      }
    } catch (e) {
      if (e instanceof SdkStartRefusal) throw e;
      privateConsumerFailed=true;
      await stopLiveRun();
      result = {ok:false,sessionId:'',summary:e instanceof Error?e.message:String(e),costUsd:0,instructionObservation:'unavailable'};
    }
    if (early.stop) {
      await stopLiveRun();
      result = { ...result, ok: false, summary: early.stop.summary };
    }
    if (result.instructionObservation === 'unavailable') privateConsumerFailed=true;
    // The run is over: a hold it still has can never re-send into it (ADR-0060).
    deps.apiWaits?.drop(order.id);
    // The commit finish's outcome (ADR-0037 §5): the run's end is its FIRST end — the follow-up only
    // adds one line, and a stall or failure inside the follow-up never turns the finished task bad.
    if (privateWarm) { privateWarmComplete=(await privateWarm.done).complete;if(privateWarmComplete && privateTaskEnd && !early.stop) result={...privateTaskEnd,sessionId:result.sessionId,costUsd:result.costUsd,...(result.tokens?{tokens:result.tokens}:{})}; }
    if (privateRuntime) { await privateRuntime.drain(result.ok ? 'complete' : 'abort'); await privateRuntime.runDeps.beforeInstructionEnd?.(); await privateRuntime.refresh(); }
    const finalStatus = commitFinish ? faults.guard("dispatch.commitFinish", () => commitFinish.endWithStatus(), { folder }) : undefined;
    const finished = finalStatus?.outcome ?? (commitFinish?.nudged() ? { kind: "unverified" as const } : undefined);
    const ownDirty = finalStatus?.ownDirty;
    // After a verify follow-up the run's end is the LAST turn's: a stall or reload in the fix turn is a cut, not a settle.
    const verifyFollowed = verifyBrief !== undefined;
    // The trailer finish is a follow-up of the same kind: the run's end stays its first end.
    const tailFollowed = !!finished || trailerSent;
    const finishLine = finished ? `\n${commitFinishLine(finished)}` : "";
    if (tailFollowed && firstEnd && !verifyFollowed && !early.stop) {
      result = { ...firstEnd, sessionId: result.sessionId || firstEnd.sessionId, costUsd: result.costUsd, summary: `${firstEnd.summary}${finishLine}`, ...(result.tokens ? { tokens: result.tokens } : {}) };
      timedOut = false;
    } else if (finished) {
      result = { ...result, summary: `${result.summary}${finishLine}` };
    }
    // The trailer check, once per run (W7 spec §8.4): the event, and a result line for commits still without trailers.
    if (trailerSet && result.ok) {
      const verdict = await trailerCheck();
      if (verdict) {
        event("trailers_checked", { orderId: order.id, folder, data: { project: name, ok: verdict.ok, carried: verdict.carried, missing: verdict.missing } });
        const line = trailerFinishLine(verdict.missing);
        if (line) result = { ...result, summary: `${result.summary}\n${line}` };
      }
    }
    // The guard's end (ADR-0072): the final measure (a late move goes out through sizeUp), and whether the
    // todo runs again as big — it ended in plan first with no plan of its own awaiting the operator.
    const sizeEnd = guard ? faults.guard("dispatch.sizeEnd", () => guard!.end({ planAwaiting: planAwaiting() }), { folder }) : undefined;
    if (sizeEnd?.measured) {
      const m = sizeEnd.measured;
      event("size_measured", { orderId: order.id, folder, data: { project: name, size: sizeEnd.size, files: m.files.size, lines: m.lines, services: [...m.services] } });
    } else if (guard && baseline && !sharesFolder) {
      event("size_measure_failed", { orderId: order.id, folder, data: { project: name, size: guard.size() } });
    }
    // The dispatcher report and dispatch_end share a transaction. The worker outcome
    // survives a report failure and lets boot recovery distinguish finished work.
    // An abnormal end (stall abort, error, crash, API give-up, interrupt) — or a run wrapped up early
    // for an engine reload — says where it stopped, so the dispatcher can resume.
    // A reload that starts inside the commit finish does not cut the task: its first end was a finish.
    const reloading = deps.lifecycle?.draining() === true && (!tailFollowed || verifyFollowed) && !finishedBeforeDrain;
    // Handed off at a safe checkpoint (ADR-0021)? Then the task is not done — it continues fresh.
    const armed = tailFollowed ? undefined : watch?.armed(); // armed in the commit finish's turn: not this task's checkpoint
    const atCheckpoint =
      !!armed && result.ok && !timedOut && !reloading && !watch?.pending() &&
      (prepared ? privateWarmComplete : !handoffDeferred(folder, armed.decision, { ledger: deps.ledger, boundary: "checkpoint", occupancy: armed.occupancy, sessionId: result.sessionId || lastSessionId }));
    // Armed, but the checkpoint could not complete (work appeared after it): the worker was told to
    // stop part-way, so this is NOT a finished task — it ends as a failure that says why.
    const checkpointLost = !!armed && !atCheckpoint && result.ok && !timedOut && !reloading;
    const clean = result.ok && !checkpointLost && !result.sessionConflict;
    // Cause order (ADR-0167): an early stop, then success, then the operator's stop, then the chain below.
    const requested = strongerStop(keptStop, result.stopped);
    // A stall stop asked for from outside ends like the own stall limit; a run that still ended well stays well.
    if (!result.ok && !timedOut && requested?.by.kind === "engine" && requested.code === "stall") {
      timedOut = true;
      result = { ...result, sessionId: result.sessionId || lastSessionId || "", summary: result.summary || `timed out: ${requested.by.reason}` };
    }
    const operatorStop = !early.stop && !(clean && !timedOut && !reloading) && requested?.by.kind === "operator" ? requested : undefined;
    const ok = clean && !operatorStop;
    if (operatorStop && !result.sessionId && lastSessionId) result = { ...result, sessionId: lastSessionId };
    const stop = !operatorStop && (timedOut || !ok || reloading) ? stopPoint() : undefined;
    // Why it ended badly, from facts only (ADR-0027) — the todo queue decides retry vs failed from this.
    const good = ok && !timedOut && !reloading;
    const finalObservationUnavailable = !!dispatchAttempt && result.instructionObservation === 'unavailable';
    const forkFailure = result.resumeMissing && forkResume
      ? pristineFork && !result.sessionId && !effectApproved && result.costUsd === 0 ? "resume_missing" : "effect_unknown"
      : undefined;
    const failure = early.stop ? early.stop.failure : operatorStop ? STOPPED_BY_OPERATOR : good
      ? undefined
      : result.sessionConflict ? SESSION_CONFLICT_FAILURE : finalObservationUnavailable ? 'observation' : reloading ? "reload" : timedOut ? "stall" : checkpointLost ? "checkpoint" : !result.ok && result.apiError ? `api:${result.apiError}` : forkFailure;
    const sized = (text: string): string => (good && sizeEnd?.planWaits ? `${text}\n${PLAN_WAITS_TEXT}` : text);
    // A raw SDK diagnostic is never the operator's sentence; the run-end event keeps it.
    const said = plainRunError(result.summary);
    const summary = operatorStop
      ? `${operatorStopLine(operatorStop, now())}${todoId !== undefined ? ` — /todo retry ${todoId} runs it again` : ""}`
      : atCheckpoint
      ? `handed off at a safe checkpoint (${Math.round(armed!.occupancy * 100)}% of the context window) — the task continues in a fresh session`
      : checkpointLost
        ? `stopped at a context checkpoint (${Math.round(armed!.occupancy * 100)}%) that could not complete — uncommitted changes appeared after it; Neo's handoff note may be partial, dispatch it again to continue`
        : reloading
        ? `${said || (result.ok ? "done" : "failed")} (wrapped up early for an engine reload — ${hooks.onEnd ? "its todo queue re-runs it" : "resume it after the restart"})`
        : sized(said);
    const stopLine = stop ? formatStopPoint(stop) : "";
    const line =
      (ok ? `${name} finished: ${summary || "done"}` : `${name}: ${summary || "failed"}`) +
      (stopLine ? `\n${stopLine}` : "");
    // A quick order that ended well tells the operator 2–3 lines (ADR-0072); the dispatcher report and
    // the ledger keep the full text, and a failure is never cut.
    const operatorLine = good && guard?.size() === "quick" ? clampResult(line, sizesCfg.quick.resultMaxLines, resultRef(deps, cause)) : line;
    // Verified done (WCCA W1, spec §6.3, §4.1): how the run ended, from facts only, then the verdict. Enforce: the last
    // verification decides. Observe: the head and tree are read now and the verification runs after `onEnd`.
    const runEnd: RunEnd = codexReadOnly
      ? { kind: "no_task_end", why: "no_report_tool" }
      : atCheckpoint
        ? { kind: "no_task_end", why: "handed_off" }
        : planAwaiting()
          ? { kind: "no_task_end", why: "plan_held" }
          : deps.ledger.openDecisionsForOrder(order.id).length > 0
            ? { kind: "no_task_end", why: "decision_open" }
            : good ? { kind: "settled" } : { kind: "cut", failure: failure ?? "error" };
    const pendingVerifyEnd = finish ? faults.guard("dispatch.verifyEnd", () => finish.end(runEnd), { folder }) : undefined;
    const vEnd = await pendingVerifyEnd?.catch((error) => {
      faults.report("dispatch.verifyEnd", error, { folder });
      return undefined;
    });
    if (dispatchAttempt && vEnd?.observe) pendingObservation=vEnd.observe;
    if(verifying && (!vEnd || vEnd.verdict?.unavailable || vEnd.last?.result==='unavailable'))privateConsumerFailed=true;
    if(verifying && verifyMode==='enforce' && runEnd.kind==='settled' && (vEnd?.claim?.status==='ready' || vEnd?.claim?.status==='no_change_needed') && !vEnd.last)privateConsumerFailed=true;
    // Fail closed: a verifying order whose finish could not be made or ended never reads as verified.
    const verifyFault = verifying && verifyMode === "enforce" && (finalObservationUnavailable || (!vEnd && runEnd.kind !== "no_task_end"));
    const enforceVerdict =
      verifyMode !== "enforce" ? undefined
        : verifyFault ? { verdict: "blocked" as OrderVerdict, reason: finalObservationUnavailable ? "final engine observations unavailable" : "verification could not run (an engine fault, reported)", unavailable: true as const }
          : vEnd?.verdict;
    const claimNow = vEnd?.claim;
    const todoVerdict: TodoVerdictEnd | undefined = enforceVerdict
      ? {
          verdict: enforceVerdict.verdict, reason: enforceVerdict.reason, ...(claimNow ? { claim: claimNow.status } : {}),
          ...(enforceVerdict.unavailable ? { unavailable: true as const } : {}), ...(vEnd?.last?.id !== undefined ? { verificationId: vEnd.last.id } : {}),
        }
      : undefined;
    const verdictText = todoVerdict ? verdictLine({ verdict: todoVerdict.verdict, reason: todoVerdict.reason, ...(claimNow ? { claim: claimNow.status } : {}), ...(vEnd?.headSha ? { headSha: vEnd.headSha } : {}) }, "enforce") : undefined;
    const lintText = todoVerdict && vEnd?.last ? lintLine(vEnd.last.findings, (deps.verify?.cfg() ?? DEFAULT_VERIFY_CFG).lintLineMax) : undefined;
    /** The enforce lines under the result: the verdict, then the lint findings. The dispatcher report carries them too. */
    // ADR-0115 1.6 no silent end: in observe, a settled or cut run with no claim says so under its result line.
    const silentEnd = verifying && verifyMode === "observe" && !!finish && !claimNow && (runEnd.kind === "settled" || runEnd.kind === "cut") &&
      (deps.verify?.cfg() ?? DEFAULT_VERIFY_CFG).observeUnreportedLine === true;
    const unreportedText = silentEnd ? `report: none — unreported${runEnd.kind === "cut" ? ` (run cut: ${runEnd.failure ?? "error"})` : ""}` : undefined;
    // The operator ended the run: a verdict on the unfinished work is recorded, not reported.
    const verifyTail = operatorStop ? "" : verdictText ? `\n${verdictText}${lintText ? `\n${lintText}` : ""}` : unreportedText ? `\n${unreportedText}` : "";
    const badVerdict = !operatorStop && !!todoVerdict && BAD_VERDICTS.includes(todoVerdict.verdict);
    // The run is over: every brief delivered into it is answered (spec §5). Read before the entry
    // may be removed below.
    const answered = new Set<number>(cause ? [cause.threadId] : []);
    let commitsMarked: Promise<void> | undefined;
    faults.guard("dispatch.endTurn", () => deps.registry.endTurn(session.id, { all: true }).forEach((c) => answered.add(c.threadId)));
    clearSpin(); // the run is over: nothing is spinning any more
    try {
      const provider = result.provider ?? worker;
      if (result.sessionId) deps.registry.setSdkSessionId(session.id, result.sessionId, provider);
      const endObservation = recordFinishedOrder(deps.ledger, order, {
        status: operatorStop ? "stopped" : ok ? "done" : "error", summary: ok ? said : summary,
        sessionId: result.sessionId, provider, readHead: readPrivateHead,
        facts: verifying ? {
          ...(claimNow ? { claim: claimNow } : {}),
          ...(enforceVerdict ? { verdict: enforceVerdict.verdict, verdictReason: enforceVerdict.reason } : {}),
          ...(vEnd?.headSha ? { headSha: vEnd.headSha } : {}),
          ...(vEnd?.last?.id !== undefined ? { verificationId: vEnd.last.id } : {}),
          ...(result.tokens ? { tokens: result.tokens } : {}),
        } : undefined,
      });
      if (!privateRuntime) commitsMarked = runCommits?.mark(cause, endObservation);
      // The rules block is durable on this Codex thread from now on (spec §5.3).
      if (result.sessionId && provider === "codex" && carrier === "system" && !parts.resumedCodexThread) {
        event("codex_rules_in_thread", { orderId: order.id, folder, data: { sessionId: result.sessionId, rulesHash: rulesHash(ruleOpts) } });
      }
    } catch {
      // observer/bookkeeping errors must not surface into the worker path
    }
    try {
      let note: string | undefined;
      try {
        note = hooks.resultNote?.(good, failure, sizeEnd);
      } catch {
        note = undefined; // the queue's note is extra — the result itself must still be queued
      }
      const report = dispatchResultText({ project: name, ok, summary, stop, ref: resultRef(deps, cause) }) + verifyTail +
        (operatorStop ? "\nThe operator stopped this run. Do not retry it or send the task again unless the operator asks." : "");
      recordDispatchEnd(deps.ledger, {
        orderId: order.id, sessionId: result.sessionId || undefined, folder, cause,
        // workClass + costUsd together are what lets the meter report interactive vs background spend.
        data: { project: name, workClass, ok, timedOut, costUsd: result.costUsd, apiError: result.apiError, ...(result.tokens ? { tokens: result.tokens } : {}), ...(checkpointLost ? { checkpointLost: true } : {}), ...(said !== result.summary ? { error: result.summary } : {}), ...(enforceVerdict ? { verdict: enforceVerdict.verdict } : {}), ...(claimNow ? { claim: claimNow.status } : {}) },
      }, customer ? undefined : { project: name, text: note ? `${report}\n${note}` : report, at: now() });
    } catch (error) {
      faults.report("dispatch.report", error, { orderId: order.id });
    }
    try {
      if (operatorStop || timedOut || !result.ok) {
        // A dead run must not linger: an "error" session is invisible to findByFolder (never
        // reused) and to sweepIdle (never reaped), so it would sit as a zombie and force the next
        // dispatch to register "<name>-2", "-3", … Remove it; the ledger keeps the error outcome,
        // and any sdkSessionId was persisted above for resume.
        deps.registry.remove(session.id);
      } else {
        // A side lane is single-brief: it closes with its run and frees its name (ADR-0057).
        if (prepared || sideKind) deps.registry.remove(session.id);
        else deps.registry.setStatus(session.id, "idle");
        deps.registry.touch(session.id, now());
        deps.registry.noteBlocked(session.id, undefined); // the run is over — nothing is blocked
        deps.registry.detachControl(session.id);
      }
    } catch {
      // observer/bookkeeping errors must not surface into the worker path
    }
    // The run ended at a task boundary: hand the session off now, while its cache is warm, if it is
    // above the sweet spot — tracked, so the todo queue's next release waits for it (ADR-0021).
    let continuation: string | undefined = prepared && atCheckpoint ? continuationBrief(task) : undefined;
    if (policy && !reloading && !timedOut && !operatorStop) {
      try {
        const entry = deps.registry.get(session.id);
        const sid = result.sessionId || lastSessionId;
        const handoff = opts.handoff ?? runHandoff;
        const handoffDeps = { registry: deps.registry, ledger: deps.ledger, dispatchOrderId: continuity ? order.id : undefined, runDeps: profileDeps(providerCfg, "handoff", { ...handoffGuardBase(workClass, customer, providerCfg), spend: { labels: spendLabels("handoff") } }), notify };
        let work: Promise<unknown> | undefined;
        if (atCheckpoint && armed) {
          const target: SessionInfo = { ...(entry ?? session), sdkSessionId: sid };
          const at = { ...handoffDeps, ...(armed.transition || armed.decision.reason === "absolute-checkpoint" ? { requireContinuity: true } : {}), decision: armed.decision, boundary: "checkpoint" as const, next: () => sizeEnd?.requeue ? "re-queued as big — it runs again with the full flow: plan first" : "the task continues in a fresh session" };
          // The worker wrote its note in its own context — no extra handoff turn, unless it did not.
          work = noteStamp(folder) !== noteAtArm ? Promise.resolve(completeHandoff(target, policy, at, { before: noteAtArm, occupancy: armed.occupancy })) : handoff(target, policy, at);
          if (!sizeEnd?.requeue) continuation = continuationBrief(task);
        } else if (entry && result.ok && sid && !watch?.pending()) {
          const sig = measureGate(sid, policy);
          const ttlMs = effectiveCacheTtlMs(deps.ledger.listCacheObservations(policy.cacheObsWindow ?? CACHE_OBS_WINDOW), policy);
          const decision = decideContext(sig, policy, ttlMs, { boundary: "settled" });
          if (decision.verdict !== "keep" && !handoffDeferred(folder, decision, { ledger: deps.ledger, boundary: "settled", occupancy: sig.occupancy, sessionId: sid })) {
            // The task is done: say — and do — what happens next, from the note and this run's open
            // decisions (ADR-0029). Never a bare "the next session starts from the note".
            const next = (note: string): string | undefined => {
              const n = nextAfterHandoff({ note, openDecisions: deps.ledger.openDecisionsForOrder(order.id) });
              const told = hooks.onHandoff?.({ orderId: order.id, next: n, note, ...(sizeEnd ? { size: sizeEnd } : {}) });
              if (told) return told;
              return n.kind === "continue"
                ? "the next dispatch to this project starts from Neo's note"
                : n.kind === "blocked"
                  ? `paused: waiting on decision #${n.decision.id.slice(0, 8)} — ${n.decision.question} (answering it resumes the project)`
                  : n.kind === "plan"
                    ? planWaitTail(n.decision)
                    : "done, idle";
            };
            work = handoff({ ...entry, sdkSessionId: sid }, policy, { ...handoffDeps, ...(decision.reason === "absolute-checkpoint" ? { requireContinuity: true } : {}), decision, boundary: "settled", next });
          }
        }
        if (work) {
          // Tracked, not awaited: the operator's result goes out now; the next dispatch's gate waits.
          trackHandoff(folder, work, handoffHoldMs(policy));
          faults.contain("dispatch.handoff", work, { project: name, orderId: order.id, folder });
        }
      } catch {
        // observer only — the report below must still go out
      }
    }
    // A replay posts no plan card: each plan file it wrote counts as one intervention (spec §10.2), read before its worktree goes.
    if (replay && deps.replayHooks) {
      const counter = deps.replayHooks;
      faults.guard("dispatch.replayPlans", () => counter.plans(changedPlanFiles(order.folder, replay.baseSha, (deps.plans ?? DEFAULT_PLANS_CFG).paths).length), { folder });
    }
    // Plans the run wrote go to the operator (ADR-0019) — their own detached unit, so a slow card
    // post never holds up the result below.
    let postSettledPlans: (() => void) | undefined;
    if (deps.postPlan) {
      const run = { project: name, folder, startSha: planStart, cause, orderId: order.id, chatId: replyChat, ...(movedToBig() ? { forceApproval: true } : {}) };
      const planDeps = { ...deps, verifyCfg: deps.verify?.cfg() };
      // After the cards the run already started posting (ADR-0036), so a run end never races them.
      const plansWork = async () => {
        await planWatch?.settled();
        await onRunEndPlans(privateContext ? planDepsFrom({...planDeps,readPlan:privateContext.readPlan,planFileFacts:privateContext.planFileFacts,changeFacts:privateContext.changeFacts},deps.plans) : planDepsFrom(planDeps, deps.plans), {...run,folder:order.folder}, { paths: planWatch?.paths() ?? [] });
      };
      const postPlans = (work: () => Promise<void>) =>
        faults.contain("dispatch.plans", work, { project: name, orderId: order.id, folder });
      if (prepared) await plansWork();
      else if (todoId !== undefined && verifyMode !== "off" && good && !continuation) {
        // Wait for queue settlement, observed verification and commit attribution before offering
        // another build from artifacts written by this implementation. Existing size-guard holds
        // still post on their original schedule.
        if (sizeEnd?.planWaits) postPlans(plansWork);
        postSettledPlans = () => postPlans(async () => {
          await commitsMarked;
          if (sizeEnd?.planWaits) await reconcilePlanExecutions(planDepsFrom(planDeps, deps.plans), order.folder, order.id);
          else await plansWork();
        });
      } else postPlans(plansWork);
    }
    try {
      // A dispatched job's finish is a RESULT the operator wants notified (Decisions group); a failure
      // is an ALERT they must also see (Decisions). Both reach the unmuted group — never the muted DM.
      // The frontend prepends the single priority accent (✅/🔴) — no per-call-site glyph (Feature 2).
      // Plan v2 Q.1: the result links its evidence (enforce and off; observe sends it after the check below).
      const evidenceNow = vEnd?.observe || customer || replay ? undefined
        : await resultEvidence(deps, { orderId: order.id, ...(todoId !== undefined ? { todoId } : {}), project: name, workKind: opts.workKind ?? "feature", mode: verifying ? verifyMode : "off",
            ...(todoVerdict ? { verdict: { verdict: todoVerdict.verdict, reason: todoVerdict.reason } } : {}), ...(claimNow ? { claim: claimNow } : {}),
            ...(vEnd?.last ? { last: vEnd.last } : {}), costUsd: result.costUsd, ...(result.tokens ? { tokens: result.tokens } : {}), ...(commitsMarked ? { commitsMarked } : {}) });
      faults.contain("dispatch.result", async () => {
        await say(operatorLine + verifyTail + (evidenceNow ? `\n📎 ${evidenceNow.line}${evidenceNow.path ? " (file sent)" : ""}` : ""), (ok || operatorStop) && !badVerdict ? "result" : "alert", { kind: "result", cause });
        if (evidenceNow) await sendEvidenceFile(deps, replyChat, evidenceNow, folder);
        if (finished?.kind === "still" || finished?.kind === "unverified") await say(`⚠️ ${name}: ${commitFinishLine(finished)}`, "alert", { cause });
      }, { orderId: order.id });
    } catch {
      // the operator line is best-effort; the dispatcher report below must still go out
    }
    for (const threadId of answered) refreshThread(deps, threadId);
    // The dispatcher ALWAYS gets the final result: deliver the inbox now (waking an idle company);
    // whatever cannot be delivered yet stays queued for the next flush.
    flushReports();
    // A `code` side lane's worktree goes now (kept when dirty); the queue merges or raises the branch.
    const laneEnd = closeWorktree();
    cleanScratch();
    // The result is recorded and delivery has begun. Release the next brief (ADR-0008).
    // The order's reviewer may not have a verdict yet. Land commit attribution before the
    // todo settles so an old plan tap can distinguish implemented work from a new review.
    if (postSettledPlans && vEnd?.observe) {
      try { await commitsMarked; } catch { /* observer only */ }
    }
    try {
      await deliverEnd({ orderId: order.id, ok: good, summary, ...(continuation ? { continuation } : {}), ...(failure ? { failure } : {}), ...(operatorStop ? { stopped: operatorStop } : {}), ...(laneEnd ? { lane: laneEnd } : {}), ...(sizeEnd ? { size: sizeEnd } : {}), ...(todoVerdict ? { verdict: todoVerdict } : {}), ...(ownDirty ? { ownDirty } : {}) });
    } catch {
      // observer only
    }
    // Observe (spec §6.3): the todo queue has heard today's end, so the verification may start now. When it ends the
    // outcome row is updated and ONE line goes out under the order's cause, only when the claim and the verdict differ.
    releaseObserve();
    if (vEnd?.observe) {
      const pending = vEnd.observe;
      const checking = vEnd.claim?.status === "ready" || vEnd.claim?.status === "no_change_needed";
      if (checking) queuePhase("verifying");
      const observeLine = (o: Awaited<typeof pending>): void => {
        if (o.verdict?.unavailable || o.last?.result==='unavailable') privateConsumerFailed=true;
        if (!o.verdict) {
          if (checking) queuePhase("closed");
          return;
        }
        deps.ledger.setOrderEnd(order.id, {
          verdict: o.verdict.verdict, verdictReason: o.verdict.reason,
          ...(o.last ? { headSha: o.last.headSha } : {}), ...(o.last?.id !== undefined ? { verificationId: o.last.id } : {}),
        });
        if (checking) queuePhase(o.verdict.verdict === "ready" || o.verdict.verdict === "no_change_needed" ? "verified" : "closed");
        // The result line already said "report: none — unreported" (ADR-0115 1.6): no second line for the same fact.
        if (silentEnd && o.verdict.verdict === "unreported" && !vEnd.claim) return;
        const text = verdictLine({ verdict: o.verdict.verdict, reason: o.verdict.reason, ...(vEnd.claim ? { claim: vEnd.claim.status } : {}), ...(o.last ? { headSha: o.last.headSha } : {}) }, "observe");
        if (text) faults.contain("dispatch.observedVerdict",
          () => say(`🔎 ${name}${todoId !== undefined ? ` #${todoId}` : ""}: ${text}`, undefined, { cause }), { orderId: order.id });
      };
      const observeWork = (async () => {
        const observed = await pending;
        const o = finalObservationUnavailable ? {...observed,verdict:{verdict:'blocked' as OrderVerdict,reason:'final engine observations unavailable',unavailable:true as const}} : observed;
        if (!operatorStop) observeLine(o);
        postSettledPlans?.();
        // Plan v2 Q.1: the evidence goes out after the check, with the observed verdict.
        if (!customer && !replay) {
          const ev = await resultEvidence(deps, { orderId: order.id, ...(todoId !== undefined ? { todoId } : {}), project: name, workKind: opts.workKind ?? "feature", mode: "observe",
            ...(o.verdict ? { verdict: { verdict: o.verdict.verdict, reason: o.verdict.reason } } : {}), ...(vEnd.claim ? { claim: vEnd.claim } : {}),
            ...(o.last ? { last: o.last } : {}), costUsd: result.costUsd, ...(result.tokens ? { tokens: result.tokens } : {}), ...(commitsMarked ? { commitsMarked } : {}) });
          if (ev) faults.contain("dispatch.observedEvidence", () => sendEvidenceFile(deps, replyChat, ev, folder), { orderId: order.id });
        }
      })();
      if (dispatchAttempt) await settleAttempt(verifyMode==='off'?'not_required':'complete',observeWork);
      else faults.contain("dispatch.observeEnd",observeWork,{folder,orderId:order.id});
    } else {
      postSettledPlans?.();
      if (dispatchAttempt) await settleAttempt(verifyMode==='off'?'not_required':'complete');
    }
  })().catch(async (e) => {
    await stopLiveRun();
    if (endDelivered) {faults.report('dispatch.finalization',e,{folder,orderId:order.id});return;}
    // A throw BEFORE the run produced a result (start() failing to launch the worker, a ledger write
    // before the supervised wait). Every step after the result is guarded, so this runs at most once
    // and never after onEnd. Without it the session stays "running" with no handle and the todo stays
    // "running", so the project — and its whole queue — is wedged until a restart. Close it out as a
    // failed run through the same exits a normal end uses.
    if (privateRuntime) { try { await privateRuntime.drain('abort');await privateRuntime.refresh(); } catch {} }
    const operatorStop = keptStop?.by.kind === "operator" ? keptStop : undefined;
    const refusal = e instanceof SdkStartRefusal ? e : undefined;
    const summary = operatorStop ? operatorStopLine(operatorStop, now()) : refusal?.message ?? `failed to start: ${e instanceof Error ? e.message : String(e)}`;
    const failure = operatorStop ? STOPPED_BY_OPERATOR : refusal?.reason ??
      (runProvider === "codex" && isCodexWriterConflict(summary) ? SESSION_CONFLICT_FAILURE : "launch");
    try {
      recordFinishedOrder(deps.ledger, order, { status: operatorStop ? "stopped" : "error", summary, readHead: readPrivateHead });
      recordDispatchEnd(deps.ledger, {
        orderId: order.id, folder, cause, data: { project: name, workClass, ok: false, timedOut: false, costUsd: 0 },
      }, customer ? undefined : {
        project: name, text: dispatchResultText({ project: name, ok: false, summary, ref: resultRef(deps, cause) }), at: now(),
      });
    } catch (error) {
      faults.report("dispatch.reportLaunchFailure", error, { orderId: order.id });
    }
    const answered = new Set<number>(cause ? [cause.threadId] : []);
    try {
      deps.registry.endTurn(session.id, { all: true }).forEach((c) => answered.add(c.threadId));
      deps.registry.remove(session.id);
    } catch {
      // observer only
    }
    faults.contain("dispatch.launchAlert", () => say(`${name}: ${summary}`, operatorStop ? "result" : "alert", { kind: "result", cause }), { orderId: order.id });
    flushReports();
    for (const threadId of answered) refreshThread(deps, threadId);
    const laneEnd = closeWorktree();
    cleanScratch();
    try {
      await deliverEnd({ orderId: order.id, ok: false, summary, failure, ...(operatorStop ? { stopped: operatorStop } : {}), ...(laneEnd ? { lane: laneEnd } : {}) });
    } catch {
      // observer only
    }
    releaseObserve();
    if (dispatchAttempt) await settleAttempt('unavailable');
  });

  if (customer) {
    return `started as a customer session (${sideKind}) of ${project}, named ${name}; its lines and its result go to the operator.`;
  }
  if (sideKind) {
    return (
      `started as a side lane (${sideKind}) of ${project}, named ${name}, beside its main task — ` +
      `it runs now in its own session; its output streams to the operator and you get its result when it ends.`
    );
  }
  return `dispatched to ${name} — running in the background with no time limit; its output streams to the operator, you get a progress digest every few minutes, and you will receive its result as a follow-up message when it ends.`;
  } finally {
    if (reservePreparation) preparing.delete(preparationKey);
  }
}

/** The `lane` / `kind` arguments of the `dispatch` and `todo` tools (ADR-0057). */
const LANE_ARG = z.enum(["side", "queue"]).optional().describe('"side" = run beside a busy project\'s main task (needs `kind`); "queue" (default) = wait in its main queue');
const KIND_ARG = z.enum(CHIEF_LANE_KINDS).optional().describe("what a side lane does: ops | test | read-only | code — the engine enforces it");
/** The `size` argument of the `dispatch` and `todo` tools (ADR-0072). */
const SIZE_ARG = z.enum(ORDER_SIZES).optional().describe("quick | standard | big — how much process the worker runs (see Size in the dispatch description); no size = big");
/** The lane fields the todo queue takes from a tool call: only a side lane with its kind. */
function laneArgs(a: { lane?: "side" | "queue"; kind?: LaneKind }): { lane?: "side"; kind?: LaneKind } {
  return a.lane === "side" && a.kind ? { lane: "side", kind: a.kind } : {};
}

/** The ref of a result's thread, for the dispatcher's `[dispatch result · m4g2]` (trace only). */
/** A quick result for the operator (ADR-0072 §8): at most `max` lines, then a pointer to the full text. */
export function clampResult(text: string, max: number, ref?: string): string {
  const lines = text.split("\n");
  if (lines.length <= max) return text;
  return `${lines.slice(0, max).join("\n")}\n… (the full result is in ${ref ? `thread ${ref}` : "the dispatcher's report"})`;
}

function resultRef(deps: Pick<DispatchDeps, "trace">, cause: Cause | undefined): string | undefined {
  return cause && deps.trace ? deps.trace.ref(cause.threadId) : undefined;
}

/** Plan v2 Q.1: the evidence of a code order, from facts the engine already has (the order's verifications, its run
 *  commits, the claim and the run's spend). Written to one file under the verification evidence store (outside every
 *  project folder) when that store is an absolute path and a file channel exists. Undefined when the knob is off or the
 *  order is not a code order. Never throws: evidence is extra, the result must still go out. */
async function resultEvidence(
  deps: Pick<DispatchDeps, "resultEvidence" | "ledger" | "verify" | "sendFile">,
  p: {
    orderId: string; todoId?: number; project: string; workKind: WorkKind; mode: "off" | "observe" | "enforce";
    verdict?: { verdict: string; reason: string }; claim?: Claim; last?: Verification; costUsd: number; tokens?: RunTokens;
    commitsMarked?: Promise<void>;
  },
): Promise<{ line: string; path?: string } | undefined> {
  try {
    const cfg = deps.resultEvidence?.();
    if (!cfg?.enabled) return undefined;
    try { await p.commitsMarked; } catch { /* the commits read below says what was recorded */ }
    const list: Verification[] = deps.ledger.verificationsForOrder(p.orderId);
    if (p.last && !(p.last.id !== undefined && list.some((v) => (v as { id?: number }).id === p.last!.id))) list.push(p.last);
    const commits = deps.ledger.runCommitsForOrder(p.orderId).map((c) => ({ sha: c.sha, committedAt: c.committedAt }));
    const built = buildEvidence({
      project: p.project, orderId: p.orderId, ...(p.todoId !== undefined ? { todoId: p.todoId } : {}), workKind: p.workKind, mode: p.mode,
      ...(p.verdict ? { verdict: p.verdict } : {}), ...(p.claim ? { claim: p.claim } : {}), verifications: list, commits,
      spend: { costUsd: p.costUsd, ...(p.tokens ? { tokens: p.tokens } : {}) }, locales: cfg.uiLocales,
    }, cfg);
    if (!built) return undefined;
    const store = deps.verify?.cfg().evidenceDir;
    if (!deps.sendFile || !store || !isAbsolute(store)) return { line: built.line };
    const dir = join(store, `result-${p.orderId.replace(/[^A-Za-z0-9_-]/g, "_")}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "evidence.md");
    writeFileSync(path, built.text, { mode: 0o600 });
    return { line: built.line, path };
  } catch (e) {
    faults.report("dispatch.evidence", e, { orderId: p.orderId });
    return undefined;
  }
}

async function sendEvidenceFile(deps: Pick<DispatchDeps, "sendFile">, chatId: number, ev: { line: string; path?: string }, folder: string): Promise<void> {
  if (!ev.path) return;
  try { await deps.sendFile?.(chatId, ev.path, ev.line); } catch (e) { faults.report("dispatch.evidenceFile", e, { folder }); }
}

/** Send a file the worker produced, but only if `path` is inside `folder`. Returns a status string. */
export async function sendProjectFile(
  deps: { sendFile?: (chatId: number, path: string, caption?: string) => void | Promise<void> },
  chatId: number,
  folder: string,
  path: string,
  caption?: string,
  /** Called once the file was handed to the channel (the trace's `file` line). */
  onSent?: () => void,
  /** The plan registry (ADR-0019): a plan path is sent as its plan card, once per content version. */
  plan?: { deps: PlanDeps; run: PlanRun },
): Promise<string> {
  let root: string;
  try {
    root = realpathSync(resolve(folder));
  } catch {
    return `refused: project folder does not exist`;
  }
  // Lexical pre-check: reject obvious traversal before touching the filesystem.
  const lexAbs = resolve(folder, path);
  if (lexAbs === root || !lexAbs.startsWith(root + sep)) return `refused: ${path} is outside project`;
  // Symlink-safe check: resolve symlinks for existing paths and re-verify confinement.
  let abs: string;
  try {
    abs = realpathSync(lexAbs);
  } catch {
    return `not found: ${path}`;
  }
  if (abs === root || !abs.startsWith(root + sep)) return `refused: ${path} is outside project`;
  if (!statSync(abs).isFile()) return `refused: ${path} is not a regular file`;
  if (plan) {
    const offered = await offerPlanFile(plan.deps, { ...plan.run, path: relative(root, abs) });
    if (offered.handled) return offered.text;
  }
  await deps.sendFile?.(chatId, abs, caption);
  onSent?.();
  return `sent ${path}`;
}

/** Raise a blocking operator DECISION and post it to the Decisions channel, returning its id. The
 *  ONE path behind every blocking-question gesture — the `ask_operator` MCP tool AND the serviced
 *  native `AskUserQuestion` — so both enqueue a durable, tracked decision, post the tappable keyboard
 *  the same way, and record the sent message id (so a plain reply resolves the exact decision). Pass
 *  `spec` for a structured multi-question / multi-select ask, or `options` for a flat single choice.
 *  When no `postDecision` is wired (customer/ingress path — the firewall), the decision is still
 *  queued (surfaced by /decisions + the secretary digest), just not posted to a channel. */
export async function raiseOperatorDecision(
  deps: Pick<DispatchDeps, "ledger" | "postDecision"> & Partial<Pick<DispatchDeps, "registry" | "trace">>,
  params: {
    project?: string;
    folder?: string;
    orderId?: string;
    chatId: number;
    question: string;
    options?: string[];
    spec?: StructuredAsk;
    /** Injectable clock for the blocked-since stamp (tests). */
    now?: () => number;
    /** The operator message (and thread) the raising work answers: the decision lands in that
     *  thread, which then reads "waiting" (spec §5). */
    cause?: Cause;
    /** The raising session, when known: it is the one marked blocked (a side lane is never the folder's
     *  main session, ADR-0057). Absent → the folder's main session. */
    sessionId?: string;
  },
): Promise<string> {
  const id = deps.ledger.openDecision({
    cause: params.cause,
    kind: "decision",
    project: params.project,
    folder: params.folder,
    orderId: params.orderId,
    chatId: params.chatId,
    question: params.question,
    options: params.options,
    spec: params.spec,
  });
  // The decision is a line of its thread (spec §4.3): recorded, its card carries the thread's ref, and
  // the posted card is bound to the line so a reply to it joins the thread. Best-effort (ADR-0010).
  const trace = deps.trace;
  const cause = params.cause;
  const lineId =
    trace && cause
      ? faults.guard("dispatch.decisionLine", () =>
          trace.outbound({ chatId: params.chatId, text: params.spec ? decisionBody(params.spec) : params.question, cause, kind: "decision", project: params.project, folder: params.folder, orderId: params.orderId }),
        )
      : undefined;
  const ref = trace && cause ? trace.ref(cause.threadId) : undefined;
  const posted = await deps.postDecision?.({ id, project: params.project, folder: params.folder, ...(ref ? { ref } : {}) }, params.question, params.options, params.spec);
  if (posted) deps.ledger.setDecisionMessage(id, posted.chatId, posted.messageId);
  if (posted && trace && lineId !== undefined) faults.guard("dispatch.decisionBind", () => trace.bindChannel(lineId, posted.chatId, posted.messageId));
  deps.ledger.recordEvent("decision_raised", {
    orderId: params.orderId,
    folder: params.folder,
    cause: params.cause,
    data: { project: params.project, id, structured: !!params.spec, options: params.options?.length ?? 0, posted: !!posted },
  });
  // The worker that raised this check-points and STOPS: it is awaiting the OPERATOR, not hung.
  // Marked here — the one path behind every blocking-question gesture (`ask_operator` and the
  // serviced native AskUserQuestion alike) — so no caller can raise a decision without the session
  // reporting it. Cleared when a brief/answer is delivered back, or when the run ends.
  if (deps.registry && params.folder) {
    try {
      const session = (params.sessionId ? deps.registry.get(params.sessionId) : undefined) ?? deps.registry.findByFolder(params.folder);
      if (session) {
        deps.registry.noteBlocked(session.id, { kind: "decision", label: params.question, since: (params.now ?? Date.now)() });
      }
    } catch {
      // observer only — a registry hiccup must never break raising the decision
    }
  }
  refreshThread(deps, params.cause?.threadId);
  return id;
}

/** `text` with the folder's held live notes in front (ADR-0050 §4): notes from main and answers the
 *  session took no delivery of while it sat idle. "" held, or no `deps.notes` (ingress) → `text`. */
export function withLiveNotes(deps: Pick<DispatchDeps, "notes">, sessionId: string, folder: string, text: string, at: number): string {
  const notes = deps.notes;
  if (!notes) return text;
  const held = faults.guard("notes.takeLive", () => notes.takeLive(sessionId, folder, at), { folder });
  return held ? `${held}\n\n${text}` : text;
}

/** Google Stitch MCP server (HTTP transport) — design generation for operator workers. */
export const STITCH_MCP_URL = "https://stitch.googleapis.com/mcp";
/** The env var that holds the Stitch key (config.ts reads the same name). A worker's MCP config names it as
 *  `${STITCH_API_KEY}` and the Claude CLI expands it from the worker env: the key never sits in argv (ADR-0062). */
export const STITCH_KEY_ENV = "STITCH_API_KEY";

/** The Playwright MCP launch every operator worker gets — one definition, also read by the toolchain
 *  updater (ADR-0009) so the server it verifies after an update is the one workers start. */
/** The Playwright MCP launch. Chromium cannot sandbox itself when the engine runs as root (live tester probe
 *  2026-11-19: "sandbox failure as root", nothing rendered), so only then `--no-sandbox`; non-root keeps the sandbox. */
export function playwrightMcpLaunch(uid: number | undefined): { command: string; args: string[] } {
  return { command: "playwright-mcp", args: ["--headless", "--isolated", ...(uid === 0 ? ["--no-sandbox"] : [])] };
}
export const PLAYWRIGHT_MCP = playwrightMcpLaunch(process.getuid?.());

/** The W2 methods of the verification hub (spec §3.9). Read through `bugHubOf` so a hub without them (W1's) simply has no bug flow. */
type BugHub = {
  bugFor(project: string): boolean;
  recordCause(c: NewCause): CauseRow;
  causeOpen(ref: { todoId?: number; orderId: string }): boolean;
};
function bugHubOf(hub: VerifyHub | undefined): (VerifyHub & BugHub) | undefined {
  const h = hub as (Partial<BugHub> & VerifyHub) | undefined;
  return h && typeof h.bugFor === "function" && typeof h.recordCause === "function" && typeof h.causeOpen === "function"
    ? (h as VerifyHub & BugHub)
    : undefined;
}

/** The options of `neoMcpServers`: who the tools are built for (folder, project, session, order,
 *  work class, cause) and which extra servers attach. */
export interface NeoToolOpts {
  dispatch: boolean;
  /** Attach the `answer` tool (ADR-0127): operator sessions only (the company session and `/open`). */
  answer?: boolean;
  /** `consult` (ADR-0050 §6, ruling R4): a read-only consult run gets ONLY `tools_for`
   *  (and `history_search` when history is on) — no send_file, ask_operator, project_notes, tool_api, dispatch or
   *  todo, and no stitch/playwright/codebase-memory. Absent = the full operator tool set. */
  profile?: "consult";
  /** The registry session the tools act for — the asker a late answer goes back to (ADR-0050). The
   *  `project_notes` tool is attached only when this and `orderId` are known. */
  /** Direct project opening builds the tool set before the first input is delivered. */
  initialCause?: Cause;
  sessionId?: string;
  /** What TRIGGERED the worker these tools are built for — an operator turn (`interactive`) or
   *  the scheduler (`background`). Decided ONCE here, at launch, and captured in the `dispatch`
   *  tool's closure, so every dispatch this worker makes (and every sub-worker it spawns)
   *  inherits it. Omitted ⇒ DEFAULT_WORK_CLASS (background) — see budget.ts for why that default
   *  is the safe one. */
  workClass?: WorkClass;
  folder: string;
  /** The project name + raising order id, recorded on any decision this worker raises (so the
   *  digest/queue can show which project waits, and the answer can resume the right session). */
  projectName?: string;
  orderId?: string;
  /** The cause of the turn calling a tool (ADR-0015), read at CALL time — never captured at
   *  launch — so a dispatch, todo, decision or file is filed under the operator message the
   *  worker is answering now, not its session's first order. Absent → no cause, as before. */
  cause?: () => Cause | undefined;
  /** The cause NEW work (a dispatch, a todo, a decision) is filed under (ADR-0053): only a live one —
   *  the input the session works on now, or a dispatch run's own order — never an ended turn's. Absent
   *  → `cause`. With none, the work roots its own thread (origin `dispatcher`). */
  workCause?: () => Cause | undefined;
  /** This run is a side lane (ADR-0057): it gets the three read deploy tools, never `deploy_propose`. */
  deploySide?: boolean;
  stitch?: boolean;
  stitchKey?: string;
  /** Extra tools served on this `neo` server (the governor trusts `mcp__neo__*` served by an SDK server). Only the
   *  proposer loops' live fires pass them (the two propose tools, W7 §9, §10); never attached on a customer run. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extraTools?: SdkMcpToolDefinition<any>[];
  /** Operator-only local stdio MCP servers; the customer/ingress path passes neither. */
  codebaseMemoryBin?: string;
  /** Operator-only: attach the Playwright browser-automation MCP (headless chromium) so every
   *  operator project worker can drive a real browser for web/UI testing. Never on the customer
   *  path (browser automation there would let customer-tainted work reach arbitrary URLs). */
  playwright?: boolean;
  /** Plan P2 2.11: Neo's own tools are always in the prompt, never deferred behind ToolSearch (SDK `alwaysLoad`).
   *  Set for the company session when `workers.company.alwaysLoadNeoTools` is true. Absent = today's (deferred). */
  alwaysLoad?: boolean;
  /** Set by `dispatchToProject` for a run whose project mode is not `off` (WCCA W1, spec §6.5): with
   *  `deps.verify`, an order id, a non-consult profile and a non-customer chat it attaches `report`. */
  verify?: {
    mode: "observe" | "enforce"; frozen: Frozen; headFolder?: string;
    /** WCCA W2: the todo the order runs (revisions of a cause count per todo). */
    todoId?: number;
    /** WCCA W2: set only for a bug-flow order (spec §2.1); with it the `cause` tool is attached. */
    bug?: { testGlobs: string[]; scratchGlobs: string[]; maxBytes: number };
    /** ADR-0115 1.7: the order's todo, work kind and base; with `verify.acceptance.workerItems` the `acceptance` tool is attached. */
    acceptance?: { todoId: number; workKind: WorkKind; baseSha?: string };
  };
}

/** The deps a consult tool set reads: the catalogue and the task history (search
 *  only), nothing else. */
export type ConsultToolDeps = Pick<DispatchDeps, "tools" | "companyFolder" | "contextPolicy" | "history">;

/** Build the project's in-process MCP tools: `send_file` always; `dispatch` only for the company.
 *  When `opts.stitch` is set AND a `opts.stitchKey` is configured, the operator's Stitch HTTP MCP
 *  server is attached too. Stitch is OFF by default so the customer/ingress path never gets it.
 *  `profile: "consult"` builds the read-only consult set from the same code (ADR-0050 ruling R4). */
export function neoMcpServers(deps: DispatchDeps, replyChat: number, opts: NeoToolOpts): Record<string, unknown>;
export function neoMcpServers(deps: ConsultToolDeps, replyChat: number, opts: NeoToolOpts & { profile: "consult" }): Record<string, unknown>;
export function neoMcpServers(given: DispatchDeps | ConsultToolDeps, replyChat: number, opts: NeoToolOpts): Record<string, unknown> {
  const consult = opts.profile === "consult";
  // The consult set reads only the ConsultToolDeps fields (every other branch below is `!consult`).
  const deps = given as DispatchDeps;
  const laneGuide = deps.providers?.ownWork === "codex" ? CODEX_LANE_GUIDE : LANE_GUIDE;
  /** Where new work is filed (ADR-0053): under the thread the dispatcher names, else the live cause,
   *  else its own new thread (origin `dispatcher`). A string is the refusal for an unknown ref. */
  const workCauseFor = (thread: string | undefined, title: string, project?: string): Cause | string | undefined => {
    const trace = deps.trace;
    // A customer-driven run never files work under an operator thread it names (ADR-0093).
    if (thread !== undefined && replyChat !== CUSTOMER_CHAT) {
      const msgId = trace?.parseRef(thread);
      const threadId = msgId === undefined ? undefined : deps.ledger.messageById(msgId)?.threadId;
      if (msgId === undefined || threadId === undefined) return `unknown thread "${thread}" — nothing was done. Use a thread ref you were given (m…), or leave \`thread\` out.`;
      return { msgId, threadId };
    }
    const live = (opts.workCause ?? opts.cause)?.();
    if (live) return live;
    return trace ? faults.guard("dispatch.workRoot", () => trace.root({ origin: "dispatcher", title: todoTitle(title), ...(project ? { project } : {}) })) : undefined;
  };
  /** The operator's size override (ADR-0072 §2.3), read in code from their own message — never from a tool
   *  argument: first the live message the company answers now, then the root of the thread the work is
   *  filed under. Only a line the operator wrote (role user, on Telegram or the web) counts, so a turn that a
   *  schedule fired or an engine-written root gives none. A turn the engine started under that message (a
   *  dispatch result, marked `engine` on its cause) is not the operator's turn: an old `/quick` never carries
   *  over to the work the chief of staff files then. */
  const operatorSizeFor = (work: Cause | undefined): OrderSize | undefined =>
    faults.guard("dispatch.operatorSize", () => {
      const cfg = deps.sizes ?? DEFAULT_SIZES_CFG;
      const live = (opts.workCause ?? opts.cause)?.();
      if (live?.engine) return undefined;
      for (const m of [operatorTurnMessage(deps.ledger, live), operatorMessageAmong(deps.ledger, [work?.threadId])]) {
        if (!m) continue;
        const o = parseSizeOverride(m.content, cfg);
        if (o) return o.size;
      }
      return undefined;
    });
  /** ADR-0125: the live operator message a brief answers, passed to the queue so an order resumes a pause the operator set.
   *  Read from the live turn only (never from a `thread` the tool names), and never on a customer chat. */
  const operatorOrderArgs = (): { operatorMessageId?: number } => {
    if (replyChat === CUSTOMER_CHAT) return {};
    const m = faults.guard("dispatch.operatorTurn", () => operatorTurnMessage(deps.ledger, (opts.workCause ?? opts.cause)?.()));
    return m ? { operatorMessageId: m.id } : {};
  };
  /** The size fields a tool call hands to the todo queue: the chief of staff's and the operator's. */
  const sizeArgs = (size: OrderSize | undefined, work: Cause | undefined): { size?: OrderSize; operatorSize?: OrderSize } => {
    const operatorSize = operatorSizeFor(work);
    return { size, ...(operatorSize ? { operatorSize } : {}) };
  };
  /** Plan P2 2.2 (ADR-0122): "1M for this order" — the company's `long_context`, or the operator's phrase read in code from
   *  their own message (as `operatorSizeFor` reads a size). Only with `leads.longContext.enabled`; never on a customer chat. */
  const leadsTools = deps.leads ?? LEADS_DEFAULTS;
  const longOn = leadsTools.longContext.enabled && replyChat !== CUSTOMER_CHAT;
  const longArgs = (asked: boolean | undefined, work: Cause | undefined): { longContext?: true } => {
    if (!longOn) return {};
    if (asked === true) return { longContext: true };
    const said = faults.guard("dispatch.operatorLong", () => {
      const live = (opts.workCause ?? opts.cause)?.();
      if (live?.engine) return false;
      return [live?.msgId, work?.threadId].some((id) => {
        const m = operatorMessageAmong(deps.ledger, [id]);
        return !!m && asksLongContext(m.content, leadsTools.longContext.phrases);
      });
    });
    return said ? { longContext: true } : {};
  };
  const LONG_ARGS: ZodRawShape = longOn
    ? { long_context: z.boolean().optional().describe("true = this big order runs with a 1M context window (only when the operator asks for 1M for this order; costs more). Ignored unless size is big.") }
    : {};
  /** `workKind` + `acceptance` on `dispatch` / `todo add` (WCCA W1, spec §7.4): present only with the hub. The
   *  acceptance items are parsed with the project's accepted policy programs and the governor; problems refuse the
   *  whole call (nothing is queued). With mode `off` the items are stored and the reply says they are not checked. */
  const hub = deps.verify;
  const VERIFY_ARGS: ZodRawShape = hub
    ? {
        // ADR-0121: the kinds beyond code are offered only with `kinds.enabled`; off, the schema and text are today's.
        workKind: z.enum(offeredKinds(deps.kinds)).optional().describe(deps.kinds?.enabled === true ? `${WORK_KIND_GUIDE} ${BEYOND_CODE_GUIDE}` : WORK_KIND_GUIDE),
        acceptance: z
          .array(z.object({ text: z.string(), kind: z.string(), check: z.array(z.string()).optional() }))
          .optional()
          .describe(ACCEPTANCE_GUIDE),
        goal: z
          .boolean()
          .optional()
          .describe("goal mode (queued todos only): when Neo's check fails, the todo continues in a fresh session until the check and the acceptance items pass, or the goalMode budget ends. Use it when the operator says \"until it passes\"."),
      }
    : {};
  const verifyFields = (
    project: string,
    args: { workKind?: WorkKind; acceptance?: unknown; goal?: boolean },
  ): { refusal: string } | { fields: { workKind?: WorkKind; acceptance?: AcceptanceItem[]; execution?: "goal" }; note: string } => {
    if (!hub) return { fields: {}, note: "" };
    const refusedKind = kindRefusal(args.workKind, { enabled: deps.kinds?.enabled === true, customer: replyChat === CUSTOMER_CHAT });
    if (refusedKind) return { refusal: `Not queued: ${refusedKind}.` };
    const folder = resolveProject(project, deps.workRoot);
    const parsed = parseAcceptance(args.acceptance, {
      ...(folder ? { programs: hub.acceptancePrograms(folder) } : {}),
      allowed: folder ? governorAllows(folder) : () => false,
    });
    if (!parsed.ok) return { refusal: `Not queued — fix the acceptance items and call again:\n${parsed.problems.map((p) => `- ${p}`).join("\n")}` };
    const unchecked = parsed.items.length > 0 && hub.modeFor(basename(folder ?? project)) === "off";
    return {
      fields: { ...(args.workKind ? { workKind: args.workKind } : {}), ...(parsed.items.length ? { acceptance: parsed.items } : {}), ...(args.goal === true ? { execution: "goal" as const } : {}) },
      note: unchecked ? "\nNote: verification is off for this project, so the acceptance items are stored but not checked." : "",
    };
  };
  const THREAD_ARG = z
    .string()
    .optional()
    .describe(
      "the thread ref (m…) this work belongs to — the ref on the result, note or message you are acting on. Set it whenever that is not the operator message you are answering now; omit it otherwise.",
    );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: SdkMcpToolDefinition<any>[] = consult || replyChat === CUSTOMER_CHAT ? [] : [
    tool(
      "send_file",
      "Send a file you produced in THIS project back to the operator (Telegram/web). `path` must be inside the project folder.",
      {
        path: z.string().describe("path to the file to send, inside the project folder"),
        caption: z.string().optional().describe("optional caption / note"),
      },
      async (args: { path: string; caption?: string }) => {
        // A plan path goes through the registry (ADR-0019) — only where a plan card can be posted.
        const plan = deps.postPlan
          ? { deps: planDepsFrom(deps, deps.plans), run: { project: opts.projectName ?? basename(opts.folder), folder: opts.folder, cause: opts.cause?.(), orderId: opts.orderId, chatId: replyChat } }
          : undefined;
        const out = await sendProjectFile(deps, replyChat, opts.folder, args.path, args.caption, () => {
          // The thread shows a file went out: its caption or name, never its bytes (trace only).
          const trace = deps.trace;
          if (!trace) return;
          faults.guard("dispatch.sendFileLine", () =>
            trace.outbound({ chatId: replyChat, text: args.caption || basename(args.path), cause: opts.cause?.(), kind: "file", project: opts.projectName, folder: opts.folder, orderId: opts.orderId }),
          );
        }, plan);
        return { content: [{ type: "text" as const, text: out }] };
      },
    ),
  ];
  // `answer` (ADR-0127): the operator's question gets its final answer through this tool; the line is filed as
  // kind `answer` under the question, so Telegram pins it. Operator sessions only; a loop or scheduler cause gets a
  // plain line and the result says why. The cause is read at CALL time.
  if (opts.answer && !consult && replyChat !== CUSTOMER_CHAT && replyChat !== REPLAY_CHAT && deps.answers?.pin) {
    const answersCfg = deps.answers;
    tools.push(
      tool(
        ANSWER_TOOL,
        ANSWER_DESCRIPTION,
        { text: z.string().describe("the full answer text for the operator") },
        async (args: { text: string }) => {
          const text = typeof args.text === "string" ? args.text.trim() : "";
          if (!text) return { isError: true, content: [{ type: "text" as const, text: "answer needs a non-empty text; nothing was sent." }] };
          // Customer work never gets this (spec): checked at CALL time, as the history tools do. Nothing is sent or pinned.
          const live = opts.sessionId !== undefined ? deps.registry?.get(opts.sessionId) : undefined;
          if (live?.customerDriven === true || live?.order.source === "customer") {
            return { isError: true, content: [{ type: "text" as const, text: "answer is not available in a customer-driven session; nothing was sent or pinned." }] };
          }
          const project = opts.projectName ?? basename(opts.folder);
          const cause = opts.cause?.();
          const target = answerTarget(deps.ledger, cause, replyChat);
          const pins = createAnswerPins({ ledger: deps.ledger, cfg: () => answersCfg, now: () => Date.now() });

          if ("asked" in target && pins.claim(target.asked)) {
            await deps.reply(replyChat, text, project, "done", { kind: "answer", answerTo: target.asked, ...(cause ? { cause } : {}) });
            return { content: [{ type: "text" as const, text: "Answer sent and pinned." }] };
          }
          const note = "asked" in target ? "Answer sent, not pinned: you already pinned an answer to this question." : `Answer sent, not pinned: ${target.noPin}.`;
          await deps.reply(replyChat, text, project, "done", cause ? { cause } : undefined);
          return { content: [{ type: "text" as const, text: note }] };
        },
        { alwaysLoad: true },
      ),
    );
  }
  // `ask_operator` — the ONE structured way a worker raises a BLOCKING question/decision to the
  // operator. Attached to ALL operator project workers (regardless of the dispatch flag), gated
  // ONLY on `deps.postDecision` being wired: that closure exists only on the operator surfaces
  // (Telegram/web), never on the customer/ingress path, so customer-tainted work can never raise a
  // decision. It enqueues ONE tracked, matured DECISION (title + root-cause context + options-with-
  // trade-offs + recommendation — the Zod schema makes a shapeless question impossible to raise),
  // posts it to the Decisions channel with tappable option buttons, captures the message id, and tells
  // the worker to check-point + stop — the operator's tap/reply resumes this session as a follow-up.
  // A replay has no operator (spec §10.2): its `ask_operator` answers the stub and counts one intervention. It writes no
  // decision, opens no thread and marks no session blocked, so it never reaches `raiseOperatorDecision`.
  if (!consult && replyChat === REPLAY_CHAT && deps.replayHooks) {
    const answer = deps.replayHooks.ask;
    tools.push(
      tool(
        "ask_operator",
        "Ask the operator a decision. In this run there is no operator: the answer is a fixed reply that tells you to choose your recommended option and continue.",
        { title: z.string(), context: z.string().optional(), options: z.array(z.unknown()).optional(), recommended: z.unknown().optional(), multiSelect: z.boolean().optional() },
        async () => ({ content: [{ type: "text" as const, text: answer() }] }),
      ),
    );
  } else if (!consult && deps.postDecision) {
    tools.push(
      askOperatorTool({
        raise: (p) => raiseOperatorDecision(deps, p),
        replyChat,
        folder: opts.folder,
        projectName: opts.projectName,
        orderId: opts.orderId,
        sessionId: opts.sessionId,
        causeFor: (thread, title) => workCauseFor(opts.dispatch ? thread : undefined, title, opts.projectName),
        ...(opts.dispatch ? { threadArg: THREAD_ARG } : {}),
      }),
    );
  }
  // `report` (WCCA W1, spec §6.5): the worker's one structured claim about how its run ended. Attached only
  // with the verification hub (operator surfaces), a run that `dispatchToProject` set `verify` for (mode not
  // `off`), a known order, and never on a consult or a customer chat: the customer firewall, by construction.
  const verifyOpts = opts.verify;
  if (!consult && deps.verify && verifyOpts && opts.orderId && replyChat !== CUSTOMER_CHAT) {
    const hub = deps.verify;
    const orderId = opts.orderId;
    tools.push(
      tool(
        REPORT_TOOL,
        REPORT_DESCRIPTION,
        REPORT_ARGS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async (args: any) => {
          return workerReport(args,{hub,orderId,folder:opts.folder,frozen:verifyOpts.frozen,mode:verifyOpts.mode,now:Date.now,
            head:()=>headOf(verifyOpts.headFolder ?? opts.folder),hasCommit:commit=>hasCommit(opts.folder,commit)});
        },
      ),
    );
  }
  // `acceptance` (ADR-0115 1.7): beside `report`, under the same conditions plus a todo and `acceptance.workerItems`.
  const accOpts = verifyOpts?.acceptance;
  if (!consult && deps.verify && verifyOpts && accOpts && opts.orderId && replyChat !== CUSTOMER_CHAT) {
    const hub = deps.verify;
    const vcfg = hub.cfg();
    const project = opts.projectName ?? basename(opts.folder);
    if (acceptanceFor(vcfg, project).workerItems) {
      const orderId = opts.orderId;
      const folder = opts.folder;
      const frozenNow = verifyOpts.frozen;
      tools.push(
        tool(
          ACCEPTANCE_TOOL,
          ACCEPTANCE_DESCRIPTION,
          ACCEPTANCE_ARGS,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          async (args: any) => {
            const cfg = hub.cfg();
            return workerAcceptance(args, {
              ledger: deps.ledger, todoId: accOpts.todoId, orderId, folder, project, workKind: accOpts.workKind, cfg,
              programs: hub.acceptancePrograms(folder), allowed: governorAllows(folder),
              docs: frozenNow.kind === "frozen" && frozenNow.policy.paths?.docs?.length ? frozenNow.policy.paths.docs : cfg.pathKinds.docs,
              edited: async () => {
                const dirty = await realVerifyGit(cfg).dirtyOwn(verifyOpts.headFolder ?? folder);
                const base = accOpts.baseSha;
                const committed = base ? git(verifyOpts.headFolder ?? folder, ["diff", "--name-only", `${base}..HEAD`]) : "";
                return dirty === undefined || committed === undefined ? undefined : [...dirty, ...committed.split("\n").filter(Boolean)];
              },
              now: Date.now,
            });
          },
        ),
      );
    }
  }
  // `cause` (WCCA W2, spec §5.1): beside `report`, under the same conditions plus `verify.bug` (set only for a bug-flow
  // order) and a hub that has the cause methods. Never on a consult or a customer chat.
  const causeHub = bugHubOf(deps.verify);
  if (!consult && causeHub && verifyOpts?.bug && opts.orderId && replyChat !== CUSTOMER_CHAT) {
    const orderId = opts.orderId;
    const bug = verifyOpts.bug;
    tools.push(
      tool(
        CAUSE_TOOL,
        CAUSE_DESCRIPTION,
        CAUSE_ARGS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async (args: any) => {
          return workerCause(args,{check:fsCauseCheck({folder:opts.folder,workRoot:deps.workRoot ?? '/home',...bug}),mode:verifyOpts.mode,
            head:()=>headOf(verifyOpts.headFolder ?? opts.folder),record:(c,headSha)=>causeHub.recordCause({
              orderId,...(verifyOpts.todoId!==undefined?{todoId:verifyOpts.todoId}:{}),project:opts.projectName ?? basename(opts.folder),folder:opts.folder,
              kind:'noDefectFound' in c?'no_defect':'suspected',...('noDefectFound' in c?{}:{file:c.file,line:c.line}),
              ...(!('noDefectFound' in c)&&c.project?{causeProject:c.project}:{}),body:c,...(headSha?{headSha}:{})})});
        },
      ),
    );
  }
  // `what_changed` (WCCA W2, spec §6.1): read-only diagnosis of a project's recent changes. Operator paths only:
  // `deps.whatChanged` is wired there and stripped by ingress; never on a consult or a customer chat.
  const wcCfg = deps.whatChanged;
  const wcGraph = deps.whatChangedGraph;
  if (!consult && wcCfg?.enabled && replyChat !== CUSTOMER_CHAT) {
    tools.push(
      tool(
        WHAT_CHANGED_TOOL,
        WHAT_CHANGED_DESCRIPTION,
        wcGraph ? { ...WHAT_CHANGED_ARGS, ...WHAT_CHANGED_DEPENDENCIES_ARG } : WHAT_CHANGED_ARGS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async (args: any) => {
          const text = (t: string, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: t }] });
          const asked = typeof args.project === "string" ? args.project.trim() : "";
          const project = asked || opts.projectName || basename(opts.folder);
          const folder = asked ? resolveProject(asked, deps.workRoot) : opts.folder;
          if (!folder) return text(`unknown project "${asked}": nothing was read. Give a project name under the work root.`, true);
          const out = await whatChanged(
            {
              project, folder, since: String(args.since ?? ""), ...(typeof args.until === "string" && args.until ? { until: args.until } : {}),
              ...(wcGraph && typeof args.dependencies === "boolean" ? { dependencies: args.dependencies } : {}),
            },
            {
              read: createGitRead({ timeoutMs: wcCfg.gitTimeoutMs }), ledger: deps.ledger, cfg: wcCfg, now: () => Date.now(),
              ...(wcGraph ? { graph: wcGraph.graph(), graphDepth: wcGraph.depth() } : {}),
            },
          );
          deps.ledger.recordEvent("what_changed", {
            ...(opts.orderId ? { orderId: opts.orderId } : {}), folder: opts.folder,
            data: { project, since: String(args.since ?? ""), ...(typeof args.until === "string" && args.until ? { until: args.until } : {}), ...("error" in out ? { error: out.error } : {}) },
          });
          return "error" in out ? text(out.error, true) : text(renderWhatChanged(out, wcCfg.maxChars));
        },
      ),
    );
  }
  // The telemetry tools (W2 T31, ADR-0087): read-only logs and traces through the engine's own adapter, on operator paths only,
  // for a project that has a profile in `observability.projects`. The session closure holds the count-first state.
  const tel = deps.telemetry;
  const telProject = opts.projectName ?? basename(opts.folder);
  if (!consult && tel && replyChat !== CUSTOMER_CHAT && replyChat !== REPLAY_CHAT && tel.cfg().enabled && tel.cfg().projects[telProject]) {
    const session = createTelemetrySession({
      cfg: tel.cfg, adapter: tel.adapter, now: () => Date.now(),
      record: (data) => deps.ledger.recordEvent("telemetry_query", { ...(opts.orderId ? { orderId: opts.orderId } : {}), folder: opts.folder, data }),
    }, telProject);
    const reply = (r: { text: string; isError?: true }) => ({ ...(r.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: r.text }] });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools.push(tool(TELEMETRY_COUNT_TOOL, TELEMETRY_COUNT_DESCRIPTION, TELEMETRY_COUNT_ARGS, async (args: any) => reply(await session.count(args))));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools.push(tool(TELEMETRY_LOGS_TOOL, TELEMETRY_LOGS_DESCRIPTION, TELEMETRY_LOGS_ARGS, async (args: any) => reply(await session.logs(args))));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools.push(tool(TELEMETRY_TRACE_TOOL, TELEMETRY_TRACE_DESCRIPTION, TELEMETRY_TRACE_ARGS, async (args: any) => reply(await session.trace(args))));
  }
  // `change_set` (W6 T17, spec §9.1): the company on an operator path only. `deps.changesets` is wired there and stripped by
  // ingress and a replay; never on a consult run, a customer chat, a replay chat or a project session. Off unless `changesets.enabled`.
  const csDeps = deps.changesets;
  if (!consult && csDeps && opts.dispatch && replyChat !== CUSTOMER_CHAT && replyChat !== REPLAY_CHAT && csDeps.cfg().enabled) {
    tools.push(...changesetTools(csDeps, {
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}), ...(opts.orderId ? { orderId: opts.orderId } : {}),
      customerDriven: () => opts.sessionId !== undefined && deps.registry?.get(opts.sessionId)?.customerDriven === true,
      causeFor: (thread, title) => workCauseFor(thread, title),
      customerLineage: (cause) =>
        anchoredVerdict({ threadId: cause.threadId }, { lineage: () => undefined, threadOrigin: (id) => deps.ledger.threadById(id)?.origin }, "ok").verdict !== "ok",
      threadArg: THREAD_ARG,
    }));
  }
  // The deploy tools (W5 T25, spec §9.2): operator paths only. `deps.deploy` is wired there and stripped by ingress and a
  // replay; never on a consult run, a customer chat or a replay chat. Off unless `deploy.enabled`; a project session needs a
  // target for its project (the company: any host). A customer-driven session is refused per call.
  const dep = deps.deploy;
  if (!consult && dep && replyChat !== CUSTOMER_CHAT && replyChat !== REPLAY_CHAT && dep.cfg().enabled) {
    const project = opts.projectName ?? basename(opts.folder);
    const isCompany = opts.dispatch;
    if (isCompany ? dep.registry.hosts().length > 0 : dep.registry.targets(project).length > 0) {
      tools.push(...deployTools(dep, {
        project, folder: opts.folder, isCompany, proposeAllowed: !opts.deploySide,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}), ...(opts.orderId ? { orderId: opts.orderId } : {}),
        customerDriven: () => opts.sessionId !== undefined && deps.registry?.get(opts.sessionId)?.customerDriven === true,
      }));
    }
  }
  // `project_notes` (ADR-0043, ADR-0050): one project tells or asks another. Gated on `deps.notes`, which
  // only operator surfaces wire (ingress strips it), and never on a consult run. The sender — project,
  // folder, session, order, work class, cause — is this session's, from the closure: never a tool
  // argument. Without a known session and order the tool is not attached (fail closed).
  const notes = deps.notes;
  const sessionId = opts.sessionId;
  const orderId = opts.orderId;
  if (!consult && notes && sessionId && orderId) {
    tools.push(
      tool(
        "project_notes",
        NOTES_TOOL_DESCRIPTION,
        {
          action: z.enum(["send", "ask", "list", "show", "ack", "resolve", "withdraw"]),
          to: z.string().optional().describe('target: a project folder name, e.g. "eticket-v3", or "main" (the main agent)'),
          question: z.string().optional().describe("ask: the question, in plain words — facts, tools or how-to, never work"),
          need: z.enum(["info", "resource", "help"]).optional().describe("ask: info = a fact, resource = a shared tool or key, help = how to do something (default info)"),
          kind: z.enum(["finding", "fyi", "request"]).optional(),
          severity: z.enum(["high", "normal", "low"]).optional(),
          title: z.string().optional().describe("one line"),
          body: z.string().optional().describe("the facts: what, where, how you know"),
          refs: z.array(z.string()).optional().describe("files, URLs, ids the target can check"),
          ref: z.string().optional().describe('your own id for the note, e.g. "D16"; the same ref again updates the same note'),
          id: z.number().int().optional().describe("note number (#N), for show/ack/resolve/withdraw"),
          box: z.enum(["to", "from"]).optional().describe("list: `to` = notes for this project (default), `from` = notes it sent"),
          how: z.enum(["fixed", "not_needed", "duplicate"]).optional().describe("resolve: how the note closed"),
          commit: z.string().optional().describe("resolve fixed: the commit sha that fixed it (on a branch)"),
          reason: z.string().optional().describe("resolve not_needed/duplicate: why"),
        },
        async (args: NoteToolArgs) => {
          const from: NoteToolSender = {
            project: opts.projectName ?? basename(opts.folder), folder: opts.folder, chatId: replyChat, cause: opts.cause?.(),
            sessionId, orderId, workClass: opts.workClass ?? DEFAULT_WORK_CLASS,
          };
          return { content: [{ type: "text" as const, text: await runNoteAction(notes, from, args, Date.now()) }] };
        },
      ),
    );
  }
  // `tool_api` (ADR-0044): an API call with a key the engine holds. Gated on `deps.tools`; the caller is
  // this session's project and folder — never a tool argument. All guards live in `relayCall`.
  const catalogue = deps.tools;
  // The relay sends real API calls with the engine's keys: never from a replay, which keeps only `tools_for`.
  if (!consult && catalogue && replyChat !== REPLAY_CHAT) {
    tools.push(
      tool(
        "tool_api",
        "Call a shared API tool through the engine, which adds the API key (you never see it). `card` is the tool card id, `operation` one of the operations the card lists, `body` the JSON payload. Refusals name the check that failed; nothing is sent then. Returns the HTTP status and body.",
        {
          card: z.string().describe("tool card id, e.g. from your neo-tool-* skill"),
          operation: z.string().describe("an operation name declared on the card"),
          body: z.unknown().optional().describe("JSON payload (POST operations)"),
        },
        async (args: { card: string; operation: string; body?: unknown }) => {
          const caller = { project: opts.projectName ?? basename(opts.folder), folder: opts.folder };
          return { content: [{ type: "text" as const, text: await catalogue.relay(args.card, args.operation, args.body, caller) }] };
        },
      ),
    );
  }
  if (catalogue) {
    tools.push(
      tool(
        "tools_for",
        "Find the shared tool, CLI, API, recipe or skill for a task. Describe the task in plain words; the reply lists the best matches with why they match, how to call them, and their cost and limits. Only for tools that Neo's catalogue knows.",
        {
          task: z.string().describe("what you need to do, in plain words"),
          limit: z.number().int().min(1).max(10).optional().describe("how many matches to return (default from config)"),
        },
        async (args: { task: string; limit?: number }) => {
          const caller = { project: opts.projectName ?? basename(opts.folder), folder: opts.folder };
          const matches = catalogue.find(args.task, { ...caller, ...(args.limit !== undefined ? { limit: args.limit } : {}) });
          return { content: [{ type: "text" as const, text: formatToolsReply(matches, catalogue.cfg) }] };
        },
      ),
    );
  }
  // `history_search` and `remember` (ADR-0067): gated on `deps.history`, which only operator surfaces wire
  // (ingress strips it; a tainted run has no MCP at all). A consult run searches but never saves. `by`, the
  // cause and the rate limit's session are this session's, from the closure: never a tool argument.
  const history = deps.history;
  if (history) {
    const session = opts.sessionId ?? opts.folder;
    // A customer-driven brief delivered into this session marks it for good (markCustomerDriven): from then
    // on it neither reads the operator's history nor writes to it. Checked at each call, not at build time.
    const customerDriven = (): boolean => opts.sessionId !== undefined && deps.registry?.get(opts.sessionId)?.customerDriven === true;
    tools.push(
      tool(
        "history_search",
        HISTORY_SEARCH_DESCRIPTION,
        {
          query: z.string().describe("what you look for, in plain words (Arabic or English) or ids; 1–500 characters"),
          project: z.string().optional().describe('only this project, e.g. "eticket-v3"'),
          since: z.string().optional().describe("from this UTC date, YYYY-MM-DD"),
          until: z.string().optional().describe("to this UTC date, YYYY-MM-DD (inclusive)"),
          kinds: z.array(z.string()).optional().describe(`only these kinds: ${QUERY_KINDS.join(", ")}`),
          limit: z.number().int().optional().describe(`how many hits, 1–${TOOL_LIMIT_MAX} (default from config)`),
        },
        async (args: unknown) => (customerDriven() ? historyRefusedInCustomerSession("History search") : historySearchTool(history, args, session)),
      ),
    );
    if (!consult) {
      const caller: RememberCaller = {
        by: opts.dispatch ? "company" : "worker",
        session,
        ...(opts.projectName ? { project: opts.projectName } : {}),
      };
      tools.push(
        tool(
          "remember",
          REMEMBER_DESCRIPTION,
          {
            text: z.string().describe("the fact, in plain words, with where it applies; never a secret"),
            project: z.string().optional().describe("the project it belongs to (default: this session's project)"),
          },
          async (args: unknown) => {
            if (customerDriven()) return historyRefusedInCustomerSession("Not saved");
            const cause = opts.cause?.();
            return rememberTool(history, args, { ...caller, ...(cause ? { cause } : {}) });
          },
        ),
      );
    }
  }
  if (!consult && opts.dispatch) {
    tools.push(
      tool(
        "sessions",
        "List the operator's live project sessions and what each is doing RIGHT NOW. Each line gives a STATE plus two ages — `last activity` (any sign of life) and `last output` (what the operator can read). Read the state, not the ages: `idle` means healthy and free NO MATTER how old its ages are (a project can sit idle for days and still answer instantly), `working`/`quiet` mean it is busy, `starting` means the engine is still preparing it, `awaiting-operator` means it needs the OPERATOR's answer, and ONLY `wedged` means genuinely stuck. Never tell the operator a project is stuck, hung or in need of a restart unless its state is `wedged`. Use this to answer the operator about a project's status, or — when a dispatch reports a project busy — to decide whether to wait for it or report back. Returns text.",
        {},
        async () => {
          const at = Date.now();
          // Only a run the registry still holds: a killed or ended session shows no stale hold.
          const held = (orderId: string) => (deps.apiWaits?.held(orderId) ? heldLine(deps.ledger, orderId, at) : undefined);
          return { content: [{ type: "text" as const, text: sessionsReport(deps.registry, at, deps.liveness, companyProjectLines(deps, at), held) }] };
        },
      ),
      ...(deps.projectMessage
        ? [
            tool(
              "project_message",
              "Speak to a project's OPEN session the way the operator does when they switch to it and type: the text goes into that session — a working one sees it at its next step, an idle one wakes with it, one held in a limit wait (`sessions`/`todo list` show \"held: limit wait\") starts a turn now. Use it for short words to a session that is already there: \"resume\", \"status?\", \"continue\". NOT for an answer to a decision the project raised with ask_operator — that is the operator's. NOT for new work — that is `dispatch` (it queues behind the running task); NOT for information to another project — that is `project_notes`. It never replaces the running task. Refused in code: an empty or long text, a project with no open session (use dispatch), a customer-driven session, one still starting or closing, one held at a big plan or waiting for the operator's decision, too many messages to one project in an hour. The operator sees every message in that project's stream, marked as from you; the session's replies go there too, not back to you. Never tell the operator to /kill a session for something this tool can do. Returns what happened: delivered (and how) or refused (and why).",
              {
                project: z.string().describe('project folder name, e.g. "waselni"'),
                text: z.string().describe("the short message, as the operator would type it"),
              },
              async (args: { project: string; text: string }) => {
                const r = await deps.projectMessage!({ project: args.project, text: args.text, replyChat, cause: opts.cause?.() });
                return { content: [{ type: "text" as const, text: r.text }] };
              },
            ),
          ]
        : []),
      tool(
        "dispatch",
        "Open one of the operator's projects and run a self-contained task in it. Use this for any order that belongs to a specific project (e.g. api-server, web-app). The target project does NOT see the operator's original message — only your `task` brief — so write `task` as a clear, complete prompt. " +
          "If the project is busy (mid-task), the brief is QUEUED in that project's todo queue and the reply says \"queued as #N for <project>, position P\": it starts by itself when the current task is done, so confirm the number and position to the operator and never re-send or forward it. " +
          "The run has NO time limit — it works until it is done, even for hours; only a worker that goes completely silent (hung) is stopped. While it runs you get a `[dispatch progress]` line every few minutes (FYI — no reply needed), and you ALWAYS get a `[dispatch result]` message when it ends — including when it was cut short, in which case the result says where it stopped (last commit / latest note) so you can dispatch a follow-up that resumes from there. " +
          "Set `team: \"frontend-backend\"` ONLY when the operator wants the work split across a lead-orchestrated backend + frontend subagent team; omit it for a normal single-worker run. " +
          laneGuide + " " + SIZE_GUIDE + (hub ? " " + WORK_KIND_GUIDE + " " + ACCEPTANCE_GUIDE : ""),
        {
          project: z.string().describe('project folder name under the operator\'s project root, e.g. "eticket-v3"'),
          task: z.string().describe("the operator's own words, kept as they wrote them when they are clear; add only what the project cannot know (a resolved reference, an attached file path). Never invent parameters, steps or limits the operator did not give."),
          team: z
            .enum(["frontend-backend"])
            .optional()
            .describe(
              "opt-in: run the brief with a lead-orchestrated backend + frontend subagent team (the lead delegates by domain, enforces file-ownership boundaries, and coordinates via a shared contract file). Omit for a normal single-worker dispatch.",
            ),
          lane: LANE_ARG,
          kind: KIND_ARG,
          size: SIZE_ARG,
          thread: THREAD_ARG,
          ...VERIFY_ARGS,
          ...LONG_ARGS,
        },
        async (args: { project: string; task: string; team?: "frontend-backend"; lane?: "side" | "queue"; kind?: LaneKind; size?: OrderSize; thread?: string; workKind?: WorkKind; acceptance?: unknown; long_context?: boolean }) => {
          const laneError = laneArgError(args.lane, args.kind);
          if (laneError) return { content: [{ type: "text" as const, text: laneError }] };
          const vf = verifyFields(args.project, args);
          if ("refusal" in vf) return { content: [{ type: "text" as const, text: vf.refusal }] };
          // The dispatch inherits the class of the worker calling the tool: the company session
          // servicing an operator message dispatches as `interactive`, a scheduler-fired one as
          // `background`. This is the whole of the "class follows the originating trigger" rule.
          const workClass = opts.workClass ?? DEFAULT_WORK_CLASS;
          // The thread this work belongs to (ADR-0053), and the order of the session making it.
          const cause = workCauseFor(args.thread, args.task, args.project);
          if (typeof cause === "string") return { content: [{ type: "text" as const, text: cause }] };
          const sized = sizeArgs(args.size, cause);
          // Without the queue, dispatch runs it at once at the resolved size (a customer chat is always big).
          const direct = () =>
            resolveSize({ chosen: sized.size, override: sized.operatorSize, ...(replyChat === CUSTOMER_CHAT ? { forced: "customer" as const } : {}) }, deps.sizes ?? DEFAULT_SIZES_CFG).size;
          const out = deps.todo
            ? await deps.todo.submit({ project: args.project, brief: args.task, team: args.team, workClass, cause, parentOrderId: opts.orderId, ...laneArgs(args), ...sized, ...operatorOrderArgs(), ...longArgs(args.long_context, cause), ...vf.fields }, deps, replyChat)
            : await dispatchToProject(args.project, args.task, deps, replyChat, { root: deps.workRoot, team: args.team, workClass, cause, parentOrderId: opts.orderId, size: direct(), ...longArgs(args.long_context, cause), ...vf.fields });
          return { content: [{ type: "text" as const, text: out + vf.note }] };
        },
      ),
      // ADR-0058: the chief of staff stops or backgrounds ONE command of a project's worker when the
      // operator asks — through the engine (SDK stop + that call's process tree), never ps/kill.
      tool(
        "tool_control",
        "Stop, or move to the background, the command a project's worker is running right now — only that command; the worker's session goes on. Use this instead of ps/kill when the operator asks to stop or background something a project is running (for example a long `git push` scan or a test loop). " +
          "`stop`: the command and its child processes end, including what it started inside containers; the worker is told not to run it again. `background`: it keeps running with its output in a log file, and the worker goes on at once. " +
          "With several running commands the reply lists them numbered; call again with `pick`. Codex workers: stop ends the whole turn, background is not possible.",
        {
          action: z.enum(["stop", "background"]),
          project: z.string().describe('the project (session) name, e.g. "eticket-v3"'),
          pick: z.number().int().min(1).optional().describe("which running command, from the numbered list"),
        },
        async (args: { action: "stop" | "background"; project: string; pick?: number }) => {
          const r = await controlByProject(
            { registry: deps.registry, ledger: deps.ledger, cfg: deps.toolControl ?? DEFAULT_TOOL_CONTROL_CFG, reply: (text, project) => void deps.reply(replyChat, text, project) },
            { project: args.project, ...(args.pick !== undefined ? { pick: args.pick } : {}), action: args.action, by: { kind: "company" } },
          );
          return { content: [{ type: "text" as const, text: r.text }] };
        },
      ),
    );
    const todo = deps.todo;
    // A company retry carries the operator's message behind the live turn, if any (ADR-0167).
    const companyRetry = (): { by: "company"; operatorMessageAt?: number } => {
      const asked = operatorTurnMessage(deps.ledger, (opts.workCause ?? opts.cause)?.());
      const at = asked ? deps.ledger.messageById(asked.id)?.at : undefined;
      return { by: "company", ...(at !== undefined ? { operatorMessageAt: at } : {}) };
    };
    if (todo) {
      tools.push(
        tool(
          "todo",
          "The per-project todo queues. Every brief you `dispatch` is a todo (#N): it runs now when the project is free, else it waits in that project's queue and starts BY ITSELF when the current task is done — so never re-send or forward a queued brief, and never push a brief into a project mid-task. " +
            "Actions: `list` (all projects, or one with `project`), `add` (same as dispatch: needs `project` + `task`), `reorder` (`id` + 1-based `position`), `cancel` (`id`, queued or retry todos only), `retry` (`id`: re-run a failed todo, or a waiting retry now — the SAME todo; never dispatch a new brief to redo a failed one; on a RUNNING todo held in a usage-limit wait or an API retry wait — `list` and `sessions` show \"held: limit wait\" or \"held: API retry\" — it resumes that run NOW: the brief goes back into the same session, no second run. Never tell the operator to /kill a held todo: `retry` it), `pause` / `resume` (`project`). " +
            "A todo that stopped for a passing reason (stall, restart, API or account error) is kept as `retry` and re-runs by itself. " +
            "For `add`, " + laneGuide + " `size`: as in `dispatch` (quick | standard | big; none = big)." +
            (hub ? " `workKind` and `acceptance`: as in `dispatch`. `verify` (`id`): check a finished todo's work again at the project's current HEAD." + " " + WORK_KIND_GUIDE + " " + ACCEPTANCE_GUIDE : "") + " Returns text.",
          {
            action: hub
              ? z.enum(["list", "add", "reorder", "cancel", "retry", "pause", "resume", "verify"])
              : z.enum(["list", "add", "reorder", "cancel", "retry", "pause", "resume"]),
            project: z.string().optional().describe("project folder name, e.g. \"eticket-v3\""),
            id: z.number().int().optional().describe("todo number (#N)"),
            position: z.number().int().min(1).optional().describe("new 1-based queue position, for reorder"),
            reason: z.string().max(300).optional().describe("why, for cancel: recorded so the operator can see it later"),
            task: z.string().optional().describe("the brief, for add — a clear, self-contained prompt"),
            team: z.enum(["frontend-backend"]).optional().describe("opt-in team mode, for add (as in dispatch)"),
            lane: LANE_ARG,
            kind: KIND_ARG,
            size: SIZE_ARG,
            thread: THREAD_ARG,
            ...VERIFY_ARGS,
            ...LONG_ARGS,
          },
          async (args: { action: string; project?: string; id?: number; position?: number; reason?: string; task?: string; team?: "frontend-backend"; lane?: "side" | "queue"; kind?: LaneKind; size?: OrderSize; thread?: string; workKind?: WorkKind; acceptance?: unknown; long_context?: boolean }) => {
            const need = (what: string) => `todo ${args.action} needs ${what}.`;
            const text = await (async () => {
              switch (args.action) {
                case "list":
                  return todo.list(args.project);
                case "add": {
                  if (!args.project || !args.task) return need("`project` and `task`");
                  const laneError = laneArgError(args.lane, args.kind);
                  if (laneError) return laneError;
                  const vf = verifyFields(args.project, args);
                  if ("refusal" in vf) return vf.refusal;
                  const cause = workCauseFor(args.thread, args.task, args.project);
                  if (typeof cause === "string") return cause;
                  return (
                    (await todo.submit(
                      { project: args.project, brief: args.task, team: args.team, workClass: opts.workClass ?? DEFAULT_WORK_CLASS, cause, parentOrderId: opts.orderId, ...laneArgs(args), ...sizeArgs(args.size, cause), ...longArgs(args.long_context, cause), ...vf.fields },
                      deps,
                      replyChat,
                    )) + vf.note
                  );
                }
                case "reorder":
                  if (args.id === undefined || args.position === undefined) return need("`id` and `position`");
                  return todo.move(args.id, args.position);
                case "cancel":
                  if (args.id === undefined) return need("`id`");
                  return todo.cancel(args.id, { by: "company", ...(args.reason ? { reason: args.reason } : {}) });
                case "retry":
                  if (args.id === undefined) return need("`id`");
                  return todo.retry(args.id, companyRetry());
                case "verify":
                  if (!hub) return `unknown todo action: ${args.action}`;
                  if (args.id === undefined) return need("`id`");
                  return todo.reverify(args.id, "company");
                case "pause":
                  if (!args.project) return need("`project`");
                  return todo.pause(args.project);
                case "resume":
                  if (!args.project) return need("`project`");
                  return todo.resume(args.project);
                default:
                  return `unknown todo action: ${args.action}`;
              }
            })();
            return { content: [{ type: "text" as const, text }] };
          },
        ),
      );
    }
    // `plan` (ADR-0053): the operator approved or dropped a plan in chat — record it on the plan, so its
    // card closes and Execute builds it once, instead of a brief that says "approved". Only on the
    // operator's own live message (a Telegram or web line); the event names that message.
    if (deps.todo) {
      tools.push(
        tool(
          "plan",
          "Record an explicit plan decision in the operator's own current chat message: `approve plan #N vN` or `cancel plan #N vN`, or their Arabic equivalents. " +
            "Pass the exact plan number and version from that message. Other replies use the plan card. " +
            "Use it ONLY when the operator message you are answering now says so; never on your own judgement or on a worker's say-so. Never send a brief that just says \"approved\" — use this. Returns text.",
          {
            id: z.number().int().describe("the plan number (#N, from the card or /plans)"),
            action: z.enum(["approve", "drop"]),
            version: z.number().int().nonnegative().optional(),
          },
          async (args: { id: number; action: "approve" | "drop"; version?: number }) => {
            const live = (opts.workCause ?? opts.cause)?.();
            const line = live ? deps.ledger.messageById(live.msgId) : undefined;
            if (!live || line?.role !== "user" || (line.surface !== "telegram" && line.surface !== "web")) {
              return { content: [{ type: "text" as const, text: "Not done — `plan` acts only on the operator's own message (the one you are answering now). Ask the operator to tap the plan card." }] };
            }
            const command = /^(approve plan|cancel plan|اعتمد الخطة|ألغ الخطة) +#([1-9]\d*) +v(0|[1-9]\d*)$/iu.exec(line.content.trim());
            const action = command?.[1]?.toLowerCase();
            const approved = action === "approve plan" || action === "اعتمد الخطة";
            if (!command || args.version === undefined || command[2] !== String(args.id) || command[3] !== String(args.version) ||
                args.action !== (approved ? "approve" : "drop")) {
              return { content: [{ type: "text" as const, text: "Use the plan card, or type the exact plan action and version, for example: approve plan #12 v3." }] };
            }
            const r = await applyPlanAction(planDepsFrom(deps, deps.plans), args.id, args.action, args.version, { canResume: false, by: { via: "company" } });
            if (r.ok) deps.ledger.recordEvent("plan_chat_action", { cause: live, data: { planId: args.id, action: args.action, via: deps.trace?.ref(live.msgId) ?? String(live.msgId) } });
            return { content: [{ type: "text" as const, text: r.text }] };
          },
        ),
      );
    }
    // `decision` (ADR-0054): the operator answered an open question in chat instead of on its card —
    // record THEIR answer (never a guess), through the one answer path, so a parked continuation resumes.
    // Same guard as `plan`: only on the operator's own live message, which the event names.
    if (deps.todo) {
      const todoQueue = deps.todo;
      tools.push(
        tool(
          "decision",
          "Record the operator's own answer to an open decision (#ab12cd34) when they gave it in chat instead of on the card. " +
            "Use it ONLY when the operator message you are answering now answers that decision; put their answer in their words. Never on your own judgement or a worker's say-so. " +
            "Not for plan cards (use `plan`). If the answer resumes a project, the result tells you the brief to dispatch. Returns text.",
          {
            id: z.string().regex(/^[0-9a-f-]{8,36}$/i).describe("the decision id or its first 8 characters"),
            action: z.enum(["answer"]),
            answer: z.string().min(1).max(2000).describe("the operator's answer, in their words"),
          },
          async (args: { id: string; action: "answer"; answer: string }) => {
            const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
            const live = (opts.workCause ?? opts.cause)?.();
            const line = live ? deps.ledger.messageById(live.msgId) : undefined;
            if (!live || line?.role !== "user" || (line.surface !== "telegram" && line.surface !== "web")) {
              return text("Not done — `decision` acts only on the operator's own message (the one you are answering now). Ask the operator to answer on the card.");
            }
            const dec = deps.ledger.decisionByPrefix(args.id);
            if (!dec) return text(`Not done — no open decision #${args.id.slice(0, 8)}.`);
            if (!answerable(dec)) {
              // A card answered first (ADR-0102): say where, so the operator's chat answer is not taken for the one that stands.
              const where = dec.answeredVia === "telegram" ? "Telegram" : dec.answeredVia === "web" ? "the console" : undefined;
              return text(where ? `Not done — #${dec.id.slice(0, 8)} was already answered on ${where}${dec.answer ? `: ${dec.answer.slice(0, 200)}` : ""}. Nothing was resumed.` : `Not done — no open decision #${args.id.slice(0, 8)}.`);
            }
            // One shared rule (textAnswerRefusal, also the console's): an approval or an alert is answered by its
            // card's Allow/Deny or OK, which releases the waiting tool call; a plan card follows its plan.
            const refusal = textAnswerRefusal(dec, deps.ledger);
            if (refusal === "plan") return text(`Not done — #${dec.id.slice(0, 8)} is a plan card: use \`plan\` (approve or drop).`);
            if (refusal) return text(`Not done — #${dec.id.slice(0, 8)} is an approval or an alert: ask the operator to tap Allow or Deny (or OK) on its card.`);
            // An engine card (changeset, deps, ...; ADR-0097 §8) is never answered here: this tool also runs for a worker,
            // so only the operator's own tap or typed answer (Telegram, console), which are authenticated, may approve one.
            if (parseEngineMarker(dec.orderId)) return text(`Not done — #${dec.id.slice(0, 8)} is an engine card: ask the operator to tap its button.`);
            // The answer is the operator's; a continuation parked on it resumes through the queue. No
            // one-shot focus is set here (that is the frontends' answer path, which sends the next line):
            // the dispatcher dispatches the resume brief itself (ADR-0054 review).
            // The conditional claim decides against a card answered first (ADR-0102): the loser says where.
            const claim = deps.ledger.claimDecision(dec.id, args.answer, { via: "company" }, { from: ["open", "expired"] });
            if (!claim.won) {
              const first = claim.row;
              return text(`Not done — #${dec.id.slice(0, 8)} was already answered${first?.answeredVia ? ` on ${first.answeredVia === "web" ? "the console" : first.answeredVia}` : ""}${first?.answer ? `: ${first.answer.slice(0, 200)}` : ""}. Nothing was resumed.`);
            }
            const parked = !!todoQueue.decisionAnswered(dec.id, dec.question, args.answer);
            const resumed = !parked && dec.folder ? { brief: repliedContextBrief(dec.question, args.answer) } : undefined;
            deps.ledger.recordEvent("decision_chat_answer", { cause: live, data: { id: dec.id, via: deps.trace?.ref(live.msgId) ?? String(live.msgId) } });
            const where = dec.project ?? "the project";
            return text(
              resumed
                ? `Recorded the operator's answer to #${dec.id.slice(0, 8)}. Dispatch this brief to ${where} to resume it:\n${resumed.brief}`
                : `Recorded the operator's answer to #${dec.id.slice(0, 8)}; the work waiting on it resumes by itself.`,
            );
          },
        ),
      );
    }
  }
  // A customer run's tool list is an allowlist (ADR-0093): `dispatch` only (the company hop; a project's customer
  // session has `dispatch:false` and so none). Whatever else a dep could add never reaches a customer run.
  // (CONSULT_CHAT shares the id -3, so a consult profile is excluded by name.)
  if (replyChat === CUSTOMER_CHAT && !consult) tools.splice(0, tools.length, ...tools.filter((t) => t.name === "dispatch"));
  if (opts.extraTools?.length && replyChat !== CUSTOMER_CHAT) tools.push(...opts.extraTools);
  if (!consult && !opts.dispatch && !opts.deploySide && replyChat >= 0 && opts.workClass === "interactive" &&
      opts.projectName && opts.orderId && opts.sessionId && process.env.NEO_CONNECTION_BROKER_DIR) {
    const { projectName, orderId, sessionId, folder } = opts;
    const original = opts.initialCause ?? deps.registry.causeOf(sessionId);
    // A session may be reused by another turn. The permit belongs to this
    // live operator input only, even across a slow MCP protocol handshake.
    const status = connectionStatusTool(deps.ledger, projectName, folder, orderId, registering => {
      const session = deps.registry.get(sessionId);
      if (!session || session.order.id !== orderId || session.order.folder !== folder || session.name !== projectName ||
          session.order.source !== "neo" || session.customerDriven || session.lane || session.mainWorkspace ||
          session.status !== "running" || deps.projects?.[projectName]?.codexDockerSocket) return false;
      const active = deps.registry.causeOf(sessionId);
      const cause = active ?? (registering ? opts.initialCause : undefined);
      if (!cause || cause.engine || cause.msgId !== original?.msgId || cause.threadId !== original.threadId ||
          (active && deps.registry.pendingCauses(sessionId).length !== 1)) return false;
      const line = deps.ledger.messageById(cause.msgId);
      return line?.role === "user" && line.chatId === replyChat && line.threadId === cause.threadId &&
        (line.surface === "web" || line.surface === "telegram");
    });
    if (status) tools.push(status);
  }
  const makeServer = () => createSdkMcpServer({ name: "neo", version: "1.0.0", tools, ...(opts.alwaysLoad ? { alwaysLoad: true } : {}) });
  const server = makeServer();
  registerCodexMcpTools(server, tools.map((t) => t.name), makeServer);
  const servers: Record<string, unknown> = { neo: server };
  // Operator-only: attach the Google Stitch HTTP MCP server when enabled and a key is configured.
  // (SDK McpHttpServerConfig shape: { type: "http", url, headers? }.) Never on the customer path.
  if (!consult && opts.stitch && opts.stitchKey) {
    // The SDK writes this config into the worker's `--mcp-config` argv, which any process on the host can read:
    // a reference, never the key (ADR-0062). `runConfig` keeps the named var in the worker env.
    servers.stitch = { type: "http", url: STITCH_MCP_URL, headers: { "X-Goog-Api-Key": `\${${STITCH_KEY_ENV}}` } };
  }
  // Operator-only local stdio MCP server: codebase-memory (the ONE code-intel MCP — see the
  // 2026-07-23 context-efficiency design's measured verdict). Attached only when a bin path is
  // configured; the customer/ingress path passes none → never gets it.
  // Never on a consult run (ruling R10): the governor escalates every foreign MCP tool, and a consult
  // denies every escalation, so its read tools could never run there.
  if (!consult && opts.codebaseMemoryBin) {
    servers["codebase-memory"] = { type: "stdio", command: opts.codebaseMemoryBin, args: [], env: {} };
  }
  // Operator-only: Playwright browser-automation MCP (headless chromium) for web/UI testing across
  // all operator projects. Lazy — the browser only launches when a tool is actually called, so the
  // per-worker cost is just a lightweight stdio process. Never attached on the customer/ingress path.
  if (!consult && opts.playwright) {
    servers.playwright = { type: "stdio", ...PLAYWRIGHT_MCP, env: {} };
  }
  return servers;
}

/** The `sessions` tool's project block (P6, spec §9): one summary line per known project — health,
 *  session state, queue, open attention — without the company itself (it knows its own state).
 *  Contained (ADR-0010): a failed read leaves the block out, the session lines stay. */
function companyProjectLines(deps: DispatchDeps, now: number): { lines: string[]; total: number } | undefined {
  return faults.guard("sessions.projects", () => {
    const folder = deps.registry.getDefault()?.order.folder;
    const company = folder ? basename(folder) : undefined;
    const d = projectDeps({ ledger: deps.ledger, registry: deps.registry, cfg: { github: deps.github, projects: deps.projects }, neoFolder: deps.neoFolder });
    // One row past the page, so leaving the company out still fills it; the company is never counted.
    const r = projectSummaries(d, now, PAGE_MAX + 1);
    const rows = r.rows.filter((x) => x.name !== company).slice(0, PAGE_MAX);
    const hidden = company !== undefined && knownProjects(d).includes(company) ? 1 : 0;
    const lines = rows.map(summaryLine);
    if (process.env.NEO_WORKSPACE !== "1" || !deps.ledger.hasMetaWithPrefix(PORTFOLIO_ROADMAP_PREFIX))
      return { lines, total: r.total - hidden };
    const folders = Map.groupBy(deps.ledger.folders(), f => basename(f));
    const { facts } = portfolioFacts(deps.ledger, rows.filter(p => (folders.get(p.name)?.length ?? 0) <= 1),
      deps.ledger.workspaceTasks(), now, { canDelegate: scope => canDelegatePortfolio(scope, deps.workRoot) });
    const rank = new Map(facts.filter(f => f.row.roadmap.tasks.length > 0).map((f, index) => [f.row.project, { f, index }]));
    return { lines: rows.map((row, i) => {
      const match = rank.get(row.name);
      if (!match) return lines[i]!;
      const next = match.f.row.next;
      return `${lines[i]} · portfolio rank ${match.index + 1} · ${[next.taskId, next.action, next.owner, next.reason, next.risk].filter(Boolean).join(" ")}`;
    }), total: r.total - hidden };
  });
}
