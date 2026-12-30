// The Workspace projects a small set of facts from the same live sessions used by /list.
// Never forward a status line, a brief, an arbitrary refusal code or an SDK identifier.
import { basename } from "node:path";
import type { SessionInfo } from "../types";
import { faults } from "./fault";
import type { WorkspaceTaskFact } from "./ledger";
import type { SessionState } from "./liveness";
import type { ProjectSummary } from "./project-view";
import type { Registry } from "./registry";
import { stateOf } from "./session-status";
import { isWorkKind, type WorkKind } from "./verdict";

type Hold = "capacity" | "approval" | "plan" | "background" | "busy" | "handoff" | "limit" | "paused" | "reload";
type Operation = "command" | "read" | "edit" | "search" | "agent" | "approval" | "decision";
type WorkerState = SessionState | "consulting";
export type WorkspaceSource = Pick<ProjectSummary, "name" | "folder" | "state" | "health" | "needs">;
export interface WorkspaceTask {
  id: number;
  kind: WorkKind;
  status: WorkspaceTaskFact["status"];
  since: number;
  retryAt?: number;
  hold?: Hold;
}
export interface WorkspaceActivity {
  state: WorkerState | "running" | "background" | "paused" | "waiting" | "review" | "queued" | "retry";
  active: boolean;
  needsInput: boolean;
  running: number;
  background: number;
  total: number;
  tasks: WorkspaceTask[];
  operation?: { kind: Operation; since: number };
  worker?: "claude" | "codex";
  startedAt?: number;
  lastActivityAt?: number;
}

// Workers sometimes run several tools together. Only the name of a recognized
// in-flight operation qualifies. An earlier command label can outlive its tool.
function operation(tool: string): Operation | undefined {
  switch (tool) {
    case "Bash": return "command";
    case "Read": return "read";
    case "Edit": case "Write": case "MultiEdit": case "NotebookEdit": return "edit";
    case "Glob": case "Grep": return "search";
    case "Agent": case "Task": return "agent";
  }
}

function category(reason: unknown): Hold | undefined {
  switch (reason) {
    case "host_capacity": return "capacity";
    case "tool_approval": return "approval";
    case "plan_held": return "plan";
    case "background_task": return "background";
    case "handoff": case "worker_transition": case "customer_history": case "handing off": return "handoff";
    case "api_cooldown": case "cooldown": case "budget": case "interactive_reserve": return "limit";
    case "paused": case "queue_paused": return "paused";
    case "engine_draining": case "engine reloading": case "draining": return "reload";
    case "busy": case "canonical_session": case "exclusive_run": case "exclusive_drain":
    case "writer_conflict": case "project_capacity": case "fifo_head": return "busy";
  }
}

export function workspaceTaskHold(t: WorkspaceTaskFact): Hold | undefined {
  return t.status === "queued" ? t.paused ? "paused" : category(t.reason) : undefined;
}

function preview(t: WorkspaceTaskFact): WorkspaceTask {
  const hold = workspaceTaskHold(t);
  return {
    id: t.id, kind: isWorkKind(t.kind) ? t.kind : "feature", status: t.status,
    since: t.status === "running" ? t.startedAt ?? t.createdAt : t.createdAt,
    ...(t.status === "retry" && t.retryAt ? { retryAt: t.retryAt } : {}),
    ...(hold ? { hold } : {}),
  };
}

// Give the first item of each status a place even with many parallel runs.
function taskPreview(tasks: WorkspaceTaskFact[]) {
  const first = new Set<WorkspaceTaskFact>();
  const statuses = new Set<WorkspaceTaskFact["status"]>();
  for (const t of tasks) if (!statuses.has(t.status)) {
    statuses.add(t.status);
    first.add(t);
  }
  let rest = Math.max(0, 5 - first.size);
  return tasks.filter(t => first.has(t) || rest-- > 0).map(preview);
}

const stateOrder: WorkerState[] = ["working", "quiet", "starting", "consulting", "wedged", "awaiting-operator", "idle"];

function observe(registry: Registry, s: SessionInfo, now: number, knownState?: SessionState) {
  const ctx = { project: basename(sessionProjectFolder(s)) };
  const observed = knownState ?? faults.guard("workspace.state", () => stateOf(registry, s, now), ctx) ?? "idle";
  // Both waits suspend the liveness clock. Only the operator's wait needs a human.
  const state: WorkerState = observed === "awaiting-operator" && s.blockedOn?.kind === "agent" ? "consulting" : observed;
  const tools = registry.getControl(s.id)?.tools;
  // The same shell can appear in both SDK views.
  const background = Math.max(faults.guard("workspace.liveTasks", () => tools?.liveTasks?.(), ctx) ?? 0,
    faults.guard("workspace.liveBackground", () => tools?.liveBackground?.().length, ctx) ?? 0);
  const worker = tools?.provider === "claude" || tools?.provider === "codex" ? tools.provider : undefined;
  let op: WorkspaceActivity["operation"];
  if ((state === "awaiting-operator" || state === "consulting") && s.blockedOn) {
    op = { kind: s.blockedOn.kind, since: s.blockedOn.since };
  } else if (state === "working" || state === "quiet") {
    for (const call of faults.guard("workspace.running", () => tools?.running(), ctx) ?? []) {
      const kind = operation(call.tool);
      if (kind && call.since > (op?.since ?? 0)) op = { kind, since: call.since };
    }
  }
  return { state, worker, background, op, startedAt: s.turnStartedAt ?? s.startedAt, lastActivityAt: s.lastActivityAt };
}

