// Why a queued todo waits (bug 2026-11-12). A refused start used to leave no trace: the queue retried on
// every tick, but the operator and the chief of staff saw only "queued — waits (worker_transition)". The
// queue now records the reason in plain words (naming the dirty files) in the ledger's meta table, one
// row per waiting todo, so `todo list`, `sessions`, the dispatch reply and the long-wait alert all read
// the same fact. The row is a note, never authority: the next check re-reads the tree and decides.
import type { Ledger } from "./ledger";

export interface TodoWait {
  /** The refusal code (`worker_transition`, `preparing`, …). */
  reason: string;
  /** One plain sentence for the operator: what blocks the start and what to do. */
  text: string;
  /** When the todo first started waiting (kept while the reason changes). */
  since: number;
  /** When this text was last written. */
  at: number;
}

type WaitLedger = Pick<Ledger, "getMeta" | "setMeta" | "deleteMeta">;
const key = (id: number): string => `todo-wait:${id}`;
const TEXT_MAX = 400;
const FILES_SHOWN = 5;

export function readTodoWait(ledger: Pick<Ledger, "getMeta">, id: number): TodoWait | undefined {
  const v = ledger.getMeta(key(id))?.value as Partial<TodoWait> | undefined;
  if (!v || typeof v.reason !== "string" || typeof v.text !== "string" || typeof v.since !== "number") return undefined;
  return { reason: v.reason, text: v.text, since: v.since, at: typeof v.at === "number" ? v.at : v.since };
}

/** Record that `id` waits. Writes only when the reason or text changed, so a tick that finds the same
 *  block costs nothing; `since` always keeps its first value. Returns the row and whether it changed. */
export function noteTodoWait(ledger: WaitLedger, id: number, reason: string, text: string, now: number): { wait: TodoWait; changed: boolean } {
  const old = readTodoWait(ledger, id);
  const clipped = text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
  if (old && old.reason === reason && old.text === clipped) return { wait: old, changed: false };
  const wait: TodoWait = { reason, text: clipped, since: old?.since ?? now, at: now };
  ledger.setMeta(key(id), wait, now);
  return { wait, changed: true };
}

export function clearTodoWait(ledger: Pick<Ledger, "deleteMeta">, id: number): void {
  ledger.deleteMeta(key(id));
}

/** The dirty files as one short list: the first few, then how many more. */
export function filesList(files: readonly string[]): string {
  return files.slice(0, FILES_SHOWN).join(", ") + (files.length > FILES_SHOWN ? ` (+${files.length - FILES_SHOWN} more)` : "");
}

/** Why a worker transition cannot start yet, in plain words, with what the operator must do. `dirty` is
 *  the folder's uncommitted files, or undefined when git could not be read. */
export function transitionWaitText(reason: "active" | "unsafe" | "legacy-context", folder: string, dirty: readonly string[] | undefined): string {
  if (reason === "unsafe") {
    return dirty === undefined
      ? `Not started: git could not be read in ${folder}, and the project's earlier large session must be handed off to a smaller worker first, which needs a clean tree. It starts by itself once git can be read.`
      : `Not started: ${folder} has uncommitted changes (${filesList(dirty)}). The project's earlier large session must be handed off to a smaller worker first, and that needs a clean tree. Commit or clean these files; it then starts by itself.`;
  }
  if (reason === "active") return "Not started: the project's session is still working, so its worker cannot be switched yet. It starts by itself when that session is idle.";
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
