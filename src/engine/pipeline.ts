// Frontend-agnostic message pipeline: a raw message + chat id -> follow-up routing /
// parse / route (firewall) / budget gate / start-or-resume a live SDK session -> record.
// Frontends (Telegram, later email/WhatsApp) supply `reply` and `askApproval`; the engine
// owns the logic + the live-session registry + the budget meter, so it's all testable
// without any channel.
import type { QueueMainWorkspace, CanonicalOpenClaim, QueueAdmissionFacts } from "./queue-main-workspace";
import { DEFAULT_LANES_CFG } from "./lanes";
import { CUSTOMER_SESSION_REFUSAL } from "./customer-session";
import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { DEFAULT_TRACE, type NeoConfig, type WorkerPathName, type WorkerProfile } from "../config";
import type { FollowUpTiming, Order, OrderSource, SessionInfo } from "../types";
import type { Cause, Ledger, MessageKind } from "./ledger";
import { trackApprovals, type Registry } from "./registry";
import { DEFAULT_SIZES_CFG, SIZE_USAGE, parseSizeOverride } from "./order-size";
import type { Meter, WorkClass } from "./budget";
import type { UsageMeter } from "./usage";
import { noteProjectStart, type TrustStore } from "./trust";
import { parseOrder } from "./orders";
import { route } from "./provider-router";
import { startOrder, type RunHandlers, type SessionRun, type RunDeps } from "./session-runner";
import { createAnswerPins, readAnswersCfg } from "./answer-pins";
import { neoMcpServers, operatorTurnMessage, withLiveNotes, type DispatchDeps, type ReplyMeta } from "./dispatch";
import type { TodoQueue } from "./todo-queue";
import { claimDispatcherInbox, flushDispatcherInbox, liveCompanyLink, soloDeliveryHold, type DispatcherLink } from "./dispatch-report";
import { soloEnabled, SoloHold } from "./solo-worker";
import { captureResumeCache, type ResumeCacheProbe } from "./resume-cache";
import type { CodebaseMemoryIndexer } from "./codebase-memory";
import {
  sessionContext,
  workerSelection, sessionWorkerSelection, legacyAwareWorkerSelection, decideWorkerTransition, recoverExpiredSession,
  journalFacts,
  contextWindows,
  recordSessionWindow,
  recordWorkerLaunch,
  decideContext,
  runHandoff,
  completeHandoff,
  effectiveCacheTtlMs,
  CACHE_OBS_WINDOW,
  awaitHandoff,
  trackHandoff,
  handoffHoldMs,
  handoffInFlight,
  handoffPreamble,
  handoffDeferred,
  gitUnreadable,
  continuationBrief,
  describeContextReset,
  noteStamp,
  neoNotePath,
  type ContextDecision,
} from "./context-policy";
import { measureContext, measureLive, type MeasuredContext } from "./context-meter";
import { compacted, compactFacts, gcAllowed, preCompact, type ArchiveCtx, type ArchiveDeps } from "./transcript-archive";
import { engineTimeouts } from "./limits";
import { createCheckpointWatch, createResumeProbe, type CheckpointWatch, type ResumeProbe } from "./context-checkpoint";
import { profileDeps } from "./worker-profile";
import { canResumeWith } from "./sdk-choice";
import { APPROVAL_WAIT, clearDecisionBlock, describeSession, planApprovalBlock } from "./session-status";
import type { Priority } from "./priority";
import { patientApproval, noteDenyCorrection, noteCorrection } from "./escalation";
import { DEFAULT_GOVERNOR_CFG } from "./governor";
import { refSuffix, type Trace } from "./trace";
import { faults } from "./fault";
import { CUSTOMER_CHAT } from "./chats";
import { profileFor } from "./operator-profile";
import { CORRECTIONS_DEFAULTS } from "./learn-cfg";
import { recordFinishedOrder, recordStartedOrder } from "./run-heads";
import { plainRunError, stopLine, strongerStop, type RunStop } from "./run-stop";
import { createRunCommitsRecorder, runCommitsEnv } from "./run-commits";
import { createPlanWatch } from "./plan-watch";
import { DEFAULT_PLANS_CFG, headSha, onRunEndPlans, planDepsFrom, type EditPlanCard, type PostPlan } from "./plans";
import type { ApiWaits } from "./api-wait";
import { sendProjectMessage } from "./project-message";
import { grafanaTelemetry } from "./telemetry-grafana";
import {
  apiExhaustionWarning,
  apiFailureNotice,
  apiRetryFollowUp,
  apiRetryNotice,
  resolveApiRetryDelayMs,
  shouldRetryApi,
  type ApiCooldown,
} from "./api-retry";

/** A live run the settle check closed for a context handoff (ADR-0021); run.done completes it. */
interface PendingClose {
  kind: "handoff" | "checkpoint";
  decision: ContextDecision;
  occupancy?: number;
  /** Ends the folder's "handing off" hold (awaitHandoff). */
  release: () => void;
}

/** Real backoff wait (tests inject deps.sleep instead). */
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Start a live session. Injectable for tests; defaults to the real SDK-backed runner. */
type StartFn = (order: Order, handlers: RunHandlers, deps?: RunDeps) => SessionRun;

// Registry ids currently mid pre-resume-handoff (F3): the idle-resume branch sets
// status "running" up front but has no control handle attached until AFTER the (possibly
// minutes-wide) applyContextPolicy await settles and startSession runs. Without this guard,
// a second inbound message during that window sees status "running" + no control and takes
// the SAME idle-resume branch again, starting a second concurrent resume of the same entry.
const resuming = new Set<string>();
// Operator words for a session whose resume is waiting out a context handoff, keyed by registry id:
// the resume adds them to the fresh session's brief (or as follow-ups once it is live).
interface PreparedInput {
  text: string;
  undelivered?: () => void;
}
const joinable = new Map<string, PreparedInput[]>();

// Registry id → a promise that settles once that entry's current run has ENDED and its completion
// bookkeeping ran (including starting any context handoff). A message that finds the run's channel
// already closed waits on this, then on the folder's handoff, instead of being pushed into a closed
// channel — where it was silently dropped (ADR-0021).
const runEnded = new Map<string, Promise<void>>();

// Registry id → the cause msgId whose first reply already carried its ref this turn (spec §4.3).
// Cleared at the turn's end and the run's end.
const refShown = new Map<string, number>();

/** The `operatorMessageId` a queued order carries (ADR-0125): only the operator's own line, never an engine turn or a
 *  cause with no operator message behind it. Omitted entirely when there is none, so the todo never lifts a pause. */
function operatorOrderRef(ledger: Pick<Ledger, "messageById">, cause: Cause | undefined): { operatorMessageId?: number } {
  const m = operatorTurnMessage(ledger, cause);
  return m ? { operatorMessageId: m.id } : {};
}

export type { ReplyMeta };

export interface PipelineDeps {
  cfg: NeoConfig;
  ledger: Ledger;
  /** Shared live-session registry (concurrent projects, /status, /kill, idle-close). */
  registry: Registry;
  /** Shared budget guard protecting interactive headroom. */
  meter: Meter;
  /** Usage meter — receives rate_limit_event info from runs (for /usage). */
  usage?: UsageMeter;
  /** Deliver a worker-produced file back to the channel (the `send_file` tool calls this). */
  sendFile?: (chatId: number, path: string, caption?: string) => void | Promise<void>;
  /** Post a plan card (ADR-0019): the one Telegram poster the daemon builds, shared by every
   *  operator surface. Absent (no bot token, the customer path) → no plan detection at all. */
  postPlan?: PostPlan;
  /** Redraw a posted plan card when its plan changes state (ADR-0036). */
  editPlan?: EditPlanCard;
  /** Per-project trust — when a folder is trusted, risky tools auto-approve. */
  trust: TrustStore;
  /** Send a line to the channel. `project` (a session's short name) tags worker output so a
   *  multi-project feed can show which project each message came from. `priority` (default
   *  PROGRESS) routes the line to a surface: DECISION/ALERT → the notified Decisions channel,
   *  PROGRESS/DONE → the muted firehose (see engine/priority.ts + the frontend). */
  reply: (chatId: number, text: string, project?: string, priority?: Priority, meta?: ReplyMeta) => void | Promise<void>;
  /** `signal` aborts when the engine gives up waiting (approval timeout): drop the prompt. `cause`
   *  files the prompt in the asking run's thread (a dispatched run is not the chat's session). */
  askApproval: (chatId: number, reason: string, signal?: AbortSignal, cause?: Cause, ctx?: { project?: string; folder?: string; sessionId?: string }) => Promise<"allow" | "deny">;
  /** Post a raised decision to the operator's Decisions channel (frontend-supplied; builds the
   *  inline keyboard). Threaded into neoMcpServers so the `ask_operator` tool can post — and its
   *  presence gates that tool (operator surfaces only; never the customer/ingress path). */
  postDecision?: DispatchDeps["postDecision"];
  /** Project notes (ADR-0043): gates the `project_notes` tool. Operator surfaces only. */
  notes?: DispatchDeps["notes"];
  /** The tools catalogue (ADR-0044): gates the `tool_api` relay tool. Operator surfaces only. */
  tools?: DispatchDeps["tools"];
  /** The task history (ADR-0067): gates `history_search` and `remember`. Operator surfaces only. */
  history?: DispatchDeps["history"];
  /** The worker deploy tools (W5 T25): operator surfaces only; absent or `deploy.enabled` off = no tool. */
  deploy?: DispatchDeps["deploy"];
  /** The company's `change_set` tool (W6 T17): operator surfaces only; absent or `changesets.enabled` off = no tool. */
  changesets?: DispatchDeps["changesets"];
  /** The project graph for `what_changed` dependencies (W6 T16): absent = no dependencies section. */
  whatChangedGraph?: DispatchDeps["whatChangedGraph"];
  /** The verification hub (WCCA W1, ADR-0085): gates the `report` tool and every verification step. Operator surfaces only. */
  verify?: DispatchDeps["verify"];
  /** The read-only consult runner (ADR-0050), shared with project notes; the no-progress detector's
   *  diagnosis (W1 §6.7). Operator surfaces only. */
  consult?: DispatchDeps["consult"];
  start?: StartFn;
  /** The transcript archive (W4, spec §6.4): with `transcripts.archive.enabled`, a project session gets the PreCompact
   *  hook and the compaction record, and the local trim flag. Absent: no hooks. */
  archive?: ArchiveDeps;
  /** The spend journal's session facts and the context config (W4 §6.2, §6.5): they reach dispatch through
   *  `dispatchDepsFrom`. Absent: the transcript measure and no compact facts. */
  spendBook?: DispatchDeps["spendBook"];
  contextCfg?: DispatchDeps["contextCfg"];
  /** Injectable clock (registry touch + budget window). Defaults to Date.now. */
  now?: () => number;
  /** Test seams for the context policy (default: real transcript measurement + handoff run). */
  signals?: typeof sessionContext;
  handoff?: typeof runHandoff;
  /** Capture the pre-resume transcript boundary for the cache observation fallback. */
  captureCache?: typeof captureResumeCache;
  /** Graceful-reload gate: while draining, no new orders/follow-ups start (see engine/reload.ts). */
  lifecycle?: { draining(): boolean };
  /** Shared API-throttle gate: a session throttled here arms it, and background work reads it
   *  (see engine/api-retry.ts). Absent → retries still happen, they just don't hold sibling work. */
  cooldown?: ApiCooldown;
  /** Held API waits (ADR-0060), shared with the todo queue: `todo retry` ends one now. */
  apiWaits?: ApiWaits;
  /** Injectable wait for the retry backoff (tests pass a no-op). Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable jitter source for the retry backoff. Defaults to Math.random. */
  rand?: () => number;
  /** Engine-side codebase-memory index guarantee, spread into the company `dispatch` tool's deps so
   *  a dispatched folder is indexed before its worker starts. */
  codebaseMemory?: CodebaseMemoryIndexer;
  /** The per-project todo queue (ADR-0008): the company's `dispatch` tool hands briefs to it. */
  todo?: TodoQueue;
  /** The daemon's single early launch authority, shared with queue and dispatch. */
  admission?: QueueMainWorkspace;
  /** The cause seam (ADR-0015): every recorded line is filed under its cause and the channel copy
   *  carries the ref. Absent → lines are recorded without ids or refs, exactly as before. */
  trace?: Trace;
  /** Set by `recorded()`: `reply`/`askApproval` already record every line, so nothing wraps them twice. */
  recordsLines?: boolean;
}