// A project can be executing in one lane while a second lane waits for an answer.
// Preserve both facts. Keep the operation, worker and clocks bound to one session.
function summarize(sessions: SessionFact[], tasks: WorkspaceTaskFact[]) {
  const live = sessions.flatMap(s => s.activity && (s.activity.state !== "idle" || s.activity.background) ? [s.activity] : []);
  live.sort((a, b) => stateOrder.indexOf(a.state) - stateOrder.indexOf(b.state) || b.lastActivityAt - a.lastActivityAt);
  const first = live[0];
  const background = live.reduce((n, s) => n + s.background, 0);
  const blocked = live.some(s => s.state === "awaiting-operator" || s.state === "wedged");
  const running = tasks.filter(t => t.status === "running");
  const queued = tasks.filter(t => t.status === "queued");
  const waiting = tasks.some(t => t.status === "waiting");
  const review = tasks.some(t => t.status === "awaiting-acceptance");
  const needsInput = blocked || waiting || review || queued.some(t => !t.paused && (t.reason === "tool_approval" || t.reason === "plan_held"));
  const state: WorkspaceActivity["state"] = first ? first.state === "idle" ? "background" : first.state
    : running.length ? "running" : waiting ? "waiting" : review ? "review" : queued.length ? queued[0]!.paused ? "paused" : "queued"
    : tasks.length ? "retry" : "idle";
  const active = state === "working" || state === "quiet" || state === "starting" || state === "running" ||
    state === "consulting" || background > 0;
  const activity: WorkspaceActivity = {
    state, active, needsInput, running: running.length, background, total: tasks.length, tasks: taskPreview(tasks),
    startedAt: first?.startedAt ?? running[0]?.startedAt ?? undefined,
    lastActivityAt: first?.lastActivityAt, worker: first?.worker, operation: first?.op,
  };
  return { activity, queued: queued.length };
}

export function sessionProjectFolder(s: SessionInfo) {
  return s.mainWorkspace?.projectFolder ?? s.lane?.projectFolder ?? s.order.folder;
}

// The reader only needs checkout bindings and typed facts. Neither the order
// nor SDK controls, raw labels, output or command arguments cross the thread.
export interface SessionFact {
  folder: string;
  projectFolder: string;
  primary: boolean;
  activity?: ReturnType<typeof observe>;
}

export function sessionFacts(registry: Registry, now: number, sources: WorkspaceSource[] = []): SessionFact[] {
  const states = new Map(sources.map(p => [p.folder,p.state]));
  return registry.list().map(s => {
    const folder = s.order.folder, projectFolder = sessionProjectFolder(s);
    const primary = !s.lane && !s.mainWorkspace && registry.findByFolder(folder) === s;
    const allowed = s.status === "running" && s.order.source === "neo" && !s.customerDriven && !s.lane?.customer;
    const activity = allowed ? observe(registry, s, now, primary ? states.get(folder) : undefined) : undefined;
    return {folder, projectFolder, primary, activity};
  });
}

export function workspaceActivity(known: SessionFact[], work: WorkspaceTaskFact[], sources: WorkspaceSource[]) {
  const byFolder = Map.groupBy(work.filter(t => t.origin === "operator" || t.origin === "company"), t => t.folder);
  const copies = new Set(known.filter(s => s.projectFolder !== s.folder).map(s => s.folder));
  const live = Map.groupBy(known.filter(s => s.activity), s => s.projectFolder);
  // The very first order in a separate worktree may have no previous entry
  // for its parent. Never inherit the copy's health or actions.
  const projects = new Map(sources.map(p => [p.folder, p]));
  for (const folder of live.keys()) if (!projects.has(folder)) {
    projects.set(folder, { name: basename(folder), folder, health: "unknown", needs: 0 });
  }
  for (const folder of copies) if (!live.has(folder)) projects.delete(folder);
  return Array.from(projects.values(), p => {
    const summary = summarize(live.get(p.folder) ?? [], byFolder.get(p.folder) ?? []);
    const priority = summary.activity.active ? 0 : p.needs || summary.activity.needsInput ? 1 : summary.activity.total ? 2 : 3;
    return { p, ...summary, priority };
  });
}
