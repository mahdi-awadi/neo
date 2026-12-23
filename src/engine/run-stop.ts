// The requested stop of a run (ADR-0167): who asked, why and when. Only a RunStop makes a run
// "stopped"; text is never matched for that.
import { resumeClock } from "./api-wait";
import type { Ledger } from "./ledger";
import type { Registry } from "./registry";
import type { SessionInfo } from "../types";
import type { Actor } from "./tool-control";

export interface RunStop {
  by: Actor;
  code: "operator_stop" | "engine_reload" | "stall" | "idle" | "queue_retire" | "superseded";
  at: number;
  todoId?: number;
  note?: string;
}

/** The todo failure code of the operator's own stop. */
export const STOPPED_BY_OPERATOR = "stopped_by_operator";

/** The order a stop of this session cuts: a reused session keeps `order` on its first one. */
export const stopOrderId = (session: SessionInfo): string => session.currentRun?.orderId ?? session.order.id;

/** What a console stop control names: it is refused once the session runs another order. */
export const stopTarget = (session: SessionInfo): string => `${session.id}:${stopOrderId(session)}`;

/** The operator's recorded stop of this order; a retry after it ends it. */
export function recordedOperatorStop(ledger: Ledger, orderId: string): RunStop | undefined {
  const stop = ledger.listEvents({ kind: "run_stop_requested", orderId, limit: 20 }).find((e) => e.data?.by === "operator");
  if (!stop) return undefined;
  const retried = ledger.listEvents({ kind: "todo_retried", orderId, limit: 1 })[0];
  if (retried && (retried.id ?? 0) > (stop.id ?? 0)) return undefined;
  const surface = stop.data?.surface === "telegram" || stop.data?.surface === "command" ? stop.data.surface : "web";
  return { by: { kind: "operator", surface }, code: "operator_stop", at: stop.at };
}

/** The operator outranks the engine and the company; within one rank the first stop wins. */
export function strongerStop(a: RunStop | undefined, b: RunStop | undefined): RunStop | undefined {
  if (!a || !b) return a ?? b;
  return b.by.kind === "operator" && a.by.kind !== "operator" ? b : a;
}

/** Record the stop, then cut the run. A run still starting gets it when its control attaches.
 *  `note` can hold command text, so it stays out of the ledger. */
export async function requestStop(
  deps: { ledger: Ledger; registry: Registry; now(): number },
  sessionId: string,
  stop: Omit<RunStop, "at">,
): Promise<RunStop | undefined> {
  const session = deps.registry.get(sessionId);
  if (!session) return undefined;
  // A reused session keeps `session.order` on its first order: ask the current run.
  const run = session.currentRun;
  const todoId = stop.todoId ?? (run ? run.todoId : session.mainWorkspace?.currentTodoId);
  const orderId = stopOrderId(session);
  const todo = todoId !== undefined ? deps.ledger.todoById(todoId) : deps.ledger.todoByOrder(orderId);
  const full: RunStop = { ...stop, at: deps.now(), ...(todo ? { todoId: todo.id } : {}) };
  deps.ledger.recordEvent("run_stop_requested", {
    orderId: todo?.orderId ?? orderId,
    sessionId: session.id,
    folder: session.lane?.projectFolder ?? session.order.folder,
    at: full.at,
    data: {
      by: full.by.kind,
      ...(full.by.kind === "operator" ? { surface: full.by.surface } : {}),
      ...(full.by.kind === "engine" ? { reason: full.by.reason } : {}),
      code: full.code,
      ...(full.todoId !== undefined ? { todo: full.todoId } : {}),
    },
  });
  const control = deps.registry.getControl(session.id);
  if (!control) return deps.registry.holdStop(session.id, full);
  await control.interrupt(full);
  return full;
}

const SURFACE_WORDS = { web: "from the console", telegram: "from Telegram", command: "with /kill" } as const;

export function stopLine(stop: RunStop, now: number): string {
  if (stop.by.kind === "engine") return `stopped by Neo: ${stop.by.reason}`;
  const who = stop.by.kind === "operator" ? `you ${SURFACE_WORDS[stop.by.surface]}` : "the chief of staff";
  return `stopped by ${who} at ${resumeClock(stop.at, now)} UTC`;
}

/** The operator's sentence for a raw SDK diagnostic; any other text is returned unchanged. */
export function plainRunError(raw: string): string {
  return raw.startsWith("[ede_diagnostic]") ? "The worker's run ended in the middle of a step, and the SDK gave no reason." : raw;
}
