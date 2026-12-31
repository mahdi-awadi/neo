// Why a queued todo waits (bug 2026-11-12). A refused start used to leave no trace: the queue retried on
// every tick, but the operator and the chief of staff saw only "queued — waits (worker_transition)". The
// queue now records the reason in plain words (naming the dirty files) in the ledger's meta table, one
// row per waiting todo, so `todo list`, `sessions`, the dispatch reply and the long-wait alert all read
// the same fact. The row is a note, never authority: the next check re-reads the tree and decides.
import type { Ledger } from "./ledger";
import { sameHolders, type HolderRef } from "./queue-holder";

export interface TodoWait {
  /** The refusal code (`worker_transition`, `preparing`, …). */
  reason: string;
  /** One plain sentence for the operator: what blocks the start and what to do. */
  text: string;
  /** When the todo first started waiting (kept while the reason changes). */
  since: number;
  /** When this text was last written. */
  at: number;
  /** Who holds the todo (ADR-0167): identity only, the state is read when it is shown. */
  holder?: HolderRef[];
}

type WaitLedger = Pick<Ledger, "getMeta" | "setMeta" | "deleteMeta">;
const key = (id: number): string => `todo-wait:${id}`;
const TEXT_MAX = 400;

export function readTodoWait(ledger: Pick<Ledger, "getMeta">, id: number): TodoWait | undefined {
  const v = ledger.getMeta(key(id))?.value as Partial<TodoWait> | undefined;
  if (!v || typeof v.reason !== "string" || typeof v.text !== "string" || typeof v.since !== "number") return undefined;
  const holder = Array.isArray(v.holder)
    ? v.holder.filter((h) => !!h && typeof h.key === "string" && typeof h.kind === "string" && typeof h.since === "number")
    : [];
  return { reason: v.reason, text: v.text, since: v.since, at: typeof v.at === "number" ? v.at : v.since, ...(holder.length ? { holder } : {}) };
}

/** Record that `id` waits. Writes only when the reason, text or holder identity changed, so a tick that finds the same
 *  block costs nothing; `since` always keeps its first value. Returns the row and whether it changed. */
export function noteTodoWait(ledger: WaitLedger, id: number, reason: string, text: string, now: number, holder?: HolderRef[]): { wait: TodoWait; changed: boolean } {
  const old = readTodoWait(ledger, id);
  const clipped = text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
  if (old && old.reason === reason && old.text === clipped && sameHolders(old.holder, holder)) return { wait: old, changed: false };
  const wait: TodoWait = { reason, text: clipped, since: old?.since ?? now, at: now, ...(holder?.length ? { holder } : {}) };
  ledger.setMeta(key(id), wait, now);
  return { wait, changed: true };
}

export function clearTodoWait(ledger: Pick<Ledger, "deleteMeta">, id: number): void {
  ledger.deleteMeta(key(id));
}

/** Why a worker transition cannot start yet, in plain words, with what the operator must do. */
export function transitionWaitText(reason: "active" | "unsafe" | "legacy-context", folder: string, customerHistory = false): string {
  // A dirty but readable tree no longer holds a todo start (ADR-0021 amendment, 2026-11-18): "unsafe" means git could not be read.
  if (reason === "unsafe") return `Not started: git could not be read in ${folder}, and the project's earlier large session must be handed off to a smaller worker first, which needs a readable tree. It starts by itself once git can be read.`;
  if (reason === "active") return "Not started: the project's session is still working, so its worker cannot be switched yet. It starts by itself when that session is idle.";
  // A customer order in the session history is never handed off, so only a side lane (no handoff) gets past it.
  if (customerHistory) return "Not started: the project's earlier session has no verified size record, and a customer order is in its history, so Neo does not hand it off. Waiting will not clear this: cancel the todo and send it again as a side lane.";
  return "Not started: the project's earlier session has no verified size record, so it cannot be handed off safely. Neo keeps the todo and tries again; an operator may need to look at it.";
}

