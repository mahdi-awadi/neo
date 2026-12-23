// The running tool calls of one worker session (ADR-0058): from a tool_use to its tool_result, with the
// SDK task the CLI starts for it (task_started arrives for a foreground Bash call too — see
// docs/sdk-notes.md). The console strip, /stop, /bg and the company's tool_control act on this list.
// Deterministic bookkeeping only.
import { fileWait, waitLoop } from "./file-wait";

/** The env var that marks every host process of one Bash call (the governor hook exports it). */
export const MARKER_ENV = "NEO_TOOL_USE_ID";

/** A tool-use id safe to put in a shell line (the SDK's ids are `toolu_` + base62). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A headless shell has no keyboard. Supply EOF to the whole script, including
 * later readers. Explicit redirections, pipes and heredocs still take priority.
 * The SDK may return this command to the permission callback a second time. */
export function markCommand(toolUseId: string | undefined, command: string): string {
  const marker = toolUseId && SAFE_ID.test(toolUseId) ? `export ${MARKER_ENV}=${toolUseId}; ` : "";
  const eof = "exec </dev/null; ";
  const body = command.startsWith(eof) ? command.slice(eof.length) : command;
  return eof + (body.startsWith(marker) ? body : marker + body);
}

/** A read-only wait loop (until/while … sleep): its start time and the .output file names it reads. */
export interface WaitLoopFacts {
  since: number;
  names: string[];
}

export interface RunningCall {
  toolUseId: string;
  tool: string;
  /** The command (first line) or the subagent's description, at most 200 characters. */
  summary: string;
  since: number;
  /** The SDK task the CLI runs it as, once `task_started` named it. */
  taskId?: string;
  /** Only the start time survives backgrounding, never the command text. */
  fileWaitSince?: number;
  waitLoop?: WaitLoopFacts;
}

export interface BackgroundCall {
  /** Membership alone never identifies a call to stop. */
  toolUseId?: string;
  taskId: string;
  log?: string;
  fileWaitSince?: number;
  waitLoop?: WaitLoopFacts;
  /** When the SDK task was registered; absent for entries known only from the membership list. */
  since?: number;
}

/** The SDK's text when a call was backgrounded: "… Output is being written to: <path>. If …". */
export function logPathOf(text: string): string | undefined {
  return /Output is being written to: (.+?\.output)/.exec(text)?.[1];
}

function summaryOf(tool: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const raw = typeof i.command === "string" ? i.command : typeof i.description === "string" ? i.description : tool;
  return raw.split("\n")[0]!.trim().slice(0, 200);
}

export interface ToolCallsTracker {
  onToolUse(id: string | undefined, tool: string, input: unknown): void;
  onToolResult(id: string | undefined, text?: string): void;
  /** A `system` task_* message from the SDK. */
  onTask(m: { subtype?: unknown; tasks?: unknown; task_id?: unknown; run_id?: unknown; tool_use_id?: unknown; status?: unknown; output_file?: unknown; is_backgrounded?: unknown; ambient?: unknown }): void;
  running(): RunningCall[];
  /** The live SDK task of a call (running, or backgrounded and not ended). */
  taskOf(toolUseId: string): string | undefined;
  /** The log of a backgrounded call. */
  logOf(toolUseId: string): string | undefined;
  /** The SDK's latest full membership, or the per-call fallback on older streams. */
  liveBackground(): BackgroundCall[];
  /** Active foreground and background tasks, excluding ambient watchers. */
  liveTasks(): number;
  /** Each task log by file name. `endedAt` is set once its task has ended. */
  taskLogs(): ReadonlyMap<string, { endedAt?: number }>;
}

// This is a replacement set, independent of start/finish event ordering. A
// malformed payload must never release the worker. Keep no descriptions.
function membership(value: unknown): Map<string, string | undefined> | undefined {
  if (!Array.isArray(value)) return;
  const live = new Map<string, string | undefined>();
  for (const item of value) {
    if (!item || typeof item.task_id !== "string" || !item.task_id ||
        (item.ambient !== undefined && typeof item.ambient !== "boolean") ||
        (item.run_id !== undefined && (typeof item.run_id !== "string" || !item.run_id))) return;
    if (!item.ambient) live.set(item.task_id, item.run_id);
  }
  return live;
}

