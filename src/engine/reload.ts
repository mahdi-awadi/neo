// Graceful daemon reload — deploy engine code without losing open project sessions.
// Shutdown: flip the lifecycle gate (pipeline + dispatch refuse new work), push a wrap-up
// follow-up into busy sessions, quietly close parked inputs, wait a bounded drain window
// for turns to finish, hard-interrupt stragglers,
// then persist every open session's folder + SDK resume id in the ledger. Boot: restore that
// snapshot as idle+resumable registry entries so a follow-up or dispatch resumes them. The snapshot
// carries each session's last cause, so its first output after the restore keeps its thread.
// Deterministic and clock/sleep-injected (no AI, no real timers in tests).
import type { SessionControl, SessionInfo } from "../types";
import { faults } from "./fault";
import type { Ledger, OpenSessionRow } from "./ledger";
import { engineTimeouts, MAX_TIMER_MS, startLimitTimer } from "./limits";
import type { Registry } from "./registry";
import { FACTS_LINE, WIP_NOTE_LINE } from "./context-policy";
import { requestStop } from "./run-stop";

/** Gate shared by the pipeline and dispatch: once draining, no new orders/sub-runs start. */
export interface Lifecycle {
  draining(): boolean;
  beginDrain(): void;
  /** A reload is waiting for running work to finish: the todo queue starts nothing new, nothing is cut. */
  reloadPending?(): boolean;
  /** When the waiting reload was asked for (ms), or undefined when none waits. */
  reloadPendingSince?(): number | undefined;
  setReloadPending?(at: number): void;
}

export function createLifecycle(): Required<Lifecycle> {
  let draining = false;
  let pendingSince: number | undefined;
  return {
    draining: () => draining,
    beginDrain: () => void (draining = true),
    reloadPending: () => pendingSince !== undefined,
    reloadPendingSince: () => pendingSince,
    setReloadPending: (at) => void (pendingSince ??= at),
  };
}

/** Default bound on how long a waiting /reload waits for running work before it drains anyway (30 min). */
export const RELOAD_WAIT_MAX_MS_DEFAULT = 30 * 60_000;

/** A registry session remains running between turns. During launch or a failed observation,
 * do not assume the session is parked. The existing reload deadline still bounds the wait. */
export function hasReloadWork(control: SessionControl | undefined): boolean {
  try {
    return control?.active?.() !== false || (control.queued?.() ?? 0) > 0 ||
      (control.tools?.running().length ?? 0) > 0 ||
      (control.tools?.liveBackground?.().length ?? 0) > 0 ||
      (control.tools?.liveTasks?.() ?? 0) > 0;
  } catch {
    return true;
  }
}

/** A waiting reload goes now when no work runs, or once it has waited `maxWaitMs` (3 Dec 2026: ~15 reloads
 *  in a day each cut 2–4 running tasks). `busy` = running todos plus sessions in a turn. */
export function reloadDue(p: { since: number | undefined; busy: number; now: number; maxWaitMs: number }): boolean {
  if (p.since === undefined) return false;
  return p.busy === 0 || p.now - p.since >= p.maxWaitMs;
}

/** Default bounded drain window before running turns are hard-interrupted. */
export const DRAIN_WINDOW_MS_DEFAULT = 90_000;

/** The wrap-up follow-up pushed into every running worker (mirrors dispatch's grace message). It carries the facts
 *  line (ADR-0100): durable facts go to the project's auto-memory before the WIP note. */
export function wrapUpFollowUp(drainMs: number): string {
  return (
    FACTS_LINE + "\n\n" +
    `♻️ Neo is restarting for an engine reload — stop working now. ` +
    WIP_NOTE_LINE + " " +
    `You have ~${Math.round(drainMs / 1000)}s before this session is closed; it will be resumed after the restart.`
  );
}

const OPEN = (s: SessionInfo): boolean => s.status === "running" || s.status === "idle";