const WORDS: Record<string, string> = {
  preparing: "another launch for this project is still being prepared",
  handoff: "the project's session is writing its handoff note",
  "handing off": "the project's session is writing its handoff note",
  busy: "a session is working in this project",
  paused: "the project's queue is paused",
  host_capacity: "every work slot on this host is in use",
  project_capacity: "this project already runs its allowed number of tasks",
  canonical_open_held: "the project is held (pause, reload, limit wait or commit in progress)",
  worker_transition: "the worker switch for this project is not safe yet",
  customer_history: "a customer order in the project's history blocks the worker switch",
  exclusive_run: "another run holds this project",
  exclusive_drain: "the runs in this project must end first",
  canonical_session: "the project's session is still open",
  canonical_pool_active: "another run holds this project",
};

/** A plain sentence for a refusal code, when the refused start gave no text of its own. */
export function waitWords(reason: string): string {
  return `Waiting: ${WORDS[reason] ?? reason.replace(/_/g, " ")}. It starts by itself when that clears.`;
}

/** Waits that are the queue working as designed: behind a running task, or held by the operator's own
 *  pause. They show in `todo list`, but they never raise the "stuck" alert. */
const EXPECTED_WAITS: ReadonlySet<string> = new Set(["busy", "paused"]);
export function waitAlertExempt(reason: string): boolean {
  return EXPECTED_WAITS.has(reason);
}

/** What ends a wait on its own, and what the operator can do when it does not end (plan v2 R.3, 2026-11-19). */
export interface WaitGuide { ends: string; you: string }
const AUTO = "the next queue pass checks again";
const RETRY = "tap retry now; if it comes back, report it";
const g = (ends: string, you = RETRY): WaitGuide => ({ ends, you });
/** Every reason a queued todo can wait. `tests/queue-liveness.test.ts` reads the source and fails when a reason
 *  is missing here, so a new wait cannot be added without saying what ends it. */