/** The kind of a line the caller did not name: from its priority. A finished run's `done` line is
 *  its result; untagged lines are progress. */
function kindOf(priority?: Priority): MessageKind {
  if (priority === "decision" || priority === "alert" || priority === "result") return priority;
  return priority === "done" ? "result" : "progress";
}

/** Result-like lines carry the ref of their thread; acks and replies the ref of the message they answer. */
const THREAD_REF_KINDS = new Set<MessageKind>(["result", "decision", "alert", "digest", "plan"]);

/** Re-derive a thread's state; best-effort (ADR-0010). */
function refreshThread(deps: PipelineDeps, threadId: number): void {
  if (deps.trace) faults.guard("pipeline.refreshThread", () => deps.trace!.refreshThread(threadId), { threadId });
}

/** A session's turn ended: every cause delivered during it is answered (spec §4.2). */
function answerTurn(deps: PipelineDeps, registryId: string): void {
  refShown.delete(registryId);
  const answered = deps.registry.endTurn(registryId);
  for (const threadId of new Set(answered.map((c) => c.threadId))) refreshThread(deps, threadId);
}

/**
 * Wrap reply/askApproval so every outbound line and approval round-trip is recorded — once, here,
 * the single choke point both directions pass through (Telegram + web alike). With a trace, a line
 * is filed under the cause of its session (the newest one delivered, else the last one answered),
 * else under `inbound`; the channel copy of an ack, a turn's first reply and a result-like line
 * carries the ref (spec §4.3). The record is best-effort: a ledger fault never costs the line.
 */
function recorded(deps: PipelineDeps, inbound: Cause | undefined, target: () => string | undefined): PipelineDeps {
  const { ledger, registry, trace } = deps;
  const rawReply = deps.reply;
  const rawAskApproval = deps.askApproval;
  if (!trace) {
    return {
      ...deps,
      recordsLines: true,
      reply: (c, t, project, priority) => {
        ledger.recordMessage(c, "assistant", t);
        return rawReply(c, t, project, priority);
      },
      askApproval: async (c, reason, signal, asking, ctx) => {
        ledger.recordMessage(c, "assistant", `⚠ approve? ${reason}`);
        const decision = await rawAskApproval(c, reason, signal, asking, ctx);
        ledger.recordMessage(c, "user", `approval: ${decision}`);
        return decision;
      },
    };
  }
  const mode = (deps.cfg.trace ?? DEFAULT_TRACE).showRefs;
  const now = deps.now ?? Date.now;
  const causeFor = (session: string | undefined): Cause | undefined =>
    (session !== undefined ? (registry.causeOf(session) ?? registry.lastCauseOf(session)) : undefined) ?? inbound;
  /** The first `text` line under this cause in this session's turn. */
  const firstOfTurn = (session: string | undefined, cause: Cause): boolean => {
    if (session === undefined || refShown.get(session) === cause.msgId) return false;
    refShown.set(session, cause.msgId);
    return true;
  };
  return {
    ...deps,
    recordsLines: true,
    reply: (c, t, project, priority, meta) => {
      const session = meta?.session ?? target();
      const kind = meta?.kind ?? kindOf(priority);
      // An ack always answers the message that came in; any other line, its session's turn.
      const cause = meta?.cause ?? (kind === "ack" && inbound ? inbound : causeFor(session));
      let msgId: number | undefined;
      const suffix =
        faults.guard("pipeline.recordReply", () => {
          // The folder the line worked in: named by the caller, else the project's live session's.
          const folder = meta?.folder ?? (project !== undefined ? registry.findByName(project)?.order.folder : undefined);
          msgId = trace.outbound({ chatId: c, text: t, cause, kind, project, folder, priority, at: now() });
          if (kind === "answer" && meta?.answerTo !== undefined) {
            createAnswerPins({ ledger, cfg: () => deps.cfg.answers ?? readAnswersCfg(undefined), now }).recorded(meta.answerTo, msgId);
          }
          if (!cause) return "";
          const ref = trace.ref(THREAD_REF_KINDS.has(kind) ? cause.threadId : cause.msgId);
          return refSuffix(kind, kind === "text" && firstOfTurn(session, cause), ref, mode);
        }, { project }) ?? "";
      // The channel learns which row it is posting (to bind its own id) and the line's thread.
      return rawReply(c, t + suffix, project, priority, { ...meta, kind, ...(cause ? { cause } : {}), ...(msgId !== undefined ? { msgId } : {}) });
    },
    askApproval: async (c, reason, signal, asking, ctx) => {
      const cause = asking ?? causeFor(target());
      const askId = faults.guard("pipeline.recordApproval", () =>
        trace.outbound({ chatId: c, text: `⚠ approve? ${reason}`, cause, kind: "approval", at: now() }),
      );
      const decision = await rawAskApproval(c, reason, signal, cause, ctx);
      // The verdict answers the prompt: filed under it, in the same thread.
      const verdictCause = cause && { msgId: askId ?? cause.msgId, threadId: cause.threadId };
      faults.guard("pipeline.recordApproval", () =>
        trace.outbound({ chatId: c, text: `approval: ${decision}`, cause: verdictCause, kind: "text", role: "user", at: now() }),
      );
      return decision;
    },
  };
}

/** Apply the context policy to a persisted resume id, at the `resume` boundary (ADR-0021). Returns
 *  the id to actually resume with ("" = start fresh), the idle gap measured at gate time (before the
 *  resume) and a reader for the first new assistant usage if the SDK omits it.
 *  Waits for the folder's in-flight handoff first.
 *  Never throws. An unavailable selection or required unsafe transition holds delivery. */
async function applyContextPolicy(
  folder: string,
  resumeChat: number,
  sessionInfo: SessionInfo | undefined,
  resumeId: string,
  deps: PipelineDeps,
  notify: (text: string, priority?: "alert") => void,
  /** The resume id as it is NOW. Read again after waiting out an in-flight handoff: that handoff
   *  clears the id, and measuring the stale one would run a second, context-free handoff. */
  current: () => string | undefined,
  targetDeps: RunDeps,
): Promise<{ resumeId: string; idleMs: number; cacheProbe?: ResumeCacheProbe; held?: boolean }> {
  if (!resumeId) return { resumeId: "", idleMs: 0 };
  try {
    // A handoff that outlived its hold may still own the session: hold delivery, touch nothing.
    if ((await awaitHandoff(folder)) === "timed-out") return { resumeId, idleMs: 0, held: true };
    resumeId = current() ?? "";
    if (!resumeId) return { resumeId: "", idleMs: 0 };
    const policy = deps.cfg.contextPolicy;
    const sig = measureSession(deps, folder, resumeId);
    const ttlMs = effectiveCacheTtlMs(deps.ledger.listCacheObservations(policy.cacheObsWindow ?? CACHE_OBS_WINDOW), policy);
    const targetSelection = workerSelection(targetDeps);
    const previous = legacyAwareWorkerSelection(deps.ledger, resumeId, sig.contextTokens, targetSelection);
    const transition = decideWorkerTransition({
      previous, target: targetSelection,
      measuredContextTokens: sig.contextTokens, active: false,
      safe: true,
      canResumeOldForHandoff: previous !== undefined,
    });
    if (transition.kind === "wait") {
      if (transition.reason === "legacy-context" && !previous && sig.source === "none" && sig.contextTokens === undefined &&
          recoverExpiredSession(folder, resumeChat, resumeId, sessionInfo, policy, { ledger: deps.ledger, registry: deps.registry, notify })) {
        return { resumeId: "", idleMs: 0 };
      }
      return { resumeId, idleMs: sig.idleMs, held: true };
    }
    const decision: ContextDecision = transition.kind === "handoff"
      ? { verdict: "handoff", band: "healthy", reason: transition.reason }
      : decideContext(sig, policy, ttlMs, { boundary: "resume" });
    if (decision.reason === "absolute-checkpoint" && (!previous || gitUnreadable(folder))) return { resumeId, idleMs: sig.idleMs, held: true };
    const deferred = decision.verdict !== "keep" && handoffDeferred(folder, decision, { ledger: deps.ledger, boundary: "resume", occupancy: sig.occupancy, sessionId: resumeId });
    if (deferred && (transition.kind === "handoff" || decision.reason === "absolute-checkpoint")) return { resumeId, idleMs: sig.idleMs, held: true };
    if (decision.verdict === "keep" || deferred) {
      const capture = deps.captureCache ?? captureResumeCache;
      const cacheProbe = faults.guard("pipeline.captureCache", () => capture(folder, resumeId));
      return { resumeId, idleMs: sig.idleMs, cacheProbe };
    }
    if (decision.verdict === "clear") {
      deps.ledger.clearSessionsFor(folder);
      deps.ledger.recordContextEvent(folder, "clear", sig.occupancy, undefined, { reason: decision.reason, boundary: "resume", sessionId: resumeId });
      notify(describeContextReset("clear", sig.occupancy, policy, decision.reason, "resume"), "alert");
      return { resumeId: "", idleMs: 0 };
    }
    // handoff: run it against the fat session (bounded), which clears; then fresh.
    const handoff = deps.handoff ?? runHandoff;
    const target: SessionInfo = sessionInfo ?? {
      id: "",
      name: "",
      sdkSessionId: resumeId,
      order: { id: "", source: "neo", folder, task: "", chatId: 0, createdAt: 0 },
      status: "idle",
      startedAt: 0,
      lastActivityAt: 0,
    };
    await handoff(target, policy, {
      registry: deps.registry,
      ledger: deps.ledger,
      runDeps: profileDeps(deps.cfg, "handoff", { instructionFiles: null, restrictedWorkerNetwork: target.customerDriven === true || target.lane?.customer === true || target.order.source === "customer" }),
      ...(transition.kind === "handoff" || decision.reason === "absolute-checkpoint" ? { requireContinuity: true } : {}),
      decision,
      boundary: "resume",
      notify,
    });
    if ((transition.kind === "handoff" || decision.reason === "absolute-checkpoint") && current()) return { resumeId, idleMs: sig.idleMs, held: true };
    return { resumeId: "", idleMs: 0 };
  } catch {
    return { resumeId, idleMs: 0, held: true }; // selection/measurement failures cannot authorize an incompatible launch
  }
}

/** The one context reading of the pipeline's gates (spec §6.2): journal first, transcript second (the `signals` seam
 *  stands in for the transcript reader). Never throws. */
function measureSession(deps: PipelineDeps, folder: string, sessionId: string, now: () => number = deps.now ?? (() => Date.now())): MeasuredContext {
  return measureContext(folder, sessionId, {
    facts: journalFacts(deps.ledger),
    ...(deps.signals ? { transcript: deps.signals } : {}),
    windowTokensByModel: contextWindows(deps.ledger, deps.cfg.contextPolicy.windowTokensByModel, sessionId),
    now,
  });
}

/**
 * Handle one inbound message. Returns the live `SessionRun` when it started/resumed a
 * session, or `null` for a follow-up / error / refusal / throttle.
 */
