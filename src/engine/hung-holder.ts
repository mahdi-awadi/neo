// The hung holder (ADR-0167): a command that gives no output AND uses no CPU, while a todo waits behind
// it, is stopped; if the run stays silent, the run is stopped. One sampler reads the CPU of the command's
// processes on every daemon tick. It acts only on the exact call or run it checked, and fails closed:
// an unknown CPU reading, a failed lookup or a holder that changed means nothing is stopped. Work that
// may run on a server (an open TCP connection, a remote or database client) or a migration is never
// stopped; its CPU is still read, for the alert.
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

/** After a command stop settles, the SDK's own messages about it still arrive: they are not progress. */
const STOP_SETTLE_MS = 30_000;

/** Their work runs on the other end, so their own CPU says nothing about them. */
const REMOTE_CLIENTS = new Set([
  "ssh", "scp", "sftp", "rsync", "psql", "pg_dump", "pg_dumpall", "pg_restore", "mysql", "mariadb", "mysqldump",
  "mongosh", "mongo", "mongodump", "mongorestore", "redis-cli", "clickhouse", "clickhouse-client", "sqlcmd",
]);

/** A migration is never auto-interrupted, however it reaches its database (a Unix socket too). */
const MIGRATION_TOOLS = new Set(["goose", "flyway", "liquibase", "alembic", "atlas"]);
const unsafeToJudge = (argv: string[]): boolean => {
  const name = basename(argv[0] ?? "");
  return REMOTE_CLIENTS.has(name) || MIGRATION_TOOLS.has(name) || argv.some((a) => /migrat/i.test(a));
};

export type HungVerdict = "none" | "stop_command" | "stop_run";

export function judgeHungHolder(f: HungFacts, now: number, cfg: { queueHungHolderMs: number; wedgedAfterMs: number }): HungVerdict {
  const limit = cfg.queueHungHolderMs;
  if (!(limit > 0) || !f.todoWaiting || f.exempt) return "none";
  if (f.commandStoppedAt !== undefined) {
    const since = now - f.commandStoppedAt;
    // Silent since the settle window: any later output keeps the run.
    return since >= cfg.wedgedAfterMs && f.silentMs >= cfg.wedgedAfterMs && f.silentMs >= since - STOP_SETTLE_MS ? "stop_run" : "none";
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
  const idle = new Map<string, { key: string; reading: string; since: number; remote: boolean }>();
  /** Per session: the command stop that may be followed by a run stop. */
  const stoppedCommands = new Map<string, { order: string; toolUseId: string; at: number }>();
  const attempts = new Map<string, number>();
  /** Per session: its check that has not finished yet. */
  const pending = new Map<string, Promise<number>>();

  const keyOf = (session: SessionInfo, control: SessionControl | undefined): string | undefined => {
    const ids = bashCalls(control).map((c) => c.toolUseId);
    return ids.length ? `${stopOrderId(session)} ${ids.sort().join(" ")}` : undefined;
  };

  /** Every process of the running commands with its CPU time; undefined when any part cannot be read.
   *  `remote`: the work may run elsewhere or is a migration, so its command is never auto-stopped. */
  const readCpu = async (ids: string[]): Promise<{ reading: string; remote: boolean } | undefined> => {
    const parts = new Set<string>();
    let remote = false;
    for (const toolUseId of ids) {
      const found = await callPids(deps, { toolUseId });
      if (found.unknown || !found.seen.length) return undefined;
      for (const pid of [...found.seen, ...found.container]) {
        const argv = proc.cmdline(pid);
        const ticks = argv ? proc.cpuTicks?.(pid) : undefined;
        if (ticks === undefined) return undefined;
        // Only a proven "no connection" counts: an unreadable answer is remote too.
        if (unsafeToJudge(argv!) || proc.established?.(pid) !== false) remote = true;
        parts.add(`${pid}:${ticks}`);
      }
    }
    return { reading: [...parts].sort().join(" "), remote };
  };

  const sample = async (session: SessionInfo, control: SessionControl): Promise<void> => {
    const key = keyOf(session, control);
    const cpu = key ? await readCpu(bashCalls(control).map((c) => c.toolUseId)).catch(() => undefined) : undefined;
    if (!key || cpu === undefined || keyOf(session, control) !== key) return void idle.delete(session.id);
    const last = idle.get(session.id);
    // Time spent remote never counts towards a stop: the clock restarts when that ends.
    const restart = !last || last.key !== key || last.reading !== cpu.reading || (last.remote && !cpu.remote);
    idle.set(session.id, { key, ...cpu, since: restart ? clock() : last.since });
  };

  /** The sample of the commands running now. */
  const sampled = (sessionId: string) => {
    const session = deps.registry.get(sessionId);
    const last = idle.get(sessionId);
    if (!session || !last) return undefined;
    return keyOf(session, deps.registry.getControl(sessionId)) === last.key ? last : undefined;
  };

  /** For the alert. A remote command reads busy or unknown, never hung. */
  const cpuIdleSince = (sessionId: string): number | undefined => {
    const last = sampled(sessionId);
    return last && (!last.remote || clock() - last.since < wedgedAfterMs) ? last.since : undefined;
  };

  /** The record of a command stop, kept only while the run has done nothing else since. */
  const stoppedOf = (session: SessionInfo, control: SessionControl) => {
    const stopped = stoppedCommands.get(session.id);
    if (!stopped) return undefined;
    const calls = [...(control.tools?.running() ?? []), ...(control.tools?.liveBackground?.() ?? [])];
    if (stopped.order === stopOrderId(session)
      && control.active?.() !== false
      && !calls.some((c) => c.toolUseId !== stopped.toolUseId)
      && progressAt(session) <= stopped.at + STOP_SETTLE_MS) return stopped;
    stoppedCommands.delete(session.id);
    return undefined;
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
    const stopped = stoppedOf(session, control);
    const toolUseId = bashCalls(control)[0]?.toolUseId;
    const last = sampled(session.id);
    const since = last && !last.remote ? last.since : undefined;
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
      // The second stage starts now, when the stop has settled, not when it was asked for.
      stoppedCommands.set(session.id, { order, toolUseId: toolUseId!, at: clock() });
      record("hung_holder_stopped", { toolUseId });
      return 1;
    }
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    if (n === MAX_ATTEMPTS) record("hung_holder_stop_failed", { toolUseId, outcome: result?.outcome ?? "error", attempts: n });
    return 0;
  };

  /** The session's check: the pending one, or a new one. One failing or slow session never stops another. */
  const checkOf = (session: SessionInfo): Promise<number> => {
    let running = pending.get(session.id);
    if (!running) {
      running = check(session).catch(() => 0).finally(() => pending.delete(session.id));
      pending.set(session.id, running);
    }
    return running;
  };

  const startChecks = (): Promise<number>[] => {
    const checks: Promise<number>[] = [];
    for (const session of deps.registry.list()) {
      if (session.status === "running") {
        checks.push(checkOf(session));
        continue;
      }
      idle.delete(session.id);
      stoppedCommands.delete(session.id);
    }
    return checks;
  };

  return {
    /** One pass over every running session; returns how many commands or runs were stopped. */
    async sweep(): Promise<number> {
      return (await Promise.all(startChecks())).reduce((a, b) => a + b, 0);
    },
    /** Since when the session's running command used no CPU; undefined = unknown. */
    cpuIdleSince,
  };
}
