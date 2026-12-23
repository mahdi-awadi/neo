// Deterministic, human-readable status for a live worker session — the single source of truth for
// "what is this project doing right now" text. Used wherever a blocked message/dispatch must report
// the ACTUAL state instead of an opaque "busy": the operator's queued-follow-up reply, the company's
// `dispatch` busy return, `/list`, and the company-only `sessions` tool (session awareness).
//
// The judgement itself lives in liveness.ts (pure). This module's only job is to gather the LIVE
// signals a decision needs — is a turn in flight, how deep is the queue — from the control handle,
// so no call site can forget them and describe a session from half the facts. That omission is
// exactly what produced "adminli · running · waiting for 10h" for a healthy project.
import { realProcFs, runningCallEvidence, type ProcFs } from "./proc-tree";
import type { Registry } from "./registry";
import type { BlockedOn, SessionInfo } from "../types";
import {
  DEFAULT_LIVENESS_THRESHOLDS,
  describeLiveness,
  humanAge,
  livenessEvidence,
  sessionState,
  type LivenessEvidence,
  type LivenessSignals,
  type LivenessThresholds,
  type SessionState,
} from "./liveness";

export { humanAge };

/** Extra live signals a caller can fold in (the registry doesn't hold these on SessionInfo). */
export interface StatusExtras {
  /** Context-window occupancy 0..1 (from the context policy), rendered as a percentage when given. */
  ctxPct?: number;
}

/** Read the live signals for a session off its control handle. A session with no live control has
 *  nothing in flight by definition — never "busy", which is the safe reading and the true one. */
export function liveSignals(registry: Registry, s: SessionInfo): LivenessSignals {
  const control = registry.getControl(s.id);
  return {
    inTurn: control?.active?.() === true,
    queued: control?.queued?.() ?? 0,
    hasWorker: !!control,
    blockedOn: s.blockedOn,
  };
}

/** Safe on both operator and agent channels. Never echo the tool's arguments in a delivery receipt. */
export const APPROVAL_WAIT = "A tool is waiting for approval. The operator can choose Allow or Deny on the original request.";

/**
 * A brief/answer has been delivered into this session — clear a raised DECISION block, because the
 * message either answers it or supersedes it. Deliberately leaves an `approval` block alone: that
 * one is suspending the worker mid-tool and clears itself when the operator answers, so dropping it
 * here would hand the stall monitor a worker that is still legitimately waiting. A worker held at a big
 * plan keeps its block too: only the operator's tap on the plan card lifts that hold (ADR-0052).
 */
export function clearDecisionBlock(registry: Registry, id: string): void {
  try {
    if (registry.getControl(id)?.held?.() !== undefined) return;
    if (registry.get(id)?.blockedOn?.kind === "decision") registry.noteBlocked(id, undefined);
  } catch {
    // observer only — never break the delivery path
  }
}

/**
 * The registry block of a worker held at a big plan (ADR-0036/0052): `hold` sets it, `release` lifts it. Release
 * clears ONLY the block this helper set: a decision, approval or agent block raised since is never touched.
 * Observer only: a missing session never throws.
 */
export function planApprovalBlock(registry: Registry, id: string, now: () => number): { hold(plan: { title: string }): void; release(): void } {
  let mine: BlockedOn | undefined;
  return {
    hold(plan) {
      try {
        mine = { kind: "decision", label: `plan approval: ${plan.title}`, since: now() };
        registry.noteBlocked(id, mine);
      } catch {
        // observer only
      }
    },
    release() {
      const block = mine;
      mine = undefined;
      if (!block) return;
      try {
        const cur = registry.get(id)?.blockedOn;
        if (cur && cur.kind === block.kind && cur.label === block.label && cur.since === block.since) registry.noteBlocked(id, undefined);
      } catch {
        // observer only
      }
    },
  };
}

/** Only a silent, in-flight turn can need a process check. Fresh activity, ordinary idle
 *  sessions and operator holds never read the process table. */
function observedSignals(registry: Registry, s: SessionInfo, now: number, th: LivenessThresholds, fs: ProcFs = realProcFs): LivenessSignals {
  const signals = liveSignals(registry, s);
  const state = sessionState(s, signals, th, now);
  if (s.status !== "running" || state === "starting" || state === "awaiting-operator") return signals;
  const tools = registry.getControl(s.id)?.tools;
  if (tools) {
    try {
      const background = tools.liveBackground?.() ?? [];
      if (background.length) signals.backgroundTasks = background.length;
      // An SDK task can outlive its turn. Its own start time is better
      // evidence than the session clock, which other calls keep refreshing.
      for (const task of background) {
        if (task.fileWaitSince !== undefined && (signals.fileWaitSince === undefined || task.fileWaitSince < signals.fileWaitSince)) {
          signals.fileWaitSince = task.fileWaitSince;
        }
      }
      if (state === "idle" && signals.fileWaitSince === undefined) return signals;
      const calls = state === "wedged" ? tools.running() : [];
      if (calls.some(call => call.tool === "Bash")) signals.pendingBash = true;
      Object.assign(signals, runningCallEvidence(calls, fs, background));
      // The process marker must identify this particular foreground call.
      if (signals.liveCommand && !background.length && calls.length === 1) signals.fileWaitSince = calls[0]!.fileWaitSince;
    } catch { /* Missing process evidence cannot establish command liveness. */ }
  }
  return signals;
}

