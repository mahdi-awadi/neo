// Who holds a waiting todo (ADR-0167, neo #2261). One module knows the holder and one renders it, so the
// wait line, `/todo`, the project view, the dispatch reply and the alert say the same thing. A wait record
// stores the holder's identity only; its state is read here, at the moment it is shown.
import { basename } from "node:path";
import type { SessionControl, SessionInfo } from "../types";
import { apiWait } from "./api-retry";
import { resumeClock } from "./api-wait";
import { commitFinishInFlight } from "./commit-finish";
import { handoffInFlight } from "./context-policy";
import type { Ledger, TodoRow } from "./ledger";
import { DEFAULT_LIVENESS_THRESHOLDS, type LivenessThresholds } from "./liveness";
import type { Registry } from "./registry";
import { findSecret } from "./secret-patterns";
import { waitGuide, type TodoWait } from "./todo-wait";

export interface HolderRef {
  kind: "todo" | "session" | "claim" | "handoff" | "commit";
  key: string;
  todoId?: number;
  orderId?: string;
  sessionId?: string;
  /** A claim with no task or order yet: the folder it is being prepared in. */
  folder?: string;
  since: number;
}

export type HolderState = "working" | "approval" | "plan" | "background" | "silent" | "hung" | "idle" | "stopping" | "limit" | "leftover";

export interface HolderView extends HolderRef {
  state: HolderState;
  lastActivityAt?: number;
  /** Operator only: the running command, shortened and checked for secrets. */
  command?: string;
  ends: string;
  you: string;
  /** When the state was read: every age in `holderText` is measured from it. */
  readAt: number;
  /** `#12`, the session's name, or what is being prepared. */
  who: string;
  /** The holder's task is over and only its session is left. */
  finished?: boolean;
  /** Silent, but its command uses CPU. */
  usingCpu?: boolean;
  /** The API wait of a `limit` holder: when it goes on, and whether it is a usage limit. */
  wait?: { resumesAt: number; limit: boolean };
  /** `queueHungHolderMs`: the silence after which Neo stops a hung command; 0 = never. */
  hungAfterMs: number;
}

export interface HolderDeps {
  ledger: Ledger;
  registry: Registry;
  thresholds: LivenessThresholds;
  longTurnAlertMs: number;
  queueHungHolderMs: number;
  /** Since when the session's running command used no CPU; undefined = unknown. */
  cpuIdleSince?(sessionId: string): number | undefined;
  /** True when this process still works for the holder although no session runs (a launch or its checks). */
  live?(ref: HolderRef): boolean;
}

const shared = new WeakMap<Registry, Partial<HolderDeps>>();

/** The todo queue of an engine says how its holders are read, so every other surface of that engine
 *  (project view, sessions report) reads them the same way. */
export const shareHolderDeps = (registry: Registry, deps: Partial<HolderDeps>): void => void shared.set(registry, deps);

/** The defaults of a surface that has no config of its own (the plan's Global Constraints). */
export const holderDeps = (d: Pick<HolderDeps, "ledger" | "registry"> & Partial<HolderDeps>): HolderDeps => ({
  thresholds: DEFAULT_LIVENESS_THRESHOLDS,
  longTurnAlertMs: 20 * 60_000,
  queueHungHolderMs: 0,
  ...shared.get(d.registry),
  ...d,
});

type Ctx = { ledger: Ledger; registry: Registry; now: number };
const COMMAND_MAX = 80;

const sessionFor = (registry: Registry, orderId: string): SessionInfo | undefined => {
  const all = registry.list();
  return all.find((s) => s.currentRun?.orderId === orderId) ?? all.find((s) => s.id === orderId);
};

