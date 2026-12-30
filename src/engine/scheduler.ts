// The loop scheduler: a deterministic, AI-free tick. Each fire, it starts every loop whose trigger
// is due AND is enabled AND whose folder isn't already busy AND isn't throttled by the budget meter.
// lastRun is written BEFORE starting so a long loop spanning ticks never double-fires. The daemon
// runs tickScheduler on a 60s interval beside the idle watchdog (see daemon.ts).
import { isDue, type Trigger } from "./trigger";

export interface SchedulableLoop {
  name: string;
  folder: string;
  trigger: Trigger;
  enabledByDefault?: boolean;
}

export interface LoopStateStore {
  getLastRun(name: string): number | undefined;
  setLastRun(name: string, at: number): void;
  /** Explicit on/off override; undefined ⇒ use the loop's enabledByDefault. */
  isEnabled(name: string): boolean | undefined;
  setEnabled(name: string, on: boolean): void;
}

export interface TickDeps<T extends SchedulableLoop> {
  loops: T[];
  store: LoopStateStore;
  isFolderBusy: (folder: string) => boolean;
  throttled: () => boolean;
  now: number;
  start: (def: T) => unknown;
  /** A loop-specific admission decision. Undefined keeps the standard trigger result. */
  dueOverride?: (def: T, state: { enabled: boolean; due: boolean; now: number }) => boolean | undefined;
  /** Failure sink: called when a loop's `start` throws synchronously OR returns a rejecting promise.
   *  Without this, a single loop crashing (e.g. its folder was deleted → Bun.spawn ENOENT) would
   *  propagate an uncaught rejection and take down the whole daemon (2026-07-24). One loop failing
   *  must never crash the engine or abort the rest of the tick. */
  onError?: (def: T, err: unknown) => void;
  /** Does this loop open its folder (a worker session)? A script-only loop does not, so the busy-folder
   *  and throttle checks are skipped for it. Absent ⇒ true (today's behaviour). */
  opensFolder?: (def: T) => boolean;
  /** Can this loop's fire conflict with a live session in its folder? A read-only fire (observe mode)
   *  cannot, so it never waits for a busy folder. Absent ⇒ true. The throttle still applies. */
  conflictsWithSession?: (def: T) => boolean;
  /** Since when each loop has been skipped busy (name → first skip). Owned by the caller so it
   *  survives between ticks; with `onStarved` it makes starvation visible. */
  busySince?: Map<string, number>;
  /** Called ONCE per busy streak when a loop has been skipped busy for longer than its period. */
  onStarved?: (def: T, busyForMs: number) => void;
}

/** Minimal shape `folderBusy` needs from the registry — decoupled from the concrete Registry type
 *  so this file (and its tests) never have to import registry.ts. */
export interface FolderLookup {
  findByFolder(folder: string): { id: string; status: string } | undefined;
  getControl(id: string): { active?: () => boolean } | undefined;
}

/** Folder-busy predicate for `TickDeps.isFolderBusy`. A folder is busy only while a session in it is
 *  MID-TURN (working). A live session's registry status stays "running" for its whole life, between
 *  turns too (types.ts), so status alone cannot tell working from idle; the control handle's
 *  `active()` is the one signal for that (the same one liveness.ts reads). Counting an open idle
 *  session as busy starved every loop on /home/neo: on 6 Nov 2026 the security, docs and error
 *  sweeps never ran. A session with no worker attached yet ("starting": indexing, context gate) is
 *  busy — the engine is still preparing it. A session that is not "running" is never busy. This also
 *  covers the always-registered idle company default project, with no special case.
 *  Callers must resolve a loop's folder (loops.ts resolveLoopCfg) BEFORE calling this. */
export function folderBusy(registry: FolderLookup, folder: string): boolean {
  const session = registry.findByFolder(folder);
  if (!session || session.status !== "running") return false;
  const control = registry.getControl(session.id);
  return !control || control.active?.() === true;
}

/** How long a loop may be skipped busy before that is starvation: its own interval, else a day (cron). */
function starveAfterMs(t: Trigger): number {
  return t.kind === "interval" ? t.everyMs : 24 * 60 * 60 * 1000;
}

export function tickScheduler<T extends SchedulableLoop>(deps: TickDeps<T>): void {
  for (const def of deps.loops) {
    const enabled = deps.store.isEnabled(def.name) ?? def.enabledByDefault ?? false;
    const due = enabled && isDue(def.trigger, deps.store.getLastRun(def.name), deps.now);
    const ready = deps.dueOverride?.(def, { enabled, due, now: deps.now }) ?? due;
    if (!enabled || !ready) continue;
    if (deps.opensFolder?.(def) ?? true) {
      // A busy skip is NOT a run (lastRun stays), so the loop is retried at the next tick.
      if ((deps.conflictsWithSession?.(def) ?? true) && deps.isFolderBusy(def.folder)) {
        noteBusySkip(deps, def);
        continue;
      }
      if (deps.throttled()) continue;
    }
    deps.busySince?.delete(def.name);
    deps.store.setLastRun(def.name, deps.now); // record before starting → no double-fire
    if (def.trigger.kind === "at") deps.store.setEnabled(def.name, false); // one-shot: never again
    // Isolate each loop: a synchronous throw OR a rejecting promise from start() must be caught and
    // reported, never propagate — one bad loop cannot crash the daemon or abort the rest of the tick.
    try {
      const started = deps.start(def);
      if (started && typeof (started as PromiseLike<unknown>).then === "function") {
        void (started as Promise<unknown>).catch((err) => deps.onError?.(def, err));
      }
    } catch (err) {
      deps.onError?.(def, err);
    }
  }
}

function noteBusySkip<T extends SchedulableLoop>(deps: TickDeps<T>, def: T): void {
  const since = deps.busySince;
  if (!since) return;
  const first = since.get(def.name);
  if (first === undefined) return void since.set(def.name, deps.now);
  const busyFor = deps.now - first;
  // Negative marks a streak already reported, so it is reported once.
  if (first >= 0 && busyFor > starveAfterMs(def.trigger)) {
    since.set(def.name, -1);
    deps.onStarved?.(def, busyFor);
  }
}