export async function handleMessage(
  text: string,
  chatId: number,
  deps: PipelineDeps,
  source: OrderSource = "neo",
  /** The operator line's cause, from `trace.inbound` (which already wrote the line). */
  cause?: Cause,
): Promise<SessionRun | null> {
  const { registry, meter, ledger } = deps;
  const now = deps.now ?? (() => Date.now());
  const start = deps.start ?? startOrder;

  // Graceful reload in progress — refuse up front so nothing new starts mid-drain.
  if (deps.lifecycle?.draining()) {
    await deps.reply(chatId, "♻️ Neo is reloading — open sessions are being saved; send that again in a moment.");
    return null;
  }

  // Durable conversation log: capture the inbound line (a given cause means trace.inbound already
  // wrote it), then record every outbound line and approval round-trip (see `recorded`).
  if (!cause) ledger.recordMessage(chatId, "user", text);
  // The session this message is delivered to, once known: its lines are filed under its turn's cause.
  // The cause itself is delivered with the input (the session's control, or startSession), so it
  // lines up with what the runner's turns consume.
  let target: string | undefined;
  deps = recorded(deps, cause, () => target);
  const deliver = (id: string): void => void (target = id);
  // Start acknowledgements in order, including their durable chat records.
  // A slow transport must not hold an admitted slot or a later follow-up.
  const acknowledge = (text: string): void =>
    faults.contain("pipeline.ack", () => deps.reply(chatId, text, undefined, undefined, { kind: "ack" }));

  // Anthropic is actively REJECTING a window: say so, with its real reset, then carry on. This sits
  // ahead of every branch below because most operator messages are plain-text follow-ups that
  // return from branch 1 — warning only on `/open` would miss them. Advisory, never a refusal: the
  // engine does not gate the operator's own turn, it just stops them guessing why a turn failed
  // (ADR 0001). Default priority keeps it in their own chat — a rejected window lasts hours, and an
  // "alert" would repost this line into the unmuted Decisions channel on every message.
  const exhausted = apiExhaustionWarning(deps.usage?.rateLimits(), now());
  const warn = (): void => {
    if (exhausted) faults.contain("pipeline.limitWarning", () => deps.reply(chatId, exhausted));
  };

  // 1. Plain-text follow-up. The DEFAULT target is the always-on company (source:"neo"), which
  //    decides what to do with the order. A project is addressed EXPLICITLY and ONE-SHOT: a chat's
  //    focus (mode "once") reverts to the company after this one message, so a stray next message
  //    never sticks to a project. An explicit `/pin` (mode "pinned") holds focus across messages.
  //    An order that starts with a size override (`/quick …`, `/full …`, ADR-0072) is plain text too: it
  //    goes to the addressed session with its prefix, so the chief of staff sees it (the tools read it
  //    from this message in code). With nothing after it, it is answered here and goes to nobody.
  const sizeOrder = text.trim().startsWith("/") ? parseSizeOverride(text, deps.cfg.sizes ?? DEFAULT_SIZES_CFG) : undefined;
  if (sizeOrder && !sizeOrder.rest) {
    await deps.reply(chatId, SIZE_USAGE);
    return null;
  }
  const focus = registry.getFocus(chatId);
  const addressed = focus?.session ?? registry.getDefault();
  if (addressed && (!text.trim().startsWith("/") || sizeOrder)) {
    const oneShot = focus?.mode === "once"; // consumed once we actually deliver this message
    const out = await deliverToSession(addressed, text, chatId, deps, cause, {
      now,
      start,
      beforeResume: warn,
      deliver,
      // A message to the company carries any dispatch results still waiting in the dispatcher inbox
      // (e.g. runs cut short by a reload), so the dispatcher sees them before it acts (ADR-0007).
      // Taken only on the two delivering paths, never when the message is turned away.
      body: (live, control) => {
        const words = text.trim();
        if (live.id !== registry.getDefault()?.id || control?.closed?.() === true) return { text: words };
        const pending = claimDispatcherInbox(ledger, now());
        return pending ? { text: `${pending.text}\n\n${words}`, undelivered: pending.restore } : { text: words };
      },
      closingNotice: (name, why) => deps.reply(chatId, `⏳ ${name} ${why} — your message will follow`),
      onResume: live => acknowledge(`↩︎ resuming ${live.name}…`),
    });
    if (out.kind === "steered") warn();
    if (out.kind === "joined") {
      acknowledge(`↩︎ added — ${out.live.name} is handing off its context; the fresh session gets this too`);
      return null;
    }
    if (out.kind === "refused") {
      await deps.reply(chatId, out.text);
      return null;
    }
    if (out.kind === "held") {
      await deps.reply(chatId, await holdMessage(out.live, text, chatId, deps, cause, now()));
      return null;
    }
    if (out.kind === "closing") {
      await deps.reply(chatId, `⏳ ${addressed.name} is still closing — send that again in a moment`);
      return null;
    }
    if ((out.kind === "steered" || out.kind === "resumed") && addressed.id !== registry.getDefault()?.id && chatId !== CUSTOMER_CHAT) {
      noteFollowUp(deps, addressed, cause, now());
    }
    // Focus intentionally NOT consumed here — the re-send should still reach this project.
    if (out.kind === "reopening") {
      await deps.reply(chatId, `⏳ ${out.live.name} is reopening — send that again in a moment`);
      return null;
    }
    if (out.kind === "steered") {
      if (oneShot) registry.clearFocus(chatId);
      if (out.held === "approval") {
        acknowledge(`↩︎ queued for ${out.live.name}. ${APPROVAL_WAIT}`);
        return null;
      }
      const when = out.midTurn ? "it'll see this at its next step" : "runs after its current turn";
      acknowledge(`↩︎ queued for ${out.live.name} (${when}) — ${describeSession(registry, out.live, now(), deps.cfg.liveness)}`);
      return null;
    }
    if (oneShot) registry.clearFocus(chatId);
    return out.run;
  }

  // 2. Parse a new order.
  const parsed = parseOrder(text, source, chatId);
  if ("error" in parsed) {
    await deps.reply(chatId, parsed.error);
    return null;
  }

  // 3. Compliance firewall — customer work never reaches the subscription.
  const decision = route(parsed, deps.cfg);
  if ("refuse" in decision) {
    await deps.reply(chatId, `refused: ${decision.refuse}`);
    return null;
  }

  // Canonical source identity is resolved before reserving; private SDK paths never reach Git here.
  try { parsed.folder = realpathSync(parsed.folder); } catch { await deps.reply(chatId,"refused: project folder unavailable"); return null; }
  if(ledger.listMainWorkspaces({}).some(w=>parsed.folder===w.path||parsed.folder.startsWith(w.path+'/'))){await deps.reply(chatId,'⏸ owned workspace paths cannot be opened as canonical projects');return null;}
  const existing = registry.findByFolder(parsed.folder);
  if(existing) {
    const out=await deliverToSession(existing,parsed.task,chatId,deps,cause,{now,start,deliver,beforeResume:warn});
    if(out.kind==='resumed')return out.run;
    if(out.kind==='steered'){warn();return null;}
    if(out.kind==='joined'){acknowledge(`↩︎ added — ${out.live.name} is handing off its context; the fresh session gets this too`);return null;}
    await deps.reply(chatId,out.kind==='refused'?out.text:await holdMessage(existing,parsed.task,chatId,deps,cause,now()));
    return null;
  }
  let admitted=claimInteractive(deps,parsed.folder);
  if(admitted && 'wait'in admitted){await deps.reply(chatId,`⏸ ${admitted.wait} — this order was not started`);return null;}
  let transferred=false;
  let created:SessionInfo|undefined;
  try {
    warn();

  // 4. NO budget gate here — this is the operator's own interactive turn. The interactive reserve
  //    is a ceiling on BACKGROUND work (the scheduler and scheduler-fired dispatches read it), held
  //    FOR this turn; applying it here refused the very thing it protects (ADR 0001). The rate-limit
  //    warning that replaced it lives at the TOP of this function, because most operator messages
  //    are plain text and return from the follow-up branch long before reaching here.
  //    handleMessage is the operator's ONLY entry point (every caller uses the default source
  //    "neo"), so every worker it launches is classed `interactive` below — and the company's
  //    `dispatch` tool inherits that class, which is what keeps a conversational order from being
  //    held by a reserve that exists to serve it.

  // 5. Resume a prior session for this folder/chat, if one was recorded.
  const targetDeps = profileDeps(deps.cfg, "project");
  const priorResume = ledger.lastSessionFor(parsed.folder, parsed.chatId, deps.cfg.providers?.ownWork);
  const gate = priorResume
    ? await applyContextPolicy(parsed.folder, parsed.chatId, undefined, priorResume, deps, (t, pr) => void deps.reply(chatId, t, undefined, pr), () =>
        ledger.lastSessionFor(parsed.folder, parsed.chatId, deps.cfg.providers?.ownWork),
        targetDeps,
      )
    : { resumeId: "", idleMs: 0 };
  if (gate.held) {
    // The durable submission may be released as soon as it is saved. It
    // must not contend with the reservation of this abandoned opening.
    if (admitted) {
      deps.admission!.releaseCanonical(admitted);
      admitted = undefined;
    }
    const text = deps.todo
      ? await deps.todo.submit({ project: basename(parsed.folder), brief: parsed.task, workClass: "interactive", lane: "queue", ...operatorOrderRef(deps.ledger, cause), ...(cause ? { cause } : {}) }, dispatchDepsFrom(deps, chatId), chatId)
      : `⏸ worker is switching sessions — this order was not delivered; please send it again: "${parsed.task.trim().slice(0, 300)}"`;
    faults.contain("pipeline.heldOpen", () => deps.reply(chatId, text));
    return null;
  }
  const resume = gate.resumeId;

  recordStartedOrder(ledger, parsed, cause ? { cause } : undefined);
  const refuseOpening = () => {
    const text = "⏸ Project admission changed during preparation. This order was not started. Please send it again.";
    faults.guard("pipeline.openRefused", () => ledger.recordOutcome(parsed.id, "error", text), { orderId: parsed.id });
    faults.contain("pipeline.openRefusal", () => deps.reply(chatId, text));
    return null;
  };

  // 6. Register the project and start its live session (control handle for follow-up/kill/idle).
  try { if (realpathSync(parsed.folder) !== parsed.folder) return refuseOpening(); }
  catch { return refuseOpening(); }
  // A reply can seed a resumable entry while the context gate is waiting.
  if (registry.findByFolder(parsed.folder) || deps.lifecycle?.draining() || admitted && deps.admission!.recheckCanonical(admitted, {
    ...interactiveHolds, hostCap: (deps.cfg.lanes ?? DEFAULT_LANES_CFG).maxDispatchesHost,
  })) return refuseOpening();
  const session = registry.add(parsed, now());
  created=session;
  if (admitted && !deps.admission!.bindCanonical(admitted, parsed.id, session.id)) return refuseOpening();
  acknowledge(`opening ${parsed.folder} (${decision.provider})${resume ? " — resuming" : ""}…`);
  deliver(session.id);
  const launched = startSession(
    parsed,
    session.id,
    chatId,
    deps,
    now,
    start,
    { ...targetDeps,
      resume: resume || undefined,
      codexDockerSocket: deps.cfg.projects?.[session.name]?.codexDockerSocket,
      codexNetworkDomains: parsed.source === "customer" ? undefined : deps.cfg.projects?.[session.name]?.codexNetworkDomains,
      mcpServers: neoMcpServers(dispatchDepsFrom(deps), chatId, { dispatch: false, workClass: "interactive", folder: parsed.folder, projectName: session.name, sessionId: session.id, orderId: parsed.id, initialCause: cause, cause: turnCause(registry, session.id), workCause: () => registry.causeOf(session.id), stitch: true, stitchKey: deps.cfg.stitchApiKey, codebaseMemoryBin: deps.cfg.codebaseMemoryBin, playwright: true, answer: true }),
    },
    gate.idleMs,
    gate.cacheProbe,
    cause,
    admitted,
  );
  transferred=true;
  return launched;
  } finally {
    if(!transferred) {
      if(created&&registry.get(created.id)===created)registry.remove(created.id);
      if(admitted)deps.admission!.releaseCanonical(admitted);
    }
  }
}

/** The operator's message met a worker transition that is held. It is never dropped (operator, 2026-11-12): a
 *  project's words are saved in the todo queue (durable in the ledger, first in first out per project, with its
 *  retry, cancel and long-wait alert) and start by themselves once the project can take them; the company's go into
 *  the dispatcher inbox, which the company reads with its next wake or message. Without a queue the words are quoted
 *  back so the operator can send them again. Returns the line to tell the operator. */
async function holdMessage(live: SessionInfo, text: string, chatId: number, deps: PipelineDeps, cause: Cause | undefined, at: number): Promise<string> {
  const words = text.trim();
  if (live.id === deps.registry.getDefault()?.id) {
    deps.ledger.queueDispatcherReport("operator", `[operator message, held while the company switched sessions] ${words}`, at, cause);
    return "⏸ worker is switching sessions — your message is saved and will reach the company with its next wake or message";
  }
  if (!deps.todo) return `⏸ worker is switching sessions — not delivered; please send it again: "${words.slice(0, 300)}"`;
  const queued = await deps.todo.submit({ project: live.name, brief: words, workClass: "interactive", lane: "queue", ...operatorOrderRef(deps.ledger, cause), ...(cause ? { cause } : {}) }, dispatchDepsFrom(deps, chatId), chatId);
  return `⏸ worker is switching sessions — your message is saved and will be sent automatically when it is ready\n${queued}`;
}

const interactiveHolds:QueueAdmissionFacts={paused:false,conflict:false,draining:false,cooldown:false,reserve:false,handoff:false,commitFinish:false};
function claimInteractive(deps:PipelineDeps,folder:string,resume?:SessionInfo):CanonicalOpenClaim|{wait:string}|undefined {
  return deps.admission?.claimCanonical(folder,{...interactiveHolds,draining:deps.lifecycle?.draining()??false,hostCap:(deps.cfg.lanes??DEFAULT_LANES_CFG).maxDispatchesHost},resume);
}

