// The hung holder (ADR-0167): a command that gives no output AND uses no CPU, while a todo waits behind
// it, is stopped; if the run stays silent, the run is stopped. One sampler reads the CPU of the command's
// processes on every daemon tick. It acts only on the exact call or run it checked, and fails closed:
// an unknown CPU reading, a failed lookup or a holder that changed means nothing is stopped.
import { basename } from "node:path";
import type { SessionControl, SessionInfo } from "../types";
import { apiWait } from "./api-retry";
import { commitFinishInFlight } from "./commit-finish";
import { handoffInFlight } from "./context-policy";
import type { Ledger } from "./ledger";
import { DEFAULT_LIVENESS_THRESHOLDS } from "./liveness";
import { realProcFs } from "./proc-tree";
import { bashCalls, progressAt } from "./queue-holder";
import type { Registry } from "./registry";
import { requestStop, stopOrderId } from "./run-stop";
import { callPids, controlTool, type ToolControlDeps } from "./tool-control";

export interface HungFacts {
  silentMs: number;
  /** How long the command used no CPU; undefined = unknown. */
  cpuIdleMs?: number;
  toolUseId?: string;
  todoWaiting: boolean;
  /** An approval, plan, limit wait, verification, commit finish or handoff explains the silence. */
  exempt: boolean;
  commandStoppedAt?: number;
}

export type HungVerdict = "none" | "stop_command" | "stop_run";

export function judgeHungHolder(f: HungFacts, now: number, cfg: { queueHungHolderMs: number; wedgedAfterMs: number }): HungVerdict {
  const limit = cfg.queueHungHolderMs;
  if (!(limit > 0) || !f.todoWaiting || f.exempt) return "none";
  if (f.commandStoppedAt !== undefined) {
    const since = now - f.commandStoppedAt;
    // Silent for all of that time: any output after the stop keeps the run.
    return since >= cfg.wedgedAfterMs && f.silentMs >= since ? "stop_run" : "none";
  }
  if (!f.toolUseId || f.cpuIdleMs === undefined) return "none";
  return f.silentMs >= limit && f.cpuIdleMs >= limit ? "stop_command" : "none";
}

export interface HungHolderDeps extends Omit<ToolControlDeps, "ledger" | "registry"> {
  ledger: Ledger;
  registry: Registry;
  queueHungHolderMs: number;
  wedgedAfterMs?: number;
  /** A queued todo waits behind this session. */
  todoWaiting(session: SessionInfo): boolean;
  /** Silence the guard cannot see the reason for (a re-verification of the session's todo). */
  exempt?(session: SessionInfo): boolean;
  now?: () => number;
}

const MAX_ATTEMPTS = 3;