/** One run as one holder: its session, order and todo joined. A reused session shows its current todo. */
function runRef(ctx: Ctx, orderId: string | undefined, session: SessionInfo | undefined, todoId?: number): HolderRef {
  const order = session?.currentRun?.orderId ?? orderId;
  const id = session?.currentRun ? session.currentRun.todoId : todoId ?? (order ? ctx.ledger.todoByOrder(order)?.id : undefined);
  const todo = id === undefined ? undefined : ctx.ledger.todoById(id);
  return {
    kind: id !== undefined ? "todo" : session ? "session" : "claim",
    key: order ? `order:${order}` : `todo:${id}`,
    ...(id !== undefined ? { todoId: id } : {}),
    ...(order ? { orderId: order } : {}),
    ...(session ? { sessionId: session.id } : {}),
    since: todo?.startedAt ?? session?.startedAt ?? ctx.now,
  };
}

export const identityKey = (r: HolderRef): string =>
  r.todoId !== undefined ? `t:${r.todoId}` : r.orderId ? `o:${r.orderId}` : r.key;

export const sameHolders = (a: readonly HolderRef[] | undefined, b: readonly HolderRef[] | undefined): boolean => {
  const ids = (h: readonly HolderRef[] | undefined) => (h ?? []).map(identityKey).sort().join("\n");
  return ids(a) === ids(b);
};

/** The holders behind the admission owners (`order:`, `workspace:`, `consumer:`, `claim:` keys), one per run. */
export function holderRefs(owners: Iterable<{ key: string; todoId?: number; folder?: string }>, ctx: Ctx): HolderRef[] {
  const refs = new Map<string, HolderRef>();
  for (const owner of owners) {
    const at = owner.key.indexOf(":");
    const [type, rest] = [owner.key.slice(0, at), owner.key.slice(at + 1)];
    let ref: HolderRef;
    if (type === "order") ref = runRef(ctx, rest, sessionFor(ctx.registry, rest), owner.todoId);
    else if (type === "workspace") {
      const w = ctx.ledger.mainWorkspaceForTodo(Number(rest));
      ref = runRef(ctx, w?.orderId, w?.orderId ? sessionFor(ctx.registry, w.orderId) : undefined, w?.currentTodoId ?? Number(rest));
    } else if (owner.todoId !== undefined) ref = runRef(ctx, undefined, undefined, owner.todoId);
    else ref = { kind: "claim", key: owner.key, ...(owner.folder ? { folder: owner.folder } : {}), since: ctx.now };
    refs.set(identityKey(ref), ref);
  }
  return [...refs.values()];
}

/** The session's running Bash calls, the longest-running first: that one is the command a holder names. */
export const bashCalls = (control: SessionControl | undefined) =>
  (control?.tools?.running?.() ?? []).filter((c) => c.tool === "Bash").sort((a, b) => a.since - b.since);

/** The session's last sign of output: a heartbeat is none. */
export const progressAt = (session: SessionInfo): number =>
  Math.max(session.lastProgressAt ?? session.startedAt, session.turnStartedAt ?? 0, session.approvalEndedAt ?? 0);

/** The command of the session's longest-running Bash call, safe to show the operator. */
function runningCommand(control: SessionControl | undefined): string | undefined {
  const call = bashCalls(control)[0];
  const text = call?.summary.trim();
  if (!text) return undefined;
  // The summary is already the first line, at most 200 characters (tool-calls.ts `summaryOf`). All of
  // that is checked before it is cut again here.
  if (findSecret(text)) return "(command hidden: it holds a secret)";
  return text.length > COMMAND_MAX ? `${text.slice(0, COMMAND_MAX - 1)}…` : text;
}

const stopRequested = (ledger: Ledger, orderId: string): boolean =>
  ledger.listEvents({ kind: "run_stop_requested", orderId, limit: 1 }).length > 0;

const WAY: Record<HolderState, [ends: string, you: string]> = {
  working: ["that task ends", "wait, or stop that task"],
  approval: ["you answer its card", "answer the approval card"],
  plan: ["you answer its plan card", "approve or drop the plan"],
  background: ["its background task ends", "wait, or stop the background task"],
  silent: ["that task ends", "check the task, or stop it"],
  hung: ["that task ends", "stop the command"],
  idle: ["Neo closes its session", "wait"],
  stopping: ["the stop completes", "wait"],
  limit: ["the limit resets", "wait, or retry that task now"],
  leftover: ["the next queue pass releases it", "tap retry now; if it comes back, report it"],
};