export const WAIT_REASONS: Readonly<Record<string, WaitGuide>> = {
  // The queue working as designed (no stuck alert).
  busy: g("the running task in this project ends", "wait, or stop the running task"),
  paused: g("you resume the queue", "/todo resume <project>"),
  // Folder-level holds in the queue.
  preparing: g("the other launch for this project finishes preparing"),
  "handing off": g("the handoff ends: a note from the worker, or Neo's own note after the failure limit (ADR-0021)"),
  handoff: g("the handoff ends: a note from the worker, or Neo's own note after the failure limit (ADR-0021)"),
  "finishing a commit": g("the commit of the last task finishes"),
  "engine reloading": g("the restart finishes", "nothing; it starts after the restart"),
  "API cooldown": g("the API cooldown ends (a rate limit or overload)", "wait; it is the API, not the queue"),
  "interactive reserve": g("the usage window resets or your own work frees the reserve", "wait, or lower subscriptionInteractiveReservePct"),
  closing: g("the closing session finishes"),
  unknown: g(AUTO),
  // Dispatch refusals.
  budget: g("the budget window resets", "wait, or raise the budget"),
  cooldown: g("the API cooldown ends", "wait"),
  draining: g("the restart finishes", "nothing"),
  best_of_n_orphan: g("never: a best-of-N attempt found without its group (after a restart) is cancelled, never run alone (ADR-0120)", "nothing; the original order runs or ran on its own row"),
  work_kind: g("never by itself: a kind beyond code needs kinds.enabled, Neo's verification and a code lane (ADR-0121)", "turn on kinds.enabled, or cancel the todo and add it again as code work"),
  worker_transition: g("the old session is handed off (a worker note, or Neo's own note after the failure limit)"),
  order_finalization: g("Neo can record the new task in the ledger", "check the ledger if the next retry fails"),
  customer_history: g("you cancel this todo: it does not clear by itself", "cancel it and send it again as a side lane"),
  plan_held: g("you answer the plan card", "approve or drop the plan"),
  plan_version_changed: g("this build was cancelled", "review the current plan and approve its exact version"),
  tool_approval: g("the current run finishes after its approval request is resolved", "check the original approval request in Neo"),
  background_task: g("the background task and the current run finish", "check the project's background work in /list"),
  customer_fence: g("never: the customer fence refused it", "cancel the todo; it cannot run as written"),
  customer_wait: g("the customer lane is free"),
  guard_mismatch: g("never on its own: the guard settings do not match", "cancel and dispatch it again"),
  portfolio_session_open: g("the current project session ends and the portfolio task can start its own order", "let the current session finish"),
  portfolio_stale: g("the changed portfolio assignment is cancelled", "review the task in Workspace before starting more work"),
  ci_session_open: g("the running session ends and a fresh CI order can start", "let the current session finish"),
  goal_stale: g("the expired or changed CI assignment is cancelled", "review the current failure before creating a new assignment"),
  lane_unsupported: g("never: this lane cannot run here", "cancel, or dispatch it without the lane"),
  lane_worktree: g("the side-lane worktree can be made"),
  pr_worktree: g("the PR worktree can be made"),
  replay_worktree: g("the replay worktree can be made"),
  replay_misuse: g("never: a replay cannot run as a todo", "cancel the todo"),
  sandbox_missing: g("bubblewrap and socat are installed, or sandbox.autonomous is off (ADR-0117)", 'install bubblewrap and socat, or set sandbox.autonomous to "off"'),
  not_found: g("never: the folder is gone (the todo fails)", "check the project folder"),
  pr_branch: g("never: the branch moved (the todo fails)", "check the branch"),
  stale_running_no_control: g("Neo clears the stale run"),
  launcher_origin: g("never on its own: the todo came from another launcher", "cancel and dispatch it again"),
  leg_session_open: g("the session open in this project closes (a change-set step is never delivered into one)", "close the project session"),
  main_workspace_unavailable: g("the owned-workspace adapter is back after a restart", "restart Neo"),
  // Main-slot placement (main-slots.ts).
  queue_paused: g("you resume the queue", "/todo resume <project>"),
  writer_conflict: g("the other writer in this folder ends"),
  engine_draining: g("the restart finishes", "nothing"),
  api_cooldown: g("the API cooldown ends", "wait"),
  interactive_reserve: g("the usage window resets", "wait"),
  commit_finish: g("the commit of the last task finishes"),
  unsupported_state: g("never on its own", "cancel and dispatch it again"),
  invalid_facts: g(AUTO),
  fifo_head: g("the todos ahead of it start"),
  exclusive_run: g("the run that holds this project ends (a run cut short by a restart is finalized at boot)"),
  exclusive_drain: g("the runs in this project end"),
  owned_retry_exclusive: g("the owned retry ends"),
  canonical_session: g("the project's session is idle"),
  project_capacity: g("a task in this project ends"),
  host_capacity: g("a task anywhere on this host ends", "wait, or raise lanes.maxDispatchesHost"),
  unsupported_provider: g("never: the worker SDK cannot run a private workspace", "cancel, or switch the SDK"),
  git_unavailable: g("git can be read in the folder", "check the repository"),
  sealed_profile_unavailable: g("the sealed profile is available"),
  local_executor_unavailable: g("the local executor is available"),
  check_image_missing: g("the check image exists", "build the check image"),
  check_image_unavailable: g("the check image can be read"),
  docker_unavailable: g("Docker runs", "start Docker"),
  frozen_checks_unavailable: g("the frozen checks can be read"),
  port_range_unavailable: g("a port range is free"),
  // Workspace claims (queue-main-workspace.ts).
  canonical_open_held: g("the hold ends (pause, reload, limit wait or commit)"),
  canonical_pool_active: g("the project's other run ends"),
  stale_canonical_claim: g(AUTO), stale_host_claim: g(AUTO), stale_host_session: g(AUTO), stale_resume_session: g(AUTO),
  stale_workspace_claim: g(AUTO), workspace_attempt_mismatch: g(AUTO), workspace_placement_changed: g(AUTO),
  // A head todo with no recorded reason at all (the silent-wait alert).
  no_reason: g("unknown: the queue recorded no reason", "tap retry now; if it stays, report it"),
};

/** The guide for a reason; an unknown reason gets the generic one (and a test keeps that list empty). */
export function waitGuide(reason: string): WaitGuide {
  return WAIT_REASONS[reason] ?? g(AUTO);
}
