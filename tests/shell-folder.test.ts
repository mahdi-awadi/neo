import { expect, test } from "bun:test";
import { createShellFolderLog, shellFolderOf, SHELL_FOLDER_LOG_MAX } from "../src/engine/shell-folder";

test("SF.1 shellFolderOf takes an absolute path only, normalized", () => {
  expect(shellFolderOf("/home/gold/ui")).toBe("/home/gold/ui");
  expect(shellFolderOf("/home/gold/ui/")).toBe("/home/gold/ui");
  expect(shellFolderOf("/")).toBe("/");
  expect(shellFolderOf("/home/gold/../gold/./ui")).toBe("/home/gold/ui");
  for (const bad of [undefined, null, "", "ui", "./ui", 42, {}]) expect(shellFolderOf(bad)).toBeUndefined();
});

test("SF.2 the log notes by tool-use id, stays bounded, drops on result, never throws", () => {
  const log = createShellFolderLog({ max: 2 });
  expect(log.note("a", "/p/ui")).toBe("/p/ui");
  expect(log.of("a")).toBe("/p/ui");
  expect(log.of("zz")).toBeUndefined();
  expect(log.of(undefined)).toBeUndefined();
  expect(log.note("b", "relative")).toBeUndefined();
  log.note("c", "/c");
  log.note("d", "/d");
  expect(log.of("a")).toBeUndefined(); // the bound evicted the oldest
  log.drop("c");
  expect(log.of("c")).toBeUndefined();
  expect(() => log.note(undefined, "/x")).not.toThrow();
  expect(() => log.drop(undefined)).not.toThrow();
});

test("SF.2b a re-noted id becomes the newest; the default bound is 256", () => {
  expect(SHELL_FOLDER_LOG_MAX).toBe(256);
  const log = createShellFolderLog({ max: 2 });
  log.note("a", "/a");
  log.note("b", "/b");
  log.note("a", "/a2"); // a is newest now
  log.note("c", "/c"); // evicts b
  expect(log.of("a")).toBe("/a2");
  expect(log.of("b")).toBeUndefined();
  const big = createShellFolderLog();
  for (let i = 0; i < 1000; i++) big.note(`id${i}`, "/p");
  expect(big.of("id0")).toBeUndefined();
  expect(big.of("id999")).toBe("/p");
});

test("SF.2c a subagent's call is noted too (probe S3: its cwd is its shell's folder)", () => {
  const log = createShellFolderLog();
  expect(log.note("s1", "/p/ui", "agent-1")).toBe("/p/ui");
  expect(log.of("s1", "agent-1")).toBe("/p/ui");
});

test("SF.2d an id nothing noted gives no folder, whatever the agent (probe S4: ids match, no fallback)", () => {
  const log = createShellFolderLog();
  log.note("h1", "/p/ui");
  expect(log.of("other")).toBeUndefined();
  expect(log.of("other", "agent-1")).toBeUndefined();
});

test("SF.2e a bad max falls back to the default; a throwing id cannot escape", () => {
  const log = createShellFolderLog({ max: 0 });
  log.note("a", "/a");
  expect(log.of("a")).toBe("/a");
  expect(() => log.note({ toString() { throw new Error("x"); } } as never, "/x")).not.toThrow();
});

test("SF.2b note without a tool-use id records nothing and returns undefined (the hook and canUseTool must agree)", () => {
  const log = createShellFolderLog();
  expect(log.note(undefined, "/p/ui")).toBeUndefined();
  expect(log.note("", "/p/ui")).toBeUndefined();
  expect(log.note("a", "/p/ui")).toBe("/p/ui");
});
