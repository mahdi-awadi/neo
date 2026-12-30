// Stuck-watchdog: alert once per command observation or fault reminder window. Process checks and time are
// injectable (the daemon drives it on the 60s tick). Observer only: it never interrupts a
// worker. A verified input wait points to the individual command.
//
// Check SDK activity and command evidence (ADR 0143). Never judge on
// "nothing the operator can read". A worker mid-generation writing one huge file is working; a
// session sitting between turns is healthy at any age; a session waiting on the operator is waiting
// on the OPERATOR. Each finding states its evidence first:
//   • command  — a confirmed input wait, a file check, a quiet process or an unverified shell
//   • wedged   — a turn is in flight and nothing has been seen for stuckAfterMs
//   • starting — registered but its worker never attached (a dead prepare step)
//   • lost idle — in turn on the turn-end label ("waiting") past stuckAfterMs: the result came, no idle did
//   • long turn — an FYI: still alive, but on the same label past longTurnAlertMs
// See docs/adr/0003-one-activity-clock-one-derived-session-state.md.
import type { SessionInfo } from "../types";
import type { ProcFs } from "./proc-tree";
import type { Registry } from "./registry";
import { humanAge } from "./liveness";

/** The activity label a turn's `result` sets (session-runner: the worker waits for its next input). */
const TURN_END_LABEL = "waiting";
import { sessionEvidence } from "./session-status";

export interface WatchdogOpts {
  procFs?: ProcFs;
  now: number;
  /** No activity for this long, with a turn in flight → wedged. */
  stuckAfterMs: number;
  /** Same activity label for this long (while still alive) → a long-turn FYI. */
  longTurnAlertMs: number;
  alertRepeatMs: number;
  alert: (s: SessionInfo, reason: string) => void;
  /** Record the evidence behind an alert (the daemon wires ledger.recordEvent). Fired BEFORE the
   *  alert, so a wrong alert is diagnosable from the log alone. */
  record?: (kind: string, data: Record<string, unknown>) => void;
}

// An intermittent process read can switch between evidence and no evidence.
// Remember each finding until fresh SDK activity, without retaining any command text.
type Finding = "stdin" | "silent" | "unverified" | "background" | "long";
const lastNotice = new WeakMap<SessionInfo, { at: number; activityAt: number; kind: Finding; seen: Set<Finding> }>();
const reportedFileWait = new WeakMap<SessionInfo, number>();

function alreadyReported(s: SessionInfo, kind: Finding, now: number, repeatMs: number): boolean {
  const last = lastNotice.get(s);
  const sameTurn = last && last.at >= (s.turnStartedAt ?? s.startedAt);
  if (sameTurn && last.kind === kind && now - last.at < repeatMs) return true;
  const seen = sameTurn && last.activityAt === s.lastActivityAt ? last.seen : new Set<Finding>();
  if (kind !== "long" && seen.has(kind)) return true;
  seen.add(kind);
  if (kind === "stdin") seen.add("silent"); // Input evidence already establishes command presence.
  lastNotice.set(s, { at: now, activityAt: s.lastActivityAt, kind, seen });
  return false;
}