export function createHungHolderGuard(deps: HungHolderDeps) {
  const proc = deps.proc ?? realProcFs;
  const wedgedAfterMs = deps.wedgedAfterMs ?? DEFAULT_LIVENESS_THRESHOLDS.wedgedAfterMs;
  const clock = () => (deps.now ?? Date.now)();
  /** Per session: the CPU reading of its running commands and since when it has not changed. */
  const idle = new Map<string, { key: string; reading: string; since: number }>();
  /** Per session: the command stop that may be followed by a run stop. */
  const stoppedCommands = new Map<string, { order: string; at: number }>();
  const attempts = new Map<string, number>();
  let inFlight: Promise<number> | undefined;

  const keyOf = (session: SessionInfo, control: SessionControl | undefined): string | undefined => {
    const ids = bashCalls(control).map((c) => c.toolUseId);
    return ids.length ? `${stopOrderId(session)} ${ids.sort().join(" ")}` : undefined;
  };

  /** Every process of the running commands with its CPU time; undefined when any part is unknown. */
  const readCpu = async (ids: string[]): Promise<string | undefined> => {
    const parts = new Set<string>();
    for (const toolUseId of ids) {
      const found = await callPids(deps, { toolUseId });
      if (found.unknown || !found.seen.length) return undefined;
      for (const pid of [...found.seen, ...found.container]) {
        const ticks = proc.cmdline(pid) ? proc.cpuTicks?.(pid) : undefined;
        if (ticks === undefined) return undefined;
        parts.add(`${pid}:${ticks}`);
      }
    }
    return [...parts].sort().join(" ");
  };

  const sample = async (session: SessionInfo, control: SessionControl): Promise<void> => {
    const key = keyOf(session, control);
    const reading = key ? await readCpu(bashCalls(control).map((c) => c.toolUseId)).catch(() => undefined) : undefined;
    if (!key || reading === undefined || keyOf(session, control) !== key) return void idle.delete(session.id);
    const last = idle.get(session.id);
    if (!last || last.key !== key || last.reading !== reading) idle.set(session.id, { key, reading, since: clock() });
  };

  const cpuIdleSince = (sessionId: string): number | undefined => {
    const session = deps.registry.get(sessionId);
    const last = idle.get(sessionId);
    if (!session || !last) return undefined;
    return keyOf(session, deps.registry.getControl(sessionId)) === last.key ? last.since : undefined;
  };

  const exempt = (session: SessionInfo, control: SessionControl, now: number): boolean => {
    const order = stopOrderId(session);
    const folder = session.lane?.projectFolder ?? session.order.folder;
    return !!session.blockedOn
      || control.held?.() !== undefined
      || control.active?.() === false
      || control.closed?.() === true
      || deps.ledger.listEvents({ kind: "run_stop_requested", orderId: order, limit: 1 }).length > 0
      || apiWait(deps.ledger, order, now) !== undefined
      || commitFinishInFlight(folder)
      || handoffInFlight(folder)
      || deps.exempt?.(session) === true;
  };

  /** One session: sample, then judge and act with no await between the last check and the action. */
  const check = async (session: SessionInfo): Promise<number> => {
    const control = deps.registry.getControl(session.id);
    if (!control?.tools) return 0;
    const seen = () => `${stopOrderId(session)} ${progressAt(session)} ${bashCalls(control).map((c) => c.toolUseId).join(" ")}`;
    const before = seen();
    await sample(session, control);
    if (session.status !== "running" || deps.registry.getControl(session.id) !== control || seen() !== before) return 0;

    const now = clock();
    const order = stopOrderId(session);
    const progress = progressAt(session);
    let stopped = stoppedCommands.get(session.id);
    if (stopped && (stopped.order !== order || progress > stopped.at)) {
      stoppedCommands.delete(session.id);
      stopped = undefined;
    }
    const toolUseId = bashCalls(control)[0]?.toolUseId;
    const since = cpuIdleSince(session.id);
    const facts: HungFacts = {
      silentMs: now - progress,
      ...(since !== undefined ? { cpuIdleMs: now - since } : {}),
      ...(toolUseId ? { toolUseId } : {}),
      todoWaiting: deps.todoWaiting(session),
      exempt: exempt(session, control, now),
      ...(stopped ? { commandStoppedAt: stopped.at } : {}),
    };
    const verdict = judgeHungHolder(facts, now, { queueHungHolderMs: deps.queueHungHolderMs, wedgedAfterMs });
    if (verdict === "none") return 0;

    const folder = session.lane?.projectFolder ?? session.order.folder;
    const todo = session.currentRun?.todoId;
    // Ages and ids only: command text never enters this event.
    const record = (kind: string, extra: Record<string, unknown> = {}) =>
      deps.ledger.recordEvent(kind, {
        folder, sessionId: session.id, orderId: order,
        data: { project: basename(folder), session: session.name, action: verdict, ...(todo !== undefined ? { todo } : {}), silentMs: facts.silentMs, ...(facts.cpuIdleMs !== undefined ? { cpuIdleMs: facts.cpuIdleMs } : {}), ...extra },
      });

    if (verdict === "stop_run") {
      stoppedCommands.delete(session.id);
      // The request is recorded before the interrupt; a run that never answers must not hold the sweep.
      void requestStop({ ledger: deps.ledger, registry: deps.registry, now: clock }, session.id, {
        by: { kind: "engine", reason: "its command was stopped and it stayed silent" }, code: "stall",
      }).catch(() => record("hung_holder_stop_failed"));
      record("hung_holder_stopped");
      deps.reply?.(`⏹ Neo stopped the run in ${session.name}: it stayed silent after its command was stopped`, basename(folder), folder);
      return 1;
    }

    const key = `${session.id} ${toolUseId}`;
    if ((attempts.get(key) ?? 0) >= MAX_ATTEMPTS) return 0;
    const result = await controlTool(deps, {
      sessionId: session.id, toolUseId: toolUseId!, action: "stop",
      by: { kind: "engine", reason: "it gave no output and used no CPU while other work waited", hung: true },
    }).catch(() => undefined);
    if (result?.ok) {
      attempts.delete(key);
      stoppedCommands.set(session.id, { order, at: now });
      record("hung_holder_stopped", { toolUseId });
      return 1;
    }
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    if (n === MAX_ATTEMPTS) record("hung_holder_stop_failed", { toolUseId, outcome: result?.outcome ?? "error", attempts: n });
    return 0;
  };

  const runSweep = async (): Promise<number> => {
    let acted = 0;
    for (const session of deps.registry.list()) {
      if (session.status !== "running") {
        idle.delete(session.id);
        stoppedCommands.delete(session.id);
        continue;
      }
      try {
        acted += await check(session);
      } catch {
        // one failing session never stops the sweep
      }
    }
    return acted;
  };

  return {
    /** One pass over every running session; returns how many commands or runs were stopped. */
    sweep(): Promise<number> {
      inFlight ??= runSweep().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    /** Since when the session's running command used no CPU; undefined = unknown. */
    cpuIdleSince,
  };
}