/** The facts behind a session's state — for logging an abort/alert before it fires. */
export function sessionEvidence(
  registry: Registry,
  s: SessionInfo,
  now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
  fs?: ProcFs,
): LivenessEvidence {
  return livenessEvidence(s, observedSignals(registry, s, now, th, fs), th, now);
}

/** The one word for what a session is doing (never its registry `status`). */
export function stateOf(
  registry: Registry,
  s: SessionInfo,
  now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
): SessionState {
  return sessionState(s, observedSignals(registry, s, now, th), th, now);
}

/**
 * One honest line describing what a session is doing right now — state first, then what it is
 * doing, then BOTH clocks, the queue depth and the session's age:
 *   working · Bash: bun test · last activity 4s ago · last output 2m ago · 1 queued · up 3h
 *   idle · nothing in flight · last activity 10h ago · last output 10h ago · up 1d
 */
export function describeSession(
  registry: Registry,
  s: SessionInfo,
  now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
  extras: StatusExtras = {},
): string {
  const line = describeLiveness(s, observedSignals(registry, s, now, th), th, now);
  if (typeof extras.ctxPct !== "number") return line;
  return `${line} · ctx ${Math.round(extras.ctxPct * 100)}%`;
}

/** A project's live status as a render-friendly row (for the company's `sessions` tool). */
export interface SessionStatusView {
  name: string;
  folder: string;
  /** What it is DOING (starting/working/quiet/idle/awaiting-operator/wedged) — not the lifecycle. */
  state: SessionState;
  line: string;
}

/** Render the state and its description from one observation, including any process check. */
export function sessionStatusView(registry: Registry, s: SessionInfo, now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS): SessionStatusView {
  const signals = observedSignals(registry, s, now, th);
  return { name: s.name, folder: s.order.folder, state: sessionState(s, signals, th, now),
    line: describeLiveness(s, signals, th, now) };
}

/**
 * Live status of every OPEN project session, **excluding the company/default project** (the company
 * knows its own state; it wants to see the OTHER projects). Backs the company-only `sessions` tool —
 * deterministic, no AI.
 */
export function sessionStatuses(
  registry: Registry,
  now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
): SessionStatusView[] {
  const defaultId = registry.getDefault()?.id;
  return registry
    .list()
    .filter((s) => s.id !== defaultId && (s.status === "running" || s.status === "idle"))
    .map(s => sessionStatusView(registry, s, now, th));
}

/** The legend the report carries. The `sessions` tool is read by the company session — an AI that
 *  will act on this text — so the vocabulary is spelled out rather than left to interpretation.
 *  Its absence is how "running · waiting for 10h" became "wedged, shall I restart it?". */
const LEGEND =
  "(idle = healthy and free, at any age · quiet = working but not talking · " +
  "starting = still being prepared · awaiting-operator = it needs YOUR answer · " +
  "wedged = genuinely stuck, worth killing)";

/** A ready-to-return text report of every live project session — the body of the company's
 *  `sessions` tool (session awareness) and any place that needs the whole-fleet status as one string. */
export function sessionsReport(
  registry: Registry,
  now: number,
  th: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
  /** The project dashboard's one-line summaries (P6, spec §9) — open or not — appended as one block;
   *  `total` counts every project, so a cut list says how many it left out. */
  projects?: { lines: string[]; total: number },
  /** ADR-0060: what a session's run is held in (an API wait), by its order id — appended to its line. */
  held?: (orderId: string) => string | undefined,
): string {
  const views = sessionStatuses(registry, now, th);
  const orderOf = new Map(registry.list().map((s) => [`${s.name}\0${s.order.folder}`, s.order.id]));
  const heldOf = (v: SessionStatusView): string => {
    const id = orderOf.get(`${v.name}\0${v.folder}`);
    const h = id && held ? held(id) : undefined;
    return h ? ` · ${h}` : "";
  };
  const sessions = views.length === 0 ? ["No projects are open right now — nothing running or idle."] : [...views.map((v) => `${v.name} · ${v.folder} — ${v.line}${heldOf(v)}`), LEGEND];
  if (!projects?.lines.length) return sessions.join("\n");
  const more = projects.total - projects.lines.length;
  return [...sessions, "", "Projects (health · session · queue · open attention):", ...projects.lines, ...(more > 0 ? [`… +${more} more`] : [])].join("\n");
}