export function readHolder(ref: HolderRef, deps: HolderDeps, now: number): HolderView {
  const view = (state: HolderState, who: string, over: Partial<HolderView> = {}): HolderView => ({
    ...ref, state, who, ends: WAY[state][0], you: WAY[state][1], readAt: now, hungAfterMs: deps.queueHungHolderMs, ...over,
  });
  if (ref.kind === "commit" || ref.kind === "handoff") {
    const folder = ref.key.slice(ref.kind.length + 1);
    const running = ref.kind === "commit" ? commitFinishInFlight(folder) : handoffInFlight(folder);
    const who = ref.kind === "commit" ? `the commit finish in ${basename(folder)}` : "the session handoff of this project";
    const ends = ref.kind === "commit" ? "that commit is made" : "the handoff note is written";
    return view(running ? "working" : "leftover", who, running ? { ends, you: "wait" } : {});
  }
  const session = (ref.sessionId ? deps.registry.get(ref.sessionId) : undefined)
    ?? (ref.orderId ? sessionFor(deps.registry, ref.orderId) : undefined);
  // A session that was reused since the wait was written now holds for its current task.
  const run = session?.currentRun;
  const todoId = run ? run.todoId : ref.todoId;
  const orderId = run?.orderId ?? ref.orderId;
  const todo: TodoRow | undefined = todoId === undefined ? undefined : deps.ledger.todoById(todoId);
  const who = todoId !== undefined ? `#${todoId}`
    : session ? `the session "${session.name}"`
    : orderId ? `order ${orderId.slice(0, 8)}`
    : ref.folder ? `a launch being prepared in ${basename(ref.folder)}` : "a launch being prepared";
  const now_ = { ...(todoId !== undefined ? { todoId } : {}), ...(orderId ? { orderId } : {}), ...(session ? { sessionId: session.id } : {}) };
  const out = (state: HolderState, over: Partial<HolderView> = {}) => view(state, who, { ...now_, ...over });
  const finished = !!todo && !["running", "queued", "waiting"].includes(todo.status);

  if (session?.status !== "running") {
    if (deps.live?.(ref)) return out("working");
    // Its own run is over but the task is still being closed (verification, settlement).
    if (session && todo?.status === "running") return out("stopping");
    // A launch being prepared has no order yet.
    if (!orderId || (todo?.status === "running" && !todo.orderId)) return out("working");
    return finished && session ? out("idle", { finished }) : out("leftover");
  }

  const control = deps.registry.getControl(session.id);
  const turning = control?.active?.() !== false;
  const progress = progressAt(session);
  const seen = { lastActivityAt: progress, ...(finished && !(control?.active?.() === true) ? { finished: true } : {}) };
  if (control?.closed?.() === true || (orderId && stopRequested(deps.ledger, orderId))) return out("stopping", seen);
  if (session.blockedOn && session.blockedOn.kind !== "agent") return out("approval", seen);
  if (control?.held?.() !== undefined) return out("plan", seen);
  // Before the idle and finished states: a run in an API wait has no turn, but it is not done (ADR-0047).
  const wait = apiWait(deps.ledger, orderId, now);
  if (wait) return out("limit", { lastActivityAt: progress, wait });
  if (!turning) {
    const background = (control?.tools?.liveBackground?.().length ?? 0) > 0 || (control?.tools?.liveTasks?.() ?? 0) > 0;
    return out(background ? "background" : "idle", seen);
  }
  if (now - progress < deps.thresholds.wedgedAfterMs) return out("working", seen);
  const command = runningCommand(control);
  const idleSince = command ? deps.cpuIdleSince?.(session.id) : undefined;
  const state: HolderState = idleSince === undefined ? "silent" : now - idleSince >= deps.thresholds.wedgedAfterMs ? "hung" : "working";
  return out(state, { ...seen, ...(command ? { command } : {}), ...(state === "working" ? { usingCpu: true } : {}) });
}