/** Record a finding before sending it. Returns the sessions that produced an alert. */
export function sweepStuck(registry: Registry, opts: WatchdogOpts): SessionInfo[] {
  const { now, stuckAfterMs, longTurnAlertMs, alertRepeatMs } = opts;
  const alerted: SessionInfo[] = [];
  for (const s of registry.list()) {
    if (s.status !== "running") continue;
    if (s.alertedAt !== undefined && now - s.alertedAt < alertRepeatMs) continue; // dedup window
    // The sweep's own window IS stuckAfterMs, so the state it reads is the state it is deciding on.
    const ev = sessionEvidence(registry, s, now, { wedgedAfterMs: stuckAfterMs, quietAfterMs: Number.MAX_SAFE_INTEGER }, opts.procFs);
    const stdin = ev.stdinWait ? ` — that command looks like it is waiting on stdin (interactive prompt)` : "";

    let reason: string | undefined;
    let finding: Finding | "file" | "fault" = "fault";
    const fileWait = !ev.stdinBlocked && ev.fileWaitSince !== undefined;
    if (ev.stdinBlocked) {
      finding = "stdin";
      reason = `${s.name} has a command waiting for input on the worker's stdin. Check the current call in /list. /stop ${s.name} stops just that command.`;
    } else if (fileWait) {
      const since = ev.fileWaitSince!;
      if (now - since < stuckAfterMs || reportedFileWait.get(s) === since) continue;
      reportedFileWait.set(s, since);
      finding = "file";
      reason = `${s.name} has a command with a file check running for ${humanAge(now - since)}. Check whether the original job is still running and whether the expected files match its output.`;
    } else if (ev.state === "idle" && ev.backgroundTasks && ev.lastActivityMs >= longTurnAlertMs) {
      finding = "background";
      reason = `${s.name} is between turns. The SDK still tracks ${ev.backgroundTasks} background task${ev.backgroundTasks === 1 ? "" : "s"} ` +
        `with no new activity for ${humanAge(ev.lastActivityMs)}. Progress is unknown. Check /list.`;
    } else if (ev.liveCommand && ev.lastActivityMs >= stuckAfterMs) {
      finding = "silent";
      reason = `${s.name} has a live command and no SDK activity for ${humanAge(ev.lastActivityMs)}. Progress is unknown${stdin}.`;
    } else if (ev.state === "wedged" && (ev.pendingBash || /^Bash(?:$|:)/.test(ev.activity ?? ""))) {
      // Both SDKs use a Bash label. A stale tool or label can explain the last
      // activity, but cannot prove a process is alive or identify one to stop.
      finding = "unverified";
      reason = `${s.name} may be wedged. No SDK activity for ${humanAge(ev.lastActivityMs)} after a shell command${stdin}. ` +
        "Neo could not confirm a live process. Check /list before intervening.";
    } else if (ev.state === "wedged") {
      reason =
        `${s.name} is wedged: a turn is in flight and there has been no activity for ` +
        `${humanAge(ev.lastActivityMs)}${ev.activity ? ` (last: ${ev.activity})` : ""}${stdin}`;
    } else if (!ev.liveCommand && ev.inTurn && ev.state !== "awaiting-operator" && ev.activity === TURN_END_LABEL && (ev.activityForMs ?? 0) >= stuckAfterMs) {
      // The turn's `result` came (it sets this label) yet the session never went idle: stream pulses keep
      // it looking alive, but no turn is running (eticket-v3 #1850 held 16 h, 3 Dec 2026). A fault, not an FYI.
      reason =
        `${s.name} finished its turn ${humanAge(ev.activityForMs ?? 0)} ago but never went idle, so its task ` +
        `still shows as running and its queue is held — the engine ends such a turn by itself after ` +
        `workerShell.turnIdleGraceMs; if this repeats, that did not happen`;
    } else if (ev.state === "starting" && ev.lastActivityMs >= stuckAfterMs) {
      reason =
        `${s.name} has had no worker attached for ${humanAge(ev.lastActivityMs)} — ` +
        `its start-up (indexing / context gate) never finished`;
    } else if (ev.state !== "idle" && ev.state !== "awaiting-operator" && ev.activityForMs !== undefined && ev.activityForMs >= longTurnAlertMs) {
      finding = "long";
      // Not a fault claim: it is alive and pulsing, just long. Say so, or the reader "helpfully"
      // restarts a working project.
      reason =
        `${s.name} has been on "${ev.activity}" for ${humanAge(ev.activityForMs)} — ` +
        `still producing activity (last ${humanAge(ev.lastActivityMs)} ago), so this is an FYI, not a stuck session`;
    }
    if (!reason) continue;

    if (finding === "fault") registry.noteAlert(s.id, now);
    else if (finding !== "file" && alreadyReported(s, finding, now, alertRepeatMs)) continue;
    const info = finding === "silent" || finding === "long" || finding === "file" || finding === "background";
    const event = finding === "stdin" ? "session_stdin_wait" : finding === "file" ? "session_file_wait" : info ? "session_long_turn" : "session_stuck";
    try {
      opts.record?.(event, {
        liveCommand: ev.liveCommand === true,
        ...(finding === "unverified" && { shellProcessUnconfirmed: true }),
        ...(finding === "background" && { backgroundTasks: ev.backgroundTasks }),
        project: s.name,
        folder: s.order.folder,
        state: ev.state,
        inTurn: ev.inTurn,
        queued: ev.queued,
        lastActivityMs: ev.lastActivityMs,
        lastOutputMs: ev.lastOutputMs,
        activity: fileWait || finding === "background" ? null : ev.activity ?? null,
        ...(fileWait && { fileCheckMs: now - ev.fileWaitSince! }),
        activityForMs: ev.activityForMs ?? null,
        stdinWait: ev.stdinWait,
      });
    } catch {
      // observer only — a recording failure must never break the sweep
    }
    try {
      const action = finding === "fault" ? ` — reply /kill ${s.name} to abort.` : "";
      opts.alert(s, `${info ? "ℹ️" : "⚠️"} ${reason}${action}`);
    } catch {
      // observer only — an alert-channel failure must never break the sweep
    }
    alerted.push(s);
  }
  return alerted;
}