/** What delivering a message into an open session did (ADR-0061): steered into a live run (`midTurn`: seen at
 *  its next step; else after its in-flight turn), resumed an idle one, or turned away (still closing, or
 *  already reopening). */
export type DeliverOutcome =
  | { kind: "steered"; live: SessionInfo; midTurn: boolean; held?: "approval" }
  | { kind: "resumed"; live: SessionInfo; run: Promise<SessionRun> }
  | { kind: "held"; live: SessionInfo }
  | { kind: "closing" }
  | { kind: "reopening"; live: SessionInfo }
  /** Added to a resume that is waiting out the folder's context handoff: the fresh session gets it too. */
  | { kind: "joined"; live: SessionInfo }
  /** A customer session (ADR-0093): operator input never goes into it. Nothing was delivered, resumed or started. */
  | { kind: "refused"; text: string };

/** A message to a project soon after its newest result line is a `follow_up` correction (W7 T30, spec §10.1), when
 *  `corrections.followUpWindowMs` > 0. A pointer (the message id, the result's order), never the words. */
function noteFollowUp(deps: PipelineDeps, s: SessionInfo, cause: Cause | undefined, at: number): void {
  const window = deps.cfg.corrections?.followUpWindowMs ?? CORRECTIONS_DEFAULTS.followUpWindowMs;
  if (window <= 0) return;
  faults.guard("pipeline.followUp", () => {
    const last = deps.ledger.lastResultLineAt(s.name);
    if (last === undefined || at - last > window) return;
    noteCorrection(
      { ledger: deps.ledger, cfg: deps.cfg.corrections, now: () => at },
      { kind: "follow_up", project: s.name, folder: s.order.folder, orderId: s.order.id, ...(cause ? { threadId: cause.threadId, msgId: cause.msgId } : {}) },
      { customer: s.customerDriven === true },
    );
  });
}

/** Deliver one message into an open session exactly as the operator's own message is (ADR-0061): the one
 *  path for `handleMessage` and the chief of staff's `project_message`. A live worker gets it as a steer
 *  follow-up (with any live notes, ADR-0050) and any raised decision block is cleared; an idle one is
 *  resumed with its SDK session; a closing one is waited for briefly, then turned away. */
export async function deliverToSession(
  addressed: SessionInfo,
  text: string,
  chatId: number,
  deps: PipelineDeps,
  cause: Cause | undefined,
  hooks: {
    now: () => number;
    start: StartFn;
    /** The session the message went to, once known (its lines are filed under the turn's cause). */
    deliver?: (id: string) => void;
    /** The text to deliver (default: the trimmed message). */
    body?: (live: SessionInfo, control: ReturnType<Registry["getControl"]>) => PreparedInput;
    /** Said while waiting for a closing session. */
    closingNotice?: (name: string, why: string) => unknown;
    /** Runs once a resume is under way (e.g. the operator's "resuming…" line). */
    onResume?: (live: SessionInfo) => void | Promise<void>;
    beforeResume?: () => void | Promise<void>;
  },
): Promise<DeliverOutcome> {
  const { registry } = deps;
  const now = hooks.now;
  // Before any follow-up, resume or wait (ADR-0093): a customer session takes no operator input.
  if (addressed.customerDriven) return { kind: "refused", text: CUSTOMER_SESSION_REFUSAL(addressed.name) };
  if (registry.getControl(addressed.id)?.closed?.() === true) {
    // Dispatch has its own supervisor and does not install a pipeline completion
    // promise. Never tell the sender a closed queue will accept another input.
    if (!runEnded.has(addressed.id)) return { kind: "closing" };
    const why = handoffInFlight(addressed.order.folder) ? "is handing off its context" : "is closing";
    faults.contain("pipeline.closingNotice", () => hooks.closingNotice?.(addressed.name, why));
  }
  const live = registry.getControl(addressed.id)?.closed?.()===true
    ? await pastClose(registry, addressed, handoffHoldMs(deps.cfg.contextPolicy)) : addressed;
  if (!live || live !== addressed || registry.get(live.id) !== live) return { kind: "closing" };
  const control = registry.getControl(live.id);
  if (control?.closed?.()) return { kind: "closing" };
  const body = (): PreparedInput => hooks.body?.(live, control) ?? { text: text.trim() };
  const sized = text.trim().startsWith("/") ? parseSizeOverride(text, deps.cfg.sizes ?? DEFAULT_SIZES_CFG) : undefined;
  if (control && live.status === "running" && sized && live.id !== registry.getDefault()?.id) {
    try {
      const transition = decideWorkerTransition({ previous: sessionWorkerSelection(deps.ledger, live.sdkSessionId),
        target: workerSelection(profileDeps(deps.cfg, "project", { orderSize: sized.size })),
        active: true, safe: false, canResumeOldForHandoff: false });
      if (transition.kind !== "keep") {
        if (deps.todo) {
          const queued = await deps.todo.submit({ project: live.name, brief: text.trim(), workClass: "interactive", lane: "queue", ...operatorOrderRef(deps.ledger, cause), operatorSize: sized.size, ...(cause ? { cause } : {}) }, dispatchDepsFrom(deps, chatId), chatId);
          return { kind: "refused", text: queued };
        }
        return { kind: "held", live };
      }
    } catch { return { kind: "held", live }; }
  }
  if (control && live.status === "running") {
    // Live worker. The words steer: a Claude worker sees them at its next step mid-turn; one that can't
    // steer (Codex) runs them after the in-flight turn.
    const hold = soloDeliveryHold(live, "interactive", control, deps.cfg.providers?.ownWork);
    if (hold) return { kind: "refused", text: hold };
    const approval = live.blockedOn?.kind === "approval";
    const steer = () => {
      const input = body();
      try { control.followUp(withLiveNotes(deps, live.id, live.order.folder, input.text, now()), "steer", cause); }
      catch (error) {
        if (input.undelivered) faults.guard("pipeline.restoreSteer", input.undelivered);
        throw error;
      }
    };
    try {
      // A last-moment refusal must roll back the inbox and notes taken by body().
      if (soloEnabled()) deps.ledger.transaction(steer);
      else steer();
    } catch (error) {
      if (error instanceof SoloHold) return { kind: "refused", text: error.message };
      throw error;
    }
    hooks.deliver?.(live.id);
    registry.touch(live.id, now());
    // The message answers (or replaces) a raised DECISION. A pending approval is left alone — it is still
    // suspending the worker mid-tool and clears on its verdict.
    clearDecisionBlock(registry, live.id);
    return { kind: "steered", live, midTurn: control.steersMidTurn === true, ...(approval ? { held: "approval" as const } : {}) };
  }
  // Idle/ended project — resume the SAME registry entry, carrying its sdk session id.
  const joining = joinable.get(live.id);
  if (joining) {
    const words = text.trim();
    joining.push({
      text: words,
      undelivered: () => faults.contain("pipeline.joinedNotice", () => deps.reply(chatId,
        `⚠️ not delivered to ${live.name} — please send again: "${words.slice(0, 300)}"`, live.name, "alert", { cause })),
    });
    return { kind: "joined", live };
  }
  if (resuming.has(live.id)) return { kind: "reopening", live };
  // The run ended but its context handoff is still writing the note: the resume below waits for it.
  if (handoffInFlight(live.order.folder)) faults.contain("pipeline.closingNotice", () => hooks.closingNotice?.(live.name, "is handing off its context"));
  const run = await resumeSession(live, body, chatId, deps, now, hooks.start, () => hooks.onResume?.(live), cause, sized?.size, hooks.beforeResume);
  if (!run) {
    if (sized && live.id !== registry.getDefault()?.id && deps.todo) {
      const queued = await deps.todo.submit({ project: live.name, brief: text.trim(), workClass: "interactive", lane: "queue", ...operatorOrderRef(deps.ledger, cause), operatorSize: sized.size, ...(cause ? { cause } : {}) }, dispatchDepsFrom(deps, chatId), chatId);
      return { kind: "refused", text: queued };
    }
    return { kind: "held", live };
  }
  hooks.deliver?.(live.id);
  return { kind: "resumed", live, run: Promise.resolve(run) };
}

/** The entry as it is once any CLOSE in progress is over. A run whose channel is already closed (a
 *  context handoff, an idle-close) drops a pushed follow-up silently, so a message for it waits for
 *  the run to end and the folder's handoff to finish, then goes down the resume path (ADR-0021). */
async function pastClose(registry: Registry, s: SessionInfo, maxMs: number): Promise<SessionInfo | undefined> {
  if (registry.getControl(s.id)?.closed?.() !== true) return s;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"limit">((res) => (timer = setTimeout(() => res("limit"), maxMs)));
  const ended = await Promise.race([runEnded.get(s.id)?.then(() => "ended" as const) ?? Promise.resolve("ended" as const), limit]);
  clearTimeout(timer);
  if (ended === "limit") return undefined; // the run never ended: the caller answers instead of hanging
  await awaitHandoff(s.order.folder); // bounded by trackHandoff
  return registry.get(s.id) ?? s;
}

/** Resume an idle/ended session's SAME registry entry with `task`, carrying its sdk session id
 *  through the context-policy gate. The one resume path behind an operator follow-up and a
 *  dispatcher wake (deliverToCompany). The caller has already checked `resuming`. */
async function resumeSession(
  live: SessionInfo,
  task: string | (() => PreparedInput),
  chatId: number,
  deps: PipelineDeps,
  now: () => number,
  start: StartFn,
  /** Begin the operator's "resuming…" line after admission and context checks. */
  announce?: () => void | Promise<void>,
  /** The operator message this resume answers (the caller already delivered it to the session). */
  cause?: Cause,
  orderSize?: RunDeps["orderSize"],
  beforeResume?: () => void | Promise<void>,
  workClass: WorkClass = "interactive",
): Promise<SessionRun | null> {
  const { registry, ledger } = deps;
  if(resuming.has(live.id)||registry.get(live.id)!==live)return null;
  let admitted:ReturnType<typeof claimInteractive>;
  let transferred=false, marked=false;
  const resumed: Order = { ...live.order, id: crypto.randomUUID(), task: typeof task === "string" ? task : "", createdAt: now() };
  // Guard BEFORE the first await: anything arriving meanwhile (a second operator message, a
  // dispatcher wake) must see this entry as reopening, never resume it a second time. Operator
  // words that arrive meanwhile join this resume (`joinable`) instead of being turned away.
  resuming.add(live.id);
  const joined: PreparedInput[] = [];
  let first: PreparedInput | undefined;
  let recordedAttempt = false;
  const returnInputs = (count: number) => {
    if (first?.undelivered) faults.guard("pipeline.restoreResume", first.undelivered, { orderId: resumed.id });
    for (const input of joined.slice(0, count)) input.undelivered?.();
  };
  joinable.set(live.id, joined);
  try {
    // A settle handoff keeps the ended run's admission slot until its note is written, so claiming
    // first would refuse the operator's own message (canonical_pool_active). Wait the handoff out,
    // then claim: the message goes straight into the fresh session the handoff prepared.
    if (handoffInFlight(live.order.folder)) await awaitHandoff(live.order.folder);
    if (registry.get(live.id)!==live) return null;
    admitted=claimInteractive(deps,live.order.folder,live);
    if(admitted&&'wait'in admitted){admitted=undefined;return null;}
    await beforeResume?.();
    const targetDeps = runConfigFor(live.id, registry, deps, chatId, "", resumed.id, orderSize, workClass);
    // Resume only under the SDK that minted the id — after `/sdk claude` a Codex thread id (or
    // vice versa) is not a resume target, it is a dead session that kills the run.
    const resumable = live.sdkSessionId && canResumeWith(live.sdkProvider, deps.cfg.providers?.ownWork);
    const gate = resumable
      ? await applyContextPolicy(live.order.folder, live.order.chatId, live, live.sdkSessionId, deps, (t, pr) => void deps.reply(chatId, t, live.name, pr), () => registry.get(live.id)?.sdkSessionId, targetDeps)
      : { resumeId: "", idleMs: 0 };
    if (gate.held) return null;
    if (workClass === "background" && soloDeliveryHold(live, workClass, undefined, targetDeps.provider)) return null;
    if (typeof task === "function") {
      first = task();
      resumed.task = first.text;
    }
    // Keep ownership until the runner takes its first input. A synchronous
    // start failure or a rejected asynchronous open can still return it.
    const included = joined.length;
    if (included) resumed.task = [resumed.task, ...joined.map(item => item.text)].filter(Boolean).join("\n\n");
    recordStartedOrder(ledger, resumed, cause ? { cause } : undefined);
    recordedAttempt = true;
    if(registry.get(live.id)!==live||deps.lifecycle?.draining())return null;
    registry.setStatus(live.id, "running", now());
    marked=true;
    if(admitted&&!deps.admission!.bindCanonical(admitted,resumed.id,live.id))return null;
    registry.touch(live.id, now());
    if(deps.lifecycle?.draining() || admitted&&deps.admission!.recheckCanonical(admitted,{...interactiveHolds,hostCap:(deps.cfg.lanes??DEFAULT_LANES_CFG).maxDispatchesHost}))return null;
    if (announce) faults.contain("pipeline.resumeNotice", announce, { folder: resumed.folder, orderId: resumed.id });
    const run = startSession(
      resumed,
      live.id,
      chatId,
      deps,
      now,
      start,
      { ...targetDeps, resume: gate.resumeId || undefined },
      gate.idleMs,
      gate.cacheProbe,
      cause,
      admitted,
      first?.undelivered || included ? () => returnInputs(included) : undefined,
    );
    transferred=true;
    // Words that joined after the brief was built reach the now-live session as follow-ups.
    joinable.delete(live.id);
    for (const input of joined.slice(included)) {
      const current = registry.getControl(live.id);
      if (!current || current.closed?.()) { input.undelivered?.(); continue; }
      try { current.followUp(input.text, "steer", cause); }
      catch (error) {
        input.undelivered?.();
        faults.report("pipeline.joinedFollowUp", error, { orderId: resumed.id });
      }
    }
    // The company is live again: hand it any dispatch result turned away while it was reopening.
    if (live.id === registry.getDefault()?.id) faults.contain("pipeline.flushDispatcherInbox", () => flushDispatcherInbox(ledger, liveCompanyLink(registry, deps.lifecycle), now()));
    return run;
  } finally {
    if (joinable.get(live.id) === joined) joinable.delete(live.id);
    resuming.delete(live.id);
    if(!transferred){
      if(marked&&registry.get(live.id)===live)registry.setStatus(live.id,'idle');
      if(admitted&&!('wait'in admitted))deps.admission!.releaseCanonical(admitted);
      if (recordedAttempt) faults.guard("pipeline.resumeRefused", () => {
        if (!ledger.getOutcome(resumed.id)) ledger.recordOutcome(resumed.id, "error", "Resume did not start.");
      }, { orderId: resumed.id });
      returnInputs(joined.length);
    }
  }
}