export function createToolCalls(now: () => number = () => Date.now()): ToolCallsTracker {
  const calls = new Map<string, RunningCall>();
  const tasks = new Map<string, { taskId: string; runId?: string; background: boolean; startedAt: number }>();
  let live: Map<string, string | undefined> | undefined;
  const logs = new Map<string, string>(); // toolUseId -> output file of a backgrounded call
  const fileWaits = new Map<string, number>();
  const waitLoops = new Map<string, WaitLoopFacts>();
  const endedAt = new Map<string, number>(); // toolUseId -> when its task ended
  const present = (taskId: string, runId?: string) => !live || (live.has(taskId) && live.get(taskId) === runId);
  return {
    onToolUse(id, tool, input) {
      if (!id) return;
      const call: RunningCall = { toolUseId: id, tool, summary: summaryOf(tool, input), since: now() };
      const command = tool === "Bash" ? (input as { command?: unknown } | null)?.command : undefined;
      if (typeof command === "string" && fileWait(command)) call.fileWaitSince = call.since;
      const loop = typeof command === "string" ? waitLoop(command) : undefined;
      if (loop) call.waitLoop = { since: call.since, names: loop.names };
      calls.set(id, call);
    },
    onToolResult(id, text) {
      if (!id) return;
      const since = calls.get(id)?.fileWaitSince;
      const loop = calls.get(id)?.waitLoop;
      calls.delete(id);
      const log = text ? logPathOf(text) : undefined;
      if (since !== undefined && (log || tasks.get(id)?.background)) fileWaits.set(id, since);
      if (loop && (log || tasks.get(id)?.background)) waitLoops.set(id, loop);
      if (log) logs.set(id, log);
      // A FOREGROUND call's task (task_started comes for those too, is_backgrounded false) gets no
      // task_notification: its result ends it. A result that names an output log moved it to the background.
      else if (!tasks.get(id)?.background) tasks.delete(id);
    },
    onTask(m) {
      if (m.subtype === "background_tasks_changed") {
        live = membership(m.tasks) ?? live;
        return;
      }
      let toolUseId = typeof m.tool_use_id === "string" ? m.tool_use_id : undefined;
      const taskId = typeof m.task_id === "string" ? m.task_id : undefined;
      const runId = typeof m.run_id === "string" ? m.run_id : undefined;
      if (!taskId) return;
      if (m.subtype === "task_started") {
        if (!toolUseId || m.ambient === true) return;
        // A foreground task whose call already returned (late bookend) has nothing left to run.
        if (m.is_backgrounded !== true && !calls.has(toolUseId) && !logs.has(toolUseId)) return;
        const old = tasks.get(toolUseId);
        if (old?.taskId === taskId && old.runId && (!runId || old.runId > runId)) return;
        tasks.set(toolUseId, { taskId, runId, background: m.is_backgrounded === true, startedAt: now() });
        endedAt.delete(toolUseId);
        const c = calls.get(toolUseId);
        if (c) c.taskId = taskId;
      } else if (m.subtype === "task_notification") {
        // The SDK may omit tool_use_id. Accept only a unique task and run
        // match. A delayed completion must not release a newer run.
        if (!toolUseId) {
          for (const [id, task] of tasks) {
            if (task.taskId !== taskId || task.runId !== runId) continue;
            if (toolUseId) return;
            toolUseId = id;
          }
        }
        if (!toolUseId) return;
        const task = tasks.get(toolUseId);
        if (task?.taskId !== taskId || task.runId !== runId) return;
        tasks.delete(toolUseId);
        fileWaits.delete(toolUseId);
        waitLoops.delete(toolUseId);
        endedAt.set(toolUseId, now());
        if (typeof m.output_file === "string") logs.set(toolUseId, m.output_file);
      }
    },
    running: () => [...calls.values()].map((c) => ({ ...c })),
    taskOf(id) {
      const task = tasks.get(id);
      if (task && (calls.has(id) || present(task.taskId, task.runId))) return task.taskId;
    },
    logOf: (id) => logs.get(id),
    liveTasks() {
      if (!live) return tasks.size;
      const ids = new Set(live.keys());
      for (const id of calls.keys()) {
        const task = tasks.get(id);
        if (task) ids.add(task.taskId);
      }
      return ids.size;
    },
    taskLogs() {
      const out = new Map<string, { endedAt?: number }>();
      for (const [id, log] of logs) {
        const task = tasks.get(id);
        const running = !!task && (calls.has(id) || present(task.taskId, task.runId));
        if (!running && !endedAt.has(id)) endedAt.set(id, now());
        out.set(log.slice(log.lastIndexOf("/") + 1), running ? {} : { endedAt: endedAt.get(id)! });
      }
      return out;
    },
    liveBackground() {
      const active = new Map<string, BackgroundCall>();
      if (live) for (const taskId of live.keys()) active.set(taskId, { taskId });
      for (const [toolUseId, task] of tasks) {
        const { taskId, runId } = task;
        if (live ? !present(taskId, runId) : !logs.has(toolUseId) && !task.background) continue;
        const call: BackgroundCall = { toolUseId, taskId, since: task.startedAt };
        const log = logs.get(toolUseId), since = fileWaits.get(toolUseId);
        if (log !== undefined) call.log = log;
        if (since !== undefined) call.fileWaitSince = since;
        const loop = waitLoops.get(toolUseId);
        if (loop) call.waitLoop = loop;
        active.set(taskId, call);
      }
      return [...active.values()];
    },
  };
}
