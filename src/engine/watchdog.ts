// Stuck-watchdog: alert the operator once per repeat window. Process checks and time are
// injectable (the daemon drives it on the 60s tick). Observer only: it never interrupts a
// worker. A verified input wait points to the individual command.
//
// Check SDK activity and command evidence (ADR 0143). Never judge on
// "nothing the operator can read". A worker mid-generation writing one huge file is working; a
// session sitting between turns is healthy at any age; a session waiting on the operator is waiting
// on the OPERATOR. Only three things earn an alert, and each states its evidence first:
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

// A long-turn notice must not suppress a fault that follows before the next reminder.
const lastNotice = new WeakMap<SessionInfo, { at: number; activityAt: number; kind: "stdin" | "silent" | "long" }>();
const reportedFileWait = new WeakMap<SessionInfo, number>();

/** Alert on sessions that look genuinely wrong (deduped via alertedAt). Returns those alerted. */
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
    let notice = false;
    const fileWait = !ev.stdinBlocked && ev.fileWaitSince !== undefined;
    if (ev.stdinBlocked) {
      notice = true;
      reason = `${s.name} has a command waiting for input on the worker's stdin. Check the current call in /list. /stop ${s.name} stops just that command.`;
    } else if (fileWait) {
      const since = ev.fileWaitSince!;
      if (now - since < stuckAfterMs || reportedFileWait.get(s) === since) continue;
      reportedFileWait.set(s, since);
      notice = true;
      reason = `${s.name} has a command with a file check running for ${humanAge(now - since)}. Check whether the original job is still running and whether the expected files match its output.`;
    } else if (ev.liveCommand && ev.lastActivityMs >= stuckAfterMs) {
      notice = true;
      reason = `${s.name} has a live command and no SDK activity for ${humanAge(ev.lastActivityMs)}. Progress is unknown${stdin}.`;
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
      notice = true;
      // Not a fault claim: it is alive and pulsing, just long. Say so, or the reader "helpfully"
      // restarts a working project.
      reason =
        `${s.name} has been on "${ev.activity}" for ${humanAge(ev.activityForMs)} — ` +
        `still producing activity (last ${humanAge(ev.lastActivityMs)} ago), so this is an FYI, not a stuck session`;
    }
    if (!reason) continue;

    if (notice && !fileWait) {
      const last = lastNotice.get(s);
      const kind = ev.stdinBlocked ? "stdin" : ev.liveCommand && ev.lastActivityMs >= stuckAfterMs ? "silent" : "long";
      // Silence alone is no new evidence. Report a newly observed input wait
      // promptly, and leave the fault cooldown independent of every notice.
      if (last?.kind === kind && last.at >= (s.turnStartedAt ?? s.startedAt) &&
          (now - last.at < alertRepeatMs || (kind !== "long" && last.activityAt === s.lastActivityAt))) continue;
      lastNotice.set(s, { at: now, activityAt: s.lastActivityAt, kind });
    } else if (!notice) registry.noteAlert(s.id, now);
    try {
      opts.record?.(ev.stdinBlocked ? "session_stdin_wait" : fileWait ? "session_file_wait" : notice ? "session_long_turn" : "session_stuck", {
        liveCommand: ev.liveCommand === true,
        project: s.name,
        folder: s.order.folder,
        state: ev.state,
        inTurn: ev.inTurn,
        queued: ev.queued,
        lastActivityMs: ev.lastActivityMs,
        lastOutputMs: ev.lastOutputMs,
        activity: fileWait ? null : ev.activity ?? null,
        ...(fileWait && { fileCheckMs: now - ev.fileWaitSince! }),
        activityForMs: ev.activityForMs ?? null,
        stdinWait: ev.stdinWait,
      });
    } catch {
      // observer only — a recording failure must never break the sweep
    }
    try {
      opts.alert(s, ev.stdinBlocked ? `⚠️ ${reason}` : notice ? `ℹ️ ${reason}` : `⚠️ ${reason} — reply /kill ${s.name} to abort.`);
    } catch {
      // observer only — an alert-channel failure must never break the sweep
    }
    alerted.push(s);
  }
  return alerted;
}