const age = (ms: number): string => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`;
};

/** The ONLY renderer of a holder. The worker text carries the state, never a command. */
export function holderText(v: HolderView, audience: "operator" | "worker"): string {
  if (v.finished) return `${v.who} has finished, its session is closing.`;
  const since = age(v.readAt - v.since);
  const quiet = age(v.readAt - (v.lastActivityAt ?? v.since));
  const its = audience === "operator" && v.command ? `its command "${v.command}"` : "its command";
  const held = (state: string): string => `held by ${v.who} (${state}). It ends when ${v.ends}.`;
  switch (v.state) {
    case "working":
      if (v.usingCpu) return `held by ${v.who}: ${its} is silent for ${quiet} and using CPU. It ends when ${v.ends}.`;
      return held(v.lastActivityAt === undefined ? `working for ${since}` : `working for ${since}, last activity ${quiet} ago`);
    case "approval": return held("waiting for your approval");
    case "plan": return held("waiting for your answer on its plan");
    case "background": return held("a background task is still running");
    case "idle": return held("between turns, nothing running");
    case "stopping": return held("stopping");
    case "limit": {
      const what = v.wait!.limit ? "waiting for the usage limit to reset" : "waiting to retry the API";
      const retry = audience === "operator" && v.todoId !== undefined ? ` /todo retry ${v.todoId} resumes now.` : "";
      return `held by ${v.who} (${what}, resumes ${resumeClock(v.wait!.resumesAt, v.readAt)} UTC). It goes on by itself.${retry}`;
    }
    case "leftover": return `held by ${v.who} (not running in this process: a leftover, waiting will not clear it).`;
    case "silent":
      return v.command
        ? `held by ${v.who}: ${its} has been silent for ${quiet}. It ends when ${v.ends}.`
        : held(`silent for ${quiet}`);
    case "hung": {
      const stop = audience === "worker" ? ` It ends when ${v.ends}.`
        : v.hungAfterMs > 0 ? ` Tap Stop, or Neo stops it at ${age(v.hungAfterMs)}.` : " Tap Stop.";
      return `held by ${v.who}: ${its} has been silent for ${quiet}.${stop}`;
    }
  }
}

/** Every holder of a wait, read now and rendered; empty when the wait names none. */
export function holdersText(holder: readonly HolderRef[] | undefined, deps: HolderDeps, now: number, audience: "operator" | "worker"): string {
  const texts = new Map<string, number>();
  for (const ref of holder ?? []) {
    const text = holderText(readHolder(ref, deps, now), audience);
    texts.set(text, (texts.get(text) ?? 0) + 1);
  }
  // Holders that read alike (launches not yet bound to a task) are counted, so a full host never looks short.
  return [...texts].map(([text, n]) => (n > 1 ? `${text} (${n} like this)` : text)).join(" ");
}

/** Waits that name a holder; a record written before holders were stored shows what ends the wait instead. */
const HELD_REASONS: ReadonlySet<string> = new Set([
  "exclusive_run", "exclusive_drain", "canonical_session", "canonical_pool_active", "project_capacity", "host_capacity",
]);

/** The wait as every surface shows it: the stored reason, then the holder as it is now. */
export function waitLine(wait: Pick<TodoWait, "reason" | "text" | "holder">, deps: HolderDeps, now: number, audience: "operator" | "worker"): string {
  const held = holdersText(wait.holder, deps, now, audience);
  if (held) return `${wait.text} — ${held}`;
  return HELD_REASONS.has(wait.reason) ? `${wait.text} It ends when ${waitGuide(wait.reason).ends}.` : wait.text;
}