/**
 * Deliver a dispatch report to the company (the dispatcher, ADR-0007). A live company gets it as a
 * follow-up; an idle one is resumed with it only when `wake` is set (final results — never progress
 * digests). Quiet: no "queued/resuming" line per report. Returns false when it could not deliver —
 * no company, the engine is draining, the company is mid-reopen, its channel is closing, or no
 * wake was asked — and the caller keeps the report.
 */
export async function deliverToCompany(
  text: string,
  chatId: number,
  deps: PipelineDeps,
  opts: Parameters<DispatcherLink["deliver"]>[1],
): Promise<boolean> {
  const { registry } = deps;
  const now = deps.now ?? (() => Date.now());
  const company = registry.getDefault();
  if (!company || deps.lifecycle?.draining()) return false;
  const control = registry.getControl(company.id);
  if (soloDeliveryHold(company, "background", control, deps.cfg.providers?.ownWork)) return false;
  if (control) {
    if (control.closed?.() === true) return false;
    // A dispatch result carries its thread: the company's turn that reads it is filed there.
    // A dispatch report is an engine brief for the company: it waits for the turn, never steers it.
    const deliver = () => {
      const brief = withLiveNotes(deps, company.id, company.order.folder, text, now());
      // Mark engine input for ADR-0072, independently of the session's original work class.
      if (opts.cause) control.followUp(brief, "after-turn", { ...opts.cause, engine: true });
      else control.followUp(brief, "after-turn");
    };
    try {
      if (soloEnabled()) deps.ledger.transaction(deliver);
      else deliver();
    } catch (error) {
      if (error instanceof SoloHold) return false;
      throw error;
    }
    registry.touch(company.id, now());
    return true;
  }
  // Wake ONLY a company that is truly at rest. "running" with no control means something else owns
  // it right now — a resume in progress, an ingress brief's one-shot run — and a second resume of
  // the same SDK session would race it. The report stays in the inbox for a later flush.
  if (!opts.wake || company.status === "running" || resuming.has(company.id)) return false;
  const task = opts.undelivered ? () => ({ text, undelivered: opts.undelivered }) : text;
  return (await resumeSession(company, task, chatId, deps, now, deps.start ?? startOrder, undefined,
    opts.cause ? { ...opts.cause, engine: true } : undefined, undefined, undefined, soloEnabled() ? "background" : "interactive")) !== null;
}

/** The DispatchDeps a worker's in-process tools (and the todo queue's releases) run with: the
 *  pipeline deps plus the dispatch knobs from config. With `chatId`, dispatch results report to the
 *  company through `companyLink` (it can wake an idle company); without it, dispatch falls back to
 *  the live-only link. The ONE place this mapping lives. */
export function dispatchDepsFrom(deps: PipelineDeps, chatId?: number): DispatchDeps {
  // With a trace, dispatch lines (digests, results, a released todo's whole run) are filed in their
  // thread through the one recording wrapper — added here when the caller passed raw frontend deps.
  if (deps.trace && !deps.recordsLines) deps = recorded(deps, undefined, () => undefined);
  const pipeline = deps;
  return {
    ...deps,
    ...{mainWorkspaceAdmission:deps.admission},
    verify: deps.verify, // WCCA W1: the hub reaches dispatch (and the todo queue's launcher) here
    changesets: deps.changesets, // W6 T17 (ADR-0103): the company's `change_set` tool; absent/off = no tool
    whatChangedGraph: deps.whatChangedGraph, // W6 T16: the dependencies section of `what_changed`
    whatChanged: deps.cfg.whatChanged, // W2 (ADR-0086): the `what_changed` tool on operator paths; absent/off = no tool
    telemetry: deps.cfg.observability?.enabled ? grafanaTelemetry(deps.cfg) : undefined, // W2 T31 (ADR-0087): off unless `observability.enabled`
    consult: deps.consult, // W1 §6.7 diagnosis consult (operator surfaces only)
    noProgress: deps.cfg.noProgress,
    answers: deps.cfg.answers, // ADR-0127: absent/`pin:false` = no `answer` tool
    corrections: deps.cfg.corrections, // W7 T30: recording of the operator's denials
    subagents: deps.cfg.subagents, // W4 §7: team agents' caps; absent = none
    leads: deps.cfg.leads, // ADR-0122: the lead knobs (1M flag, context pack, planner effort, advisor, ladder); absent = off
    planner: deps.cfg.planner, // ADR-0063: the planner and implementer helpers' model, effort and caps reach a dispatched worker
    implementer: deps.cfg.implementer,
    handoffNotesDir: deps.cfg.handoffNotesDir, // ADR-0031: the one engine folder the project fence lets a worker write
    briefs: deps.cfg.briefs, // W4 §5 (ADR-0091): the brief carrier; absent = today's brief
    historyCfg: deps.cfg.history, // W7: run commits and trailers settings for dispatched work; absent = the defaults
    // ADR-0061: the company's `project_message` — the operator's own delivery path, with these deps.
    projectMessage: (a) => sendProjectMessage(pipeline, a),
    workRoot: deps.cfg.workRoot,
    projects: deps.cfg.projects,
    github: deps.cfg.github,
    dispatchProgressMs: deps.cfg.dispatchProgressMs,
    dispatchStallMs: deps.cfg.dispatchStallMs,
    drainWindowMs: deps.cfg.drainWindowMs,
    dispatchGraceMs: deps.cfg.dispatchGraceMs,
    dispatchSpinDigests: deps.cfg.dispatchSpinDigests,
    dispatchSpinPolicy: deps.cfg.dispatchSpinPolicy,
    toolLoopLimit: deps.cfg.toolLoopLimit,
    toolLoopExempt: deps.cfg.toolLoopExempt,
    apiRetryLadderMs: deps.cfg.apiRetryLadderMs,
    apiRetryJitterFrac: deps.cfg.apiRetryJitterFrac,
    apiLimitWakeEarly: deps.cfg.apiLimitWakeEarly,
    apiLimitWakeJitterMs: deps.cfg.apiLimitWakeJitterMs,
    contextPolicy: deps.cfg.contextPolicy,
    workers: deps.cfg.workers,
    models: deps.cfg.models,
    providers: deps.cfg.providers,
    codebaseMemoryBin: deps.cfg.codebaseMemoryBin,
    governor: deps.cfg.governor,
    workerContext: deps.cfg.workerContext,
    workerToolOutput: deps.cfg.workerToolOutput,
    workerEnv: deps.cfg.workerEnv,
    workerShell: deps.cfg.workerShell,
    companyFolder: deps.cfg.companyFolder,
    plans: deps.cfg.plans,
    commitFinish: deps.cfg.commitFinish,
    lanes: deps.cfg.lanes,
    customerSessions: deps.cfg.customerSessions,
    sandbox: deps.cfg.sandbox,
    sizes: deps.cfg.sizes,
    kinds: deps.cfg.kinds,
    toolControl: deps.cfg.toolControl,
    verbatimOrder: deps.cfg.verbatimOrder, // W1 (ADR-0085): the operator's words after the brief; absent/off = today
    ...(deps.cfg.resultEvidence ? { resultEvidence: () => deps.cfg.resultEvidence! } : {}), // plan v2 Q.1: off by default
    ...(chatId !== undefined ? { dispatcher: companyLink(deps, chatId) } : {}),
  };
}

/** The cause a session's tool LINE is filed under (ADR-0015): its current turn's, read at call time,
 *  else the last ended turn's. New work uses `registry.causeOf` alone (`workCause`, ADR-0053): an
 *  ended turn is not the thread of work started after it. */
function turnCause(registry: Registry, id: string): () => Cause | undefined {
  return () => registry.causeOf(id) ?? registry.lastCauseOf(id);
}

/** The dispatcher link the company's own `dispatch` tool reports through (see dispatch-report.ts). */
function companyLink(deps: PipelineDeps, chatId: number): DispatcherLink {
  return { deliver: (text, opts) => deliverToCompany(text, chatId, deps, opts) };
}

/** Plan P2 2.11: the company session gets Neo's own tools always loaded when `workers.company.alwaysLoadNeoTools`
 *  is exactly true. Project sessions never do. */
export function neoToolsAlwaysLoad(workers: Partial<Record<WorkerPathName, WorkerProfile>> | undefined, isCompany: boolean): boolean {
  return isCompany && workers?.company?.alwaysLoadNeoTools === true;
}

/**
 * Build the SDK run-config for a session. Every project gets `send_file`. The default project
 * ("the company") also gets the `dispatch` tool and runs at "low" effort (fast routing/deciding).
 */
function runConfigFor(
  id: string,
  registry: Registry,
  deps: PipelineDeps,
  chatId: number,
  sdkSessionId: string,
  /** The order this run serves (a resume mints a new one); default the session's first order. */
  orderId?: string,
  orderSize?: RunDeps["orderSize"],
  workClass: WorkClass = "interactive",
): RunDeps {
  const info = registry.get(id);
  const folder = info?.order.folder ?? "/nonexistent-neo-session";
  const isCompany = registry.getDefault()?.id === id;
  const base: RunDeps = {
    ...(orderSize ? { orderSize } : {}),
    resume: sdkSessionId || undefined,
    restrictedWorkerNetwork: info?.customerDriven === true || info?.lane?.customer === true || info?.order.source === "customer",
    codexDockerSocket: deps.cfg.projects?.[isCompany ? basename(deps.cfg.companyFolder) : info?.name ?? ""]?.codexDockerSocket,
    codexNetworkDomains: isCompany || info?.customerDriven || info?.order.source === "customer" ? undefined : deps.cfg.projects?.[info?.name ?? ""]?.codexNetworkDomains,
    ...(workClass === "background" ? { spend: { labels: { source: "company" as const, workClass, folder, project: info?.name, orderId } } } : {}),
    mcpServers: neoMcpServers(dispatchDepsFrom(deps, chatId), chatId, { dispatch: isCompany, workClass, folder, projectName: info?.name, sessionId: id, orderId: orderId ?? info?.order.id, cause: turnCause(registry, id), workCause: () => registry.causeOf(id), stitch: true, stitchKey: deps.cfg.stitchApiKey, codebaseMemoryBin: deps.cfg.codebaseMemoryBin, playwright: true, answer: true, ...(neoToolsAlwaysLoad(deps.cfg.workers, isCompany) ? { alwaysLoad: true } : {}) }),
  };
  return profileDeps(deps.cfg, isCompany ? "company" : "project", base);
}

