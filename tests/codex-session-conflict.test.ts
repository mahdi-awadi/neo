import { expect, test } from "bun:test";
import { conflictPausedTodo, isCodexWriterConflict } from "../src/engine/codex-session-conflict";

test("only a thread active-writer error is an ownership conflict, not generic -32600", () => {
  for (const message of [
    "thread-store conflict: thread abc-123 already has an active writer",
    "Error: thread/resume: thread abc-123 already has an active writer (code -32600)",
    "THREAD abc-123 ALREADY HAS AN ACTIVE WRITER",
    "thread\nabc-123\nalready has an active writer",
  ]) expect(isCodexWriterConflict(message)).toBe(true);
  for (const message of [
    "invalid parameters (code -32600)", "thread abc-123 not found", "another active writer for a file",
    "thread abc-123 already has no active writer", "rate limit 429", "",
  ]) expect(isCodexWriterConflict(message)).toBe(false);
});

test("only an exact owned pause marker identifies a recovery todo", () => {
  expect(conflictPausedTodo("session writer conflict on todo #42")).toBe(42);
  for (const reason of [undefined, "paused by request", "session writer conflict on todo #0",
    "session writer conflict on todo #42 extra", "session writer conflict on todo #9007199254740992"]) {
    expect(conflictPausedTodo(reason)).toBeUndefined();
  }
});