export interface DrainResult {
  /** Sessions that were running and finished their turn inside the drain window. */
  drained: string[];
  /** Sessions still running at the deadline — hard-interrupted. */
  interrupted: string[];
  /** Open sessions persisted for boot-time restore. */
  persisted: number;
}

/**
 * The SIGTERM//reload path: gate new work, ask running workers to wrap up, wait `drainMs`,
 * interrupt what's left, and snapshot every open session (with its resume id) into the ledger.
 * The caller exits 0 afterwards; the supervisor restarts the daemon, which calls restoreSessions.
 */
export async function drainAndPersist(opts: {
  registry: Registry;
  ledger: Ledger;
  lifecycle?: Lifecycle;
  drainMs: number;
  /** Poll interval while waiting for turns to finish. Default 1s. */
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DrainResult> {
  const { registry, ledger } = opts;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 1_000;
  opts.lifecycle?.beginDrain();

  // close() ends input, while the run's completion handler still has to save its last
  // turn and change registry status. A parked stream must not get an extra model turn.
  const closing = new Set<SessionControl>();
  const drainInput = (s: SessionInfo, first: boolean) => {
    const control = registry.getControl(s.id);
    if (!control || closing.has(control)) return;
    try {
      if (control.closed?.()) {
        closing.add(control);
      } else if (control.close && !hasReloadWork(control)) {
        closing.add(control);
        control.close();
      } else if (first) {
        control.followUp(wrapUpFollowUp(opts.drainMs), "after-turn");
      }
    } catch {
      faults.report("reload.input", new Error("Could not drain a session input"));
    }
  };
  const running = registry.list().filter((s) => s.status === "running");
  for (const s of running) drainInput(s, true);

  // Bounded drain: wait for turns to finish (their done-handlers mark the sessions idle).
  const deadline = now() + opts.drainMs;
  while (registry.list().some((s) => s.status === "running") && now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
    for (const s of registry.list()) if (s.status === "running") drainInput(s, false);
  }

  // Hard-interrupt stragglers; their runs settle and the resume id was persisted on each turn.
  const stuck = registry.list().filter((s) => s.status === "running");
  for (const s of stuck) {
    try { await requestStop({ ledger, registry, now }, s.id, { by: { kind: "engine", reason: "engine reload" }, code: "engine_reload" }); }
    catch { faults.report("reload.interrupt", new Error("Could not interrupt a session at the drain deadline")); }
  }

  // Snapshot every open session — folder + resume id — so boot can re-register them.
  // A side lane (ADR-0057) is never restored: it is single-brief, and its todo re-runs from the queue.
  const rows: OpenSessionRow[] = registry
    .list()
    .filter((s) => OPEN(s) && !s.lane)
    .map((s) => ({
      id: s.id,
      name: s.name,
      folder: s.order.folder,
      chatId: s.order.chatId,
      sdkSessionId: s.sdkSessionId || ledger.lastSessionFor(s.order.folder, s.order.chatId, s.sdkProvider) || "",
      sdkProvider: s.sdkProvider, // the id is only resumable under the SDK that minted it
      task: s.order.task,
      source: s.order.source,
      createdAt: s.order.createdAt,
      // The turn the wrap-up ended has answered its causes; the last one still names the thread
      // the session's next output belongs to (spec §11.3).
      cause: registry.causeOf(s.id) ?? registry.lastCauseOf(s.id),
    }));
  ledger.saveOpenSessions(rows);

  const stuckIds = new Set(stuck.map((s) => s.id));
  return {
    drained: running.filter((s) => !stuckIds.has(s.id)).map((s) => s.id),
    interrupted: stuck.map((s) => s.id),
    persisted: rows.length,
  };
}

/** Default bound on a frontend's stop hook (config `engineTimeouts.stopFrontendsMs`) — a hung Bot API call must never block the exit. */
export const STOP_FRONTENDS_TIMEOUT_MS = 5_000;

/**
 * Hard failsafe deadline for the WHOLE graceful shutdown, derived from the drain window so it never
 * needs a hand-picked timeout (and can't drift from `drainWindowMs`). The sequence is already
 * self-bounded: `stopFrontends` (≤ its own timeout) runs, THEN `drainAndPersist` (≤ `drainMs`), with
 * a bounded interrupt+persist tail. Sum of those bounds = `drainMs + 2 × stopFrontends budget` (one
 * for the frontend stop, one covering the tail). The daemon arms a timer for this and force-exits if
 * any phase somehow overruns — so the supervisor can defer to the engine (`TimeoutStopSec=infinity`)
 * instead of imposing a shorter, drift-prone stop timeout that SIGKILLs mid-drain.
 */
export function shutdownFailsafeMs(drainMs: number, stopFrontendsMs: number = STOP_FRONTENDS_TIMEOUT_MS): number {
  // 0 = the frontend stop has no bound of its own; the failsafe still counts the default for it.
  return Math.min(drainMs + (stopFrontendsMs > 0 ? stopFrontendsMs : STOP_FRONTENDS_TIMEOUT_MS) * 2, MAX_TIMER_MS);
}

/**
 * Stop the operator frontends before the process exits — the step that keeps a reload from
 * repeating forever. Telegram long polling only *confirms* an update by sending the next
 * getUpdates with `offset = update_id + 1`; grammy does that inside `bot.stop()`. Exiting straight
 * after the `/reload` handler left that update unconfirmed, so Telegram redelivered it to the
 * fresh process, which reloaded again — a restart loop that spammed the operator (fixed here).
 * Best-effort and bounded: hooks run in order, a throwing hook is swallowed, and a hook that never
 * settles is abandoned after `timeoutMs` so shutdown always proceeds.
 */
export async function stopFrontends(
  hooks: Array<() => Promise<unknown>>,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? engineTimeouts().stopFrontendsMs;
  for (const hook of hooks) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        hook(),
        new Promise<void>((resolve) => {
          timer = startLimitTimer(timeoutMs, resolve); // 0 = no bound
        }),
      ]);
    } catch {
      // best-effort: a frontend that fails to stop must not keep the daemon alive
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/**
 * Boot-time re-registration: consume the shutdown snapshot and register each session as an
 * idle, resumable registry entry. A folder already registered (the always-on company) keeps
 * its entry and just gains the persisted resume id. Returns the newly registered sessions.
 */
export function restoreSessions(registry: Registry, ledger: Ledger, now: () => number = Date.now): SessionInfo[] {
  const restored: SessionInfo[] = [];
  // Older builds saved idle predecessors alongside a fresh task. Restore the newest
  // row as a unit so its SDK, order and message attribution stay together.
  const latest = new Map<string, OpenSessionRow>();
  for (const row of ledger.takeOpenSessions()) {
    const previous = latest.get(row.folder);
    if (!previous || row.createdAt >= previous.createdAt) latest.set(row.folder, row);
  }
  for (const row of latest.values()) {
    const sdkSessionId = row.sdkSessionId || ledger.lastSessionFor(row.folder, row.chatId, row.sdkProvider) || "";
    const existing = registry.findByFolder(row.folder);
    if (existing) {
      if (sdkSessionId && !existing.sdkSessionId) registry.setSdkSessionId(existing.id, sdkSessionId, row.sdkProvider);
      if (row.cause && !registry.lastCauseOf(existing.id)) registry.restoreCause(existing.id, row.cause);
      continue;
    }
    const session = registry.add(
      { id: row.id, source: row.source, folder: row.folder, task: row.task, chatId: row.chatId, createdAt: row.createdAt },
      now(),
    );
    registry.setStatus(session.id, "idle"); // idle = resumable; the next follow-up/dispatch resumes it
    if (sdkSessionId) registry.setSdkSessionId(session.id, sdkSessionId, row.sdkProvider);
    // Restored with no live cause (an idle session is not active work); its first output after the
    // restore is filed under the session's last cause (spec §11.3).
    if (row.cause) registry.restoreCause(session.id, row.cause);
    restored.push(session);
  }
  return restored;
}