/**
 * Start a worker run, attach its control handle to the registry entry, and supervise it.
 * On completion the project is kept as IDLE (resumable/selectable) — only the live control
 * handle is dropped; the idle watchdog or /kill removes the entry later. This is what lets
 * opened projects stay visible in /list and the web dashboard after a task finishes.
 */
function startSession(
  initialOrder: Order,
  registryId: string,
  chatId: number,
  deps: PipelineDeps,
  now: () => number,
  start: StartFn,
  runDeps: RunDeps = {},
  /** The idle gap measured at the context-policy gate, BEFORE this resume (0 for a fresh start).
   *  Threaded through so the run.done handler below can record a LEARNED-cache-TTL observation
   *  against a real gapMs once the resumed turn actually completes. */
  resumeIdleMs = 0,
  /** Read only records appended to this same transcript since the resume gate. */
  cacheProbe?: ResumeCacheProbe,
  /** The operator message the run's first input carries (ADR-0015); none for engine input. */
  initialCause?: Cause,
  admitted?:CanonicalOpenClaim,
  initialUndelivered?: () => void,
): SessionRun {
  // Every line this run sends belongs to this session: its cause files it (spec §4.2).
  const reply = deps.reply;
  deps = { ...deps, reply: (c, t, p, pr, meta) => reply(c, t, p, pr, { session: registryId, ...meta }) };
  const { registry, ledger } = deps;
  const captured = registry.get(registryId);
  const releaseAdmission = (): void => {
    if (!admitted) return;
    const claim = admitted;
    admitted = undefined;
    deps.admission!.releaseCanonical(claim);
  };
  const project = registry.get(registryId)?.name; // tag worker output with the project name
  let runRef: SessionRun | undefined; // set below — the retry pushes the brief back into this run
  // A runner can signal a turn synchronously, before it returns its control.
  // Once attached, even a late final callback must still own that exact handle.
  const replaced = () => {
    const current = registry.get(registryId);
    return !!current && (current !== captured || (!!runRef && registry.getControl(registryId) !== control));
  };
  let apiRetries = 0;
  let order = initialOrder;
  registry.noteRun(registryId, { orderId: initialOrder.id });
  // A project's first sight: trusted by default when `trustNewProjects` is on (never re-trusts a
  // folder the operator turned off). Before the worker starts, so its first escalation sees it.
  noteProjectStart(deps, order);
  const folder = order.folder;
  const policy = deps.cfg.contextPolicy;
  const ctx = { project, orderId: order.id, folder };
  // A fresh start after a context handoff begins FROM the note, inline (ADR-0021); the probe then
  // measures how quickly the new session got going. A HANDOFF.md with no pending handoff (an
  // idle-close note, the operator's own) keeps the pointer line.
  let probe: ResumeProbe | undefined;
  let resumedEventId: number | undefined;
  if (!runDeps.resume) {
    const pre = handoffPreamble(folder, ledger, policy, now());
    if (pre) {
      resumedEventId = pre.eventId;
      order = { ...order, task: `${pre.text}\n\n${order.task}` };
      probe = createResumeProbe((r) =>
        faults.contain("pipeline.resumeProbe", () => ledger.updateContextEventDetail(pre.eventId, { ...r, success: r.steps <= policy.handoffOrientationMaxSteps }), ctx),
      );
    } else if (noteStamp(folder) !== undefined) {
      // Neo's note (ADR-0029) — outside the repo; the project's own HANDOFF.md stays the project's.
      order = { ...order, task: `Read ${neoNotePath(folder)} first — it is Neo's state-of-work note from the previous session.\n\n${order.task}` };
    } else if (existsSync(join(folder, "HANDOFF.md"))) {
      order = { ...order, task: `Read HANDOFF.md first — it is the previous session's state-of-work note.\n\n${order.task}` };
    }
  }
  // Safe checkpoints (ADR-0021): Claude only — Codex has no PreToolUse hook to steer through.
  let noteAtArm: string | undefined;
  const watch: CheckpointWatch | undefined =
    runDeps.provider === "codex"
      ? undefined
      : createCheckpointWatch({
          folder,
          cfg: policy,
          windows: () => contextWindows(ledger, policy.windowTokensByModel, lastSessionId),
          pendingWork: () => (runRef?.tools?.running().some((call) => call.tool === "Agent" || call.tool === "Task") ?? false) || (runRef?.tools?.liveBackground?.().length ?? 0) > 0,
          launchWindowTokens: runDeps.orderSize === "big" && runDeps.contextTokens === 1000000 ? 1000000 : 200000,
          now,
          onArm: (a) => {
            noteAtArm = noteStamp(folder);
            ledger.recordEvent("context_checkpoint_armed", { orderId: order.id, folder, data: { project, occupancy: a.occupancy, reason: a.decision.reason } });
          },
        });
  let lastSessionId = runDeps.resume ?? "";
  // An API retry is waiting to push the brief back in: the session must not be closed under it.
  let retryPending = false;
  /** The newest prose line this run showed the operator: the run end must not post it again as a "result". */
  let lastShownText: string | undefined;
  let sdkSwitchRequested = false;
  // Set when the settle check closes the run for a handoff; consumed by the run.done handler.
  let pendingClose: PendingClose | undefined;
  // Every input this run is given goes through here, in order, so the registry's turn accounting
  // lines up with the runner's turns (spec §4.2). The run remembers its causes itself: /kill and the
  // idle sweep remove the registry entry before the run ends, and its end must still answer them.
  let runLast: Cause | undefined;
  const runThreads = new Set<number>();
  const deliverInput = (cause?: Cause): (() => void) => {
    const withdraw = registry.deliver(registryId, cause);
    if (!cause) return withdraw;
    runLast = cause;
    runThreads.add(cause.threadId);
    refreshThread(deps, cause.threadId);
    return withdraw;
  };
  /** The cause this run's work is filed under now: the current turn's, else the last answered one. */
  const runCause = (): Cause | undefined => registry.causeOf(registryId) ?? registry.lastCauseOf(registryId) ?? runLast;
  // Plans (ADR-0019): the HEAD this run started from. Each turn's end (and the run's) sends the plan
  // files changed since; a version already sent is never sent again, so the repeats cost one git read.
  const planStart = deps.postPlan ? headSha(folder) : undefined;
  // Run commits (W7 spec §8.1): each turn's end records the commits since the last mark under that turn's cause.
  // An operator session was never asked to add the trailers (only dispatched work gets that ask), so its commits are
  // not checked: mode `off` keeps trailers_ok unset and out of the coverage that gates the switch to `require`.
  const runCommits = faults.guard("pipeline.runCommits", () => createRunCommitsRecorder(ledger, { ...runCommitsEnv(deps.cfg.history, project ?? basename(folder)), trailerMode: "off" }, { orderId: order.id, folder: order.folder }), ctx);
  const sendPlans = (cause: Cause | undefined): void => {
    runCommits?.mark(cause);
    if (!deps.postPlan) return;
    const run = { project: project ?? basename(folder), folder, startSha: planStart, cause, orderId: order.id, chatId };
    // After the cards this run already started posting (ADR-0036), so a turn end never races them.
    faults.contain("pipeline.plans", async () => {
      await planWatch?.settled();
      await onRunEndPlans(planDepsFrom(deps, deps.cfg.plans), run, { paths: planWatch?.paths() ?? [] });
    }, ctx);
  };
  // The plan gate (ADR-0036): a big plan this worker writes holds it until Approve & build. Claude
  // only — Codex has no PreToolUse hook to steer through.
  const planBlock = planApprovalBlock(registry, registryId, now);
  const planWatch =
    deps.postPlan && runDeps.provider !== "codex"
      ? createPlanWatch(planDepsFrom(deps, deps.cfg.plans), () => ({ project: project ?? basename(folder), folder, startSha: planStart, cause: runCause(), orderId: order.id, chatId }), {
          onHold: (p) => planBlock.hold(p),
          onRelease: () => planBlock.release(),
          mayHold: () => (deps.cfg.plans ?? DEFAULT_PLANS_CFG).send,
        })
      : undefined;
  // The notes block (ADR-0043): fresh start only (`!runDeps.resume`, an actual fresh SDK start, never a queued follow-up into a live worker); only where the operator surface
  // wired deps.notes. The company folder reads as `main` there (block maps it by folder).
  if (!runDeps.resume && deps.notes) {
    const notesName = project ?? basename(order.folder);
    const block = faults.guard("pipeline.notesBlock", () => deps.notes!.block(notesName, now(), order.folder), { project: notesName });
    if (block) order = { ...order, task: block + order.task };
  }
  // The operator model (plan v2 L.4): the company session on a fresh start; never a customer chat. Off = no block.
  if (registry.getDefault()?.id === registryId) {
    const profile = profileFor({ customer: chatId === CUSTOMER_CHAT, replay: false, resumed: !!runDeps.resume });
    if (profile) order = { ...order, task: `${profile}\n\n${order.task}` };
  }
  // A resume is a delivery point too (ADR-0050 §4): notes from main and answers held while the session
  // sat idle go in front of the resumed task.
  if (runDeps.resume) order = { ...order, task: withLiveNotes(deps, registryId, order.folder, order.task, now()) };
  // The tools hint (ADR-0044): fresh start only, and only where `hintPaths` lists this operator path. It
  // matches the operator's raw order text and goes in front of the notes block, like the dispatch path.
  const hintPath = registry.getDefault()?.id === registryId ? "company" : "project";
  if (!runDeps.resume && deps.tools && deps.tools.cfg.hintPaths.includes(hintPath)) {
    const hintName = project ?? basename(order.folder);
    const hint = faults.guard("pipeline.toolsHint", () => deps.tools!.hint(order.task, { project: hintName, folder: order.folder }), { project: hintName });
    if (hint) order = { ...order, task: hint + order.task };
  }
  // What this run is for, and where its spend is booked (spec §4.5): the company is the chief of staff, any other
  // session a project. The operator's own sessions are interactive.
  const sessionSource = registry.getDefault()?.id === registryId ? "company" : "project";
  const spendLabels = { source: sessionSource, workClass: "interactive" as WorkClass, folder, ...(project ? { project } : {}), orderId: order.id } as const;
  // The transcript archive (spec §6.4) is for project sessions on Claude: dispatch and loop runs have their own paths.
  const archiveCfg = deps.archive && sessionSource === "project" && runDeps.provider !== "codex" ? deps.archive.cfg() : undefined;
  const archiveOn = archiveCfg?.archive.enabled === true;
  const archiveCtx = (sessionId: string): ArchiveCtx => ({ sessionId, folder, project: project ?? basename(folder), orderId: order.id, source: "project" });
  const runWith: RunDeps = {
    ...runDeps,
    ...(runDeps.spend ? {} : { spend: { labels: spendLabels } }),
    ...(archiveOn && gcAllowed(archiveCfg!, "project") ? { transcriptGc: true } : {}),
  };
  // A runner can report its first turn synchronously. Publish the input just
  // before invoking it, and withdraw that exact input if no run was created.
  const launch: StartFn = (...args) => {
    const withdraw = deliverInput(initialCause);
    try { return start(...args); }
    catch (error) {
      withdraw();
      faults.guard("pipeline.startFailure", () => ledger.recordOutcome(order.id, "error", "Worker startup failed."), ctx);
      if (initialCause) refreshThread(deps, initialCause.threadId);
      throw error;
    }
  };
  const holdApproval = trackApprovals(registry, registryId);
  const run = launch(
    order,
    {
      // Every compact boundary is recorded (spec C.6), archive on or off; only the PreCompact copy needs the archive.
      onCompacted: (m: { sessionId: string; trigger: string; preTokens: number; postTokens?: number; durationMs?: number }) => compacted(deps.archive ?? { ledger: deps.ledger }, archiveCtx(m.sessionId), m),
      ...(archiveOn
        ? { onPreCompact: (i: { sessionId: string; transcriptPath: string; trigger: "auto" | "manual" }) => preCompact(deps.archive!, archiveCtx(i.sessionId))(i) }
        : {}),
      // The compact-facts line (C.11) is its own switch (`context.compactFacts`): it needs the archive's facts reader, not the archive.
      ...(archiveCfg && deps.cfg.context?.compactFacts
        ? { onSessionStartCompact: (sessionId: string) => faults.guard("pipeline.compactFacts", () => compactFacts(deps.archive!.facts(archiveCtx(sessionId)), archiveCfg.factsMaxChars), ctx) }
        : {}),
      onMessage: (t, kind) => {
        registry.noteOutput(registryId, now());
        if (kind !== "tool") lastShownText = t.trim();
        void deps.reply(chatId, t, project, undefined, { kind: kind === "tool" ? "progress" : "text" });
      },
      // The Claude input stream can fail before the SDK has pulled the first message.
      onFirstInput: () => { initialUndelivered = undefined; },
      onTurnActive: () => {
        if (!replaced()) faults.guard("pipeline.turnActive", () => registry.noteTurnActive(registryId, now()), ctx);
      },
      // A turn took its inputs (Codex: one each); attribution follows what it consumed.
      onTurnStart: (n) => {
        if (n > 0) initialUndelivered = undefined;
        if (!replaced()) faults.guard("pipeline.turnStart", () => registry.startTurn(registryId, n), ctx);
      },
      // The turn is over: every cause it consumed is answered (spec §4.2).
      onTurnEnd: () => {
        if (replaced()) return;
        const turnCause = runCause(); // read before answerTurn clears the turn
        faults.guard("pipeline.turnEnd", () => answerTurn(deps, registryId), ctx);
        sendPlans(turnCause);
      },
      // Liveness pulse on ANY streamed SDK event — the authoritative clock the watchdog, the idle
      // sweep and every status line read. Without it a worker mid-generation (a long turn writing
      // one huge file) reads as silent and is alerted on / swept as idle (docs/adr/0003-…).
      onHeartbeat: (progress) => {
        try {
          registry.noteHeartbeat(registryId, now());
          if (progress) registry.noteProgress(registryId, now());
        } catch {
          // observer only — never break the worker path
        }
      },
      // An escalation suspends the worker mid-tool with no SDK events: mark it so it reads as
      // awaiting-operator rather than silent, and clear it the moment the operator answers.
      onEscalation: async (reason, signal, call) => {
        const release = holdApproval(reason, now());
        try {
          return await patientApproval((signal) => deps.askApproval(chatId, reason, signal, undefined, { project, folder: order.folder, sessionId: registryId }), reason, {
            patience: deps.cfg.governor ?? DEFAULT_GOVERNOR_CFG,
            say: (text, priority) => void deps.reply(chatId, text, project, priority),
            record: (kind, data) => ledger.recordEvent(kind, { orderId: order.id, folder: order.folder, data: { project, ...data } }),
            signal,
            // The operator's own Deny is a correction (W7 T30); never for customer-driven work.
            onOperatorDeny: call
              ? () =>
                  faults.guard("pipeline.correction", () => {
                    const c = runCause();
                    return noteDenyCorrection(
                      { ledger, cfg: deps.cfg.corrections, now },
                      {
                        tool: call.tool, input: call.input, project: project ?? basename(order.folder), folder: order.folder, orderId: order.id,
                        ...(ledger.todoByOrder(order.id) ? { todoId: ledger.todoByOrder(order.id)!.id } : {}),
                        ...(c ? { threadId: c.threadId, msgId: c.msgId } : {}),
                        customer: order.source === "customer" || chatId === CUSTOMER_CHAT || registry.get(registryId)?.customerDriven === true,
                      },
                    );
                  }, ctx)
              : undefined,
          });
        } finally {
          release(now());
          const c = registry.causeOf(registryId);
          if (c) refreshThread(deps, c.threadId); // no longer waiting on the operator
        }
      },
      // ask_operator is attached exactly when postDecision is wired; the native ask is redirected to it (ADR-0049).
      askOperator: !!deps.postDecision,
      onRateLimit: (info) => deps.usage?.noteRateLimit(info),
      onEvent: (kind, data) => {
        if (kind === "worker_context_launch" && data) return recordWorkerLaunch(ledger, data, { orderId: order.id, folder: order.folder });
        ledger.recordEvent(kind, { orderId: order.id, folder: order.folder, data });
      },
      withWindowBatch: record => ledger.transaction(record),
      onContextWindow: (model, tokens, sid) => { if (sid) recordSessionWindow(ledger, sid, model, tokens); },
      autoApprove: () => deps.trust.isTrusted(order.folder),
      onAutoApprove: (reason) => {
        ledger.recordAutoApproval(order.id, reason);
        void deps.reply(chatId, `🔓 auto-approved: ${reason}`, project);
      },
      // One row per governed tool call, under the order and the turn's cause (spec §3.4). Trace only.
      onToolVerdict: deps.trace
        ? (tool, label, verdict) =>
            void faults.guard("pipeline.toolAction", () => ledger.recordToolAction({ orderId: order.id, folder: order.folder, tool, label, verdict, cause: runCause(), at: now() }), ctx)
        : undefined,
      onActivity: (label) => {
        try {
          registry.noteActivity(registryId, label, now()); // advances the activity clock too
        } catch {
          // observer only — never break the worker path
        }
      },
      // A turn the API refused is NOT a completed turn: the brief never ran. Wait out the throttle
      // and push the same brief back into the (still live) session instead of dropping the work.
      onUsage: (model, usage, mainThread) => {
        if (mainThread === false) return;
        watch?.onUsage(model, usage, mainThread);
        probe?.onUsage();
      },
      onToolUse: (id, name, input, shellFolder, mainThread) => {
        watch?.onToolUse(id, name, input, mainThread);
        planWatch?.onToolUse(id, name, input, shellFolder);
        if (mainThread !== false) probe?.onToolUse(id, name, input);
      },
      onTask: (message) => watch?.onTask(message),
      onToolResult: (id, isError, text, mainThread) => {
        watch?.onToolResult(id, isError, mainThread, text);
        planWatch?.onToolResult(id, isError);
      },
      // A held plan speaks first (ADR-0036), then an armed context checkpoint (ADR-0021).
      contextSteer: watch || planWatch ? (tool, input, call) => planWatch?.steer(tool, input, call) ?? watch?.steer(tool, input, call) : undefined,
      // A task just finished and the session is at rest, its cache warm: the `settled` boundary.
      onSettled: () => faults.contain("pipeline.contextSettle", async () => {
        await settleLive();
        if (deps.todo?.recheckProject && !replaced() && !pendingClose && !retryPending && !sdkSwitchRequested &&
            !watch?.pending() && !run.closed?.() && run.active?.() === false && !run.queued?.()) {
          deps.todo.recheckProject(folder);
        }
      }, ctx),
      onTurnComplete: (result) => {
        if (result.sessionId) lastSessionId = result.sessionId;
        const kind = result.apiError;
        if (!kind) return;
        deps.cooldown?.note(kind, now()); // hold sibling background work while the storm lasts
        const ladder = deps.cfg.apiRetryLadderMs;
        const maxRetries = ladder.length;
        const attempt = apiRetries + 1;
        // No `throttled` here: this is the operator's own turn being retried, and the background
        // reserve must not cut it short (ADR 0001). Only drain/interrupt/attempt-cap stop it.
        if (!shouldRetryApi({ kind, attempt, maxRetries, draining: deps.lifecycle?.draining() })) {
          ledger.recordEvent("api_giveup", { orderId: order.id, folder: order.folder, data: { scope: "interactive", project, kind, attempts: apiRetries } });
          void deps.reply(chatId, apiFailureNotice(project, kind, apiRetries), project, "alert");
          return;
        }
        apiRetries = attempt;
        retryPending = true;
        const { delayMs, resetsAt, source } = resolveApiRetryDelayMs({
          attempt,
          rateLimits: deps.usage?.rateLimits(),
          now: now(),
          rand: deps.rand,
          ladder,
          jitterFrac: deps.cfg.apiRetryJitterFrac,
        });
        ledger.recordEvent("api_retry", { orderId: order.id, folder: order.folder, data: { scope: "interactive", project, kind, attempt, max: maxRetries, delayMs, source, resetsAt } });
        void deps.reply(chatId, apiRetryNotice(project, attempt, delayMs, resetsAt, maxRetries), project);
        faults.contain(
          "pipeline.apiRetry",
          (deps.sleep ?? realSleep)(delayMs).then(() => {
            retryPending = false;
            registry.touch(registryId, now());
            try {
              runRef?.followUp(apiRetryFollowUp(order.task), "after-turn");
              deliverInput(registry.lastCauseOf(registryId)); // the retried brief answers the failed turn's cause
            } catch (error) {
              if (!(error instanceof SoloHold)) throw error;
              runRef?.close();
              void deps.reply(chatId, error.message, project, "alert");
            }
          }),
          { project, orderId: order.id, folder: order.folder },
        );
      },
    },
    runWith,
  );
  runRef = run;
  // The operator's own message always wins over an armed checkpoint: it disarms the steer, and the
  // next settle decides afresh (with a full handoff turn if still needed).
  // Kept here too, so the end rule holds for a run that reports no `stopped` of its own (ADR-0167).
  let keptStop: RunStop | undefined;
  const control: SessionRun = {
    ...run,
    interrupt: async (stop) => {
      keptStop = strongerStop(keptStop, stop);
      await run.interrupt(keptStop);
    },
    followUp: (text: string, timing: FollowUpTiming, cause?: Cause) => {
      run.followUp(text, timing);
      watch?.disarm();
      deliverInput(cause);
    },
    held: () => planWatch?.held(),
    closed: () => sdkSwitchRequested || run.closed(),
    switchProvider: () => {
      sdkSwitchRequested = true;
      if (!retryPending && !run.active() && run.queued() === 0) run.close();
    },
  };
  registry.attachControl(registryId, control);

  /** The settled boundary (ADR-0021): hand off now, while the cache is warm, if the session is above
   *  the sweet spot — or complete an armed checkpoint. Closes the run; run.done does the rest. */
  const settleCheck = (reading?: MeasuredContext): void => {
    if (sdkSwitchRequested) {
      if (!retryPending && (run.queued?.() ?? 0) === 0) run.close();
      return;
    }
    if (pendingClose || retryPending || watch?.pending() || run.closed?.() === true || (run.queued?.() ?? 0) > 0) return;
    const armed = watch?.armed();
    let next: Omit<PendingClose, "release">;
    if (armed) {
      if (handoffDeferred(folder, armed.decision, { ledger, boundary: "checkpoint", occupancy: armed.occupancy, sessionId: lastSessionId })) {
        // Work appeared after the checkpoint: no longer a safe point. The worker was told to stop,
        // so say so — the operator decides how it goes on (the next settle decides afresh).
        watch?.disarm();
        void deps.reply(chatId, `⏸ context checkpoint at ${Math.round(armed.occupancy * 100)}% could not complete — uncommitted changes appeared after it; the session stays open (tell it to continue)`, project, "alert");
        return;
      }
      next = { kind: "checkpoint", decision: armed.decision, occupancy: armed.occupancy };
    } else {
      if (!lastSessionId) return;
      const sig = reading ?? measureSession(deps, folder, lastSessionId, now);
      const ttlMs = effectiveCacheTtlMs(ledger.listCacheObservations(policy.cacheObsWindow ?? CACHE_OBS_WINDOW), policy);
      const decision = decideContext(sig, policy, ttlMs, { boundary: "settled" });
      if (decision.verdict === "keep") return;
      if (handoffDeferred(folder, decision, { ledger, boundary: "settled", occupancy: sig.occupancy, sessionId: lastSessionId })) return;
      next = { kind: "handoff", decision };
    }
    // Hold the folder as "handing off" from NOW, so a message arriving before run.done waits for the
    // handoff instead of racing it. Bounded: a run that never ends cannot wedge the folder.
    let release!: () => void;
    trackHandoff(folder, new Promise<void>((r) => (release = r)), handoffHoldMs(policy));
    pendingClose = { ...next, release };
    run.close?.();
  };

  /** The settle with `context.live` (spec §6.2): the live reading first, bounded; a timeout, an error or no answer falls back
   *  to the journal or the transcript. One `context_usage` event records a live reading. Off, it is `settleCheck()` itself. */
  const settleLive = (): void | Promise<void> => {
    if (!deps.cfg.context?.live || !run.contextUsage || !lastSessionId || sdkSwitchRequested || pendingClose || retryPending || run.closed?.() === true || (run.queued?.() ?? 0) > 0 || watch?.armed()) return settleCheck();
    const sessionId = lastSessionId;
    let raw: Awaited<ReturnType<NonNullable<SessionRun["contextUsage"]>>>;
    return measureLive(
      async () => (raw = await run.contextUsage!()),
      () => measureSession(deps, folder, sessionId, now),
      engineTimeouts().contextUsageMs,
      (reason) => ledger.recordEvent("context_usage_unavailable", { orderId: order.id, folder, data: { project, sessionId, reason } }),
    ).then((m) => {
      if (m.source === "live" && raw) {
        ledger.recordEvent("context_usage", { orderId: order.id, folder, data: { project, sessionId, totalTokens: raw.totalTokens, maxTokens: raw.maxTokens, model: raw.model, categories: raw.categories } });
      }
      settleCheck(m);
    });
  };

  // The run's completion bookkeeping is part of the run's unit of work (ADR-0010): a throw here (a
  // locked ledger) is reported with the project + order, never an unhandled rejection.
  // The hold a settle close put on the folder (if any). Taken FIRST, so a throw anywhere in the
  // completion below still releases it (see `ended` rejection) — never only via the hold's bound.
  let closing: PendingClose | undefined;
  let receivedResult = false;
  let detached = false;
  let handoffOwnsClaim = false;
  // Only after the old stream has drained and released admission. A checkpoint
  // continuation and an operator reopening the session both take precedence.
  const wakeIdleQueue = () => faults.guard("pipeline.wakeQueue", () => {
    if (detached && captured?.status === "idle" && registry.get(registryId) === captured &&
        !registry.getControl(registryId) && !resuming.has(registryId)) deps.todo?.recheckProject?.(folder);
  }, ctx);
  const detachFinished = () => {
    registry.setStatus(registryId, "idle");
    registry.touch(registryId, now());
    registry.noteBlocked(registryId, undefined);
    registry.detachControl(registryId);
    detached = true;
  };
  const finishInputs = () => {
    refShown.delete(registryId);
    registry.endTurn(registryId, { all: true });
    for (const threadId of runThreads) refreshThread(deps, threadId);
  };
  const ended = run.done.then((result) => {
    receivedResult = true;
    if (!result.ok && initialUndelivered) initialUndelivered();
    initialUndelivered = undefined;
    // The final line answers the latest cause — read before anything below, and from the run itself
    // when the registry entry is already gone (/kill, idle sweep).
    const finalCause = registry.causeOf(registryId) ?? registry.lastCauseOf(registryId) ?? runLast;
    const pc = pendingClose;
    pendingClose = undefined;
    closing = pc;
    // A REMOVED entry (/kill, idle sweep) still owes its causes an answer and its final line; only a run whose
    // entry or control now belongs to a replacement must not touch it.
    if (replaced()) {
      pc?.release();
      releaseAdmission();
      return;
    }
    if (result.sessionId) {
      // Tag the id with the SDK that minted it — a later resume under a different worker SDK must
      // start fresh instead of feeding it an id it has never heard of.
      registry.setSdkSessionId(registryId, result.sessionId, result.provider ?? runDeps.provider);
    }
    // The operator's own stop is its own outcome, never a failure (ADR-0167). A finished turn stays done.
    const requested = strongerStop(keptStop, result.stopped);
    const operatorStop = !result.ok && requested?.by.kind === "operator" ? requested : undefined;
    const stoppedLine = operatorStop ? stopLine(operatorStop, now()) : undefined;
    recordFinishedOrder(ledger, order, {
      status: operatorStop ? "stopped" : result.ok ? "done" : "error", summary: stoppedLine ?? result.summary,
      sessionId: result.sessionId, provider: result.provider ?? runDeps.provider,
    });
    if (operatorStop && plainRunError(result.summary) !== result.summary) {
      faults.guard("pipeline.runStopped", () => ledger.recordEvent("run_stopped", { orderId: order.id, folder: order.folder, data: { error: result.summary } }), ctx);
    }
    // Keep the project listed as idle; drop the dead handle so the next follow-up resumes.
    detachFinished();
    // LEARNED cache-TTL observation: this was a resume (runDeps.resume set) — was the prompt
    // cache still warm on the FIRST post-resume turn (not just some later turn in this run, which
    // would already hit the cache that first turn rewarmed)? If the SDK forked a new transcript
    // file for the resume (result.sessionId !== runDeps.resume — resume normally KEEPS the id,
    // per docs/sdk-notes.md), that new transcript's first turn is cold BY CONSTRUCTION (a fresh
    // file, not a real idle-gap miss) — recording it (even as a "skip if unreadable" best effort)
    // would poison the learner with data that doesn't reflect the idle gap being measured. Same
    // "skip, don't guess" rule as everywhere else here: a fork records NOTHING. Only the
    // non-forked path scans the lines appended after the pre-resume boundary captured at gate
    // time — undefined (unmeasured) also means skip. Best-effort: a broken/unreadable transcript
    // must never misrecord a false miss, so it's skipped rather than recorded as 0.
    if (runDeps.resume && result.sessionId && result.sessionId === runDeps.resume && result.firstCall) {
      // The stream's first main-thread call is the resume's first turn (spec §6.3): no transcript lines to count.
      faults.guard("pipeline.cacheObservation", () => ledger.recordCacheObservation(resumeIdleMs, result.firstCall!.cacheRead > 0), ctx);
    } else if (runDeps.resume && result.sessionId && result.sessionId === runDeps.resume && cacheProbe) {
      try {
        const cacheRead = cacheProbe();
        if (cacheRead !== undefined) ledger.recordCacheObservation(resumeIdleMs, cacheRead > 0);
      } catch {
        // best-effort — never affects the resume itself
      }
    }
    if (result.sessionId) lastSessionId = result.sessionId;
    // The session ended before any edit or commit: record how far it got (success unknown).
    if (probe && resumedEventId !== undefined && !probe.report().productive) ledger.updateContextEventDetail(resumedEventId, probe.report());
    const notify = (t: string, pr?: "alert") => void deps.reply(chatId, t, project, pr);
    const info = registry.get(registryId);
    let handoffWork: Promise<unknown> = Promise.resolve();
    try {
      const handoff = deps.handoff ?? runHandoff;
      const handoffDeps = {
        registry,
        ledger,
        runDeps: profileDeps(deps.cfg, "handoff", { instructionFiles: null, restrictedWorkerNetwork: info?.customerDriven === true || info?.lane?.customer === true || info?.order.source === "customer" }),
        workClass: "interactive" as WorkClass,
        notify,
      };
      if (operatorStop) {
        // The operator ended the run: no further turn starts on its behalf.
      } else if (watch?.pending()) {
        // An SDK end while owned helpers still run cannot authorize a context reset.
      } else if (info && pc?.kind === "checkpoint") {
        // The worker wrote its note in its own context at the checkpoint — no extra handoff turn,
        // unless it did not (then the handoff turn writes it).
        const target = { ...info, sdkSessionId: lastSessionId || info.sdkSessionId };
        const fresh = noteStamp(folder) !== noteAtArm;
        const continuity = pc.decision.reason === "absolute-checkpoint" ? { requireContinuity: true } : {};
        handoffWork = fresh
          ? Promise.resolve(completeHandoff(target, policy, { ...handoffDeps, ...continuity, decision: pc.decision, boundary: "checkpoint" }, { before: noteAtArm, occupancy: pc.occupancy ?? 0 }))
          : handoff(target, policy, { ...handoffDeps, ...continuity, decision: pc.decision, boundary: "checkpoint" });
      } else if (info && result.sessionId) {
        // Any other end of the run (the settle close above, an idle-close, a kill) is a task boundary.
        let decision = pc?.decision;
        if (!decision) {
          const sig = measureSession(deps, folder, result.sessionId, now);
          const ttlMs = effectiveCacheTtlMs(ledger.listCacheObservations(policy.cacheObsWindow ?? CACHE_OBS_WINDOW), policy);
          const d = decideContext(sig, policy, ttlMs, { boundary: "settled" });
          if (d.verdict !== "keep" && !handoffDeferred(folder, d, { ledger, boundary: "settled", occupancy: sig.occupancy, sessionId: result.sessionId })) decision = d;
        }
        if (decision) handoffWork = handoff(info, policy, { ...handoffDeps, ...(decision.reason === "absolute-checkpoint" ? { requireContinuity: true } : {}), decision, boundary: "settled" });
      }
    } catch {
      // policy is an observer — never break the completion path
    }
    // The handoff is its own detached unit (ADR-0010): a rejection is reported, never thrown. A
    // checkpoint's task is not done: once the handoff is complete, a continuation picks it up fresh.
    handoffOwnsClaim = true;
    faults.contain(
      "pipeline.handoff",
      () =>
        handoffWork
          .finally(() => pc?.release())
          .finally(() => {releaseAdmission();}) // also after a rejected handoff, so a failed handoff never leaves the folder's claim behind (#1427)
          .then(async () => {
            const entry = registry.get(registryId);
            if (operatorStop || pc?.kind !== "checkpoint" || !entry || entry!==captured || deps.lifecycle?.draining()) return;
            if (pc.decision.reason === "absolute-checkpoint" && entry.sdkSessionId) return; // the durable note failed; retain ownership for a later resume
            if (registry.getControl(registryId) || resuming.has(registryId)) return; // the operator already reopened it
            await resumeSession(entry, continuationBrief(), chatId, deps, now, start);
          }).finally(wakeIdleQueue),
      ctx,
    );
    // A completed interactive turn is DONE — it stays in the muted DM firehose (the operator is
    // already in this conversation; it is not a walked-away job, so it is NOT a `result` and must not
    // spam the group). A failed one is an ALERT the operator must see (Decisions). The frontend
    // prepends the single priority accent (🟢/🔴) — no per-call-site glyph here (Feature 2).
    // The summary is the last turn's text, which the stream already showed. Posted again at a late close (an idle
    // sweep, a reload) it reads as a new message, e.g. a plan prompt long after its card was answered.
    const alreadyShown = result.ok && result.summary.trim() !== "" && result.summary.trim() === lastShownText;
    const finalText = stoppedLine ?? (result.ok ? result.summary || "done" : plainRunError(result.summary) || "failed");
    if (!alreadyShown) faults.contain("pipeline.result", () => deps.reply(chatId, finalText, project, result.ok || operatorStop ? "done" : "alert", { cause: finalCause }), ctx);
    sendPlans(finalCause);
    // The run is over: whatever it was given and never answered is answered now (spec §5).
    finishInputs();
  });
  faults.contain("pipeline.runDone", ended, ctx);
  // SDK startup can reject after returning a handle. A failed completion write
  // is equally terminal for that handle. Neither may leave a dead input queue
  // attached, or release a claim while a successful handoff still owns it.
  const endedQuietly = ended.catch(() => {
    if (!handoffOwnsClaim) {
      (closing ?? pendingClose)?.release();
      faults.guard("pipeline.releaseAdmission", releaseAdmission, ctx);
    }
    const operatorStop = !receivedResult && keptStop?.by.kind === "operator" ? keptStop : undefined;
    if (!receivedResult) {
      initialUndelivered?.();
      initialUndelivered = undefined;
      faults.guard("pipeline.rejectedRun", () => ledger.recordOutcome(order.id, operatorStop ? "stopped" : "error", operatorStop ? stopLine(operatorStop, now()) : "Worker ended unexpectedly."), ctx);
    }
    const current = registry.get(registryId);
    if (current && (current !== captured || registry.getControl(registryId) !== (detached ? undefined : control))) return;
    const cause = runCause();
    if (current && !detached) detachFinished();
    finishInputs();
    const text = operatorStop
      ? stopLine(operatorStop, now())
      : receivedResult
      ? "The worker finished, but Neo could not save its result. Check the project before retrying."
      : "The worker ended unexpectedly. Some messages may not have run. Check the project before resending.";
    faults.contain("pipeline.failureNotice", () => deps.reply(chatId, text, project, operatorStop ? "done" : "alert", { cause }), ctx);
  });
  runEnded.set(registryId, endedQuietly);
  void endedQuietly.then(() => {
    if (runEnded.get(registryId) === endedQuietly) runEnded.delete(registryId);
    if (!handoffOwnsClaim) wakeIdleQueue();
  });

  return run;
}
