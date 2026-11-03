// Ownership failures are not API outages or missing threads (ADR-0082). Pure, no SDK/store I/O.
export const SESSION_CONFLICT_FAILURE = "session_conflict";

export function isCodexWriterConflict(message: string): boolean {
  return /\bthread\s+[\w-]+\s+already has an active writer\b/i.test(message);
}

/** Durable pause identity in the existing queue store, scoped to the exact failed todo. */
export function writerConflictPause(todoId: number): string {
  return `session writer conflict on todo #${todoId}`;
}

export function conflictPausedTodo(reason: string | undefined): number | undefined {
  const match = /^session writer conflict on todo #([1-9]\d*)$/.exec(reason ?? "");
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) ? id : undefined;
}
