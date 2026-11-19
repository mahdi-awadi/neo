// P0 T11 (ADR-0113 §5 0.6, A11): the optional PreToolUse hook that refuses a fork above a context limit in a direct session.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideDirectGuard, runDirectGuard } from "../tools/usage/direct-guard";
import { readUsageCfg } from "../src/engine/usage-cfg";

const on = readUsageCfg({ directGuard: { enabled: true, forkContextTokens: 200_000 } }).directGuard;
const off = readUsageCfg({}).directGuard;
const fork = { tool_name: "Agent", tool_input: { subagent_type: "fork", prompt: "SECRET-PROMPT" }, transcript_path: "/x" };
const temps: string[] = [];
afterEach(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true }); });

test("knob off: no output", () => {
  expect(decideDirectGuard({ env: {}, cfg: off, hook: fork, contextTokens: () => 900_000 })).toEqual({});
});
test("NEO_WORKER=1: no output with the knob on", () => {
  expect(decideDirectGuard({ env: { NEO_WORKER: "1" }, cfg: on, hook: fork, contextTokens: () => 900_000 })).toEqual({});
});
test("CLAUDE_CODE_ENTRYPOINT sdk-ts: no output", () => {
  expect(decideDirectGuard({ env: { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }, cfg: on, hook: fork, contextTokens: () => 900_000 })).toEqual({});
});
test("fork above the limit: deny JSON that names the limit", () => {
  const r = decideDirectGuard({ env: { CLAUDE_CODE_ENTRYPOINT: "cli" }, cfg: on, hook: fork, contextTokens: () => 250_000 });
  expect(r.deny).toContain("200000");
  expect(r.deny).toContain("brief");
  expect(r.deny).not.toContain("SECRET-PROMPT");
  // Task is the older name of the same tool; an unset entry point counts as direct.
  expect(decideDirectGuard({ env: {}, cfg: on, hook: { ...fork, tool_name: "Task" }, contextTokens: () => 200_000 }).deny).toBeDefined();
});
test("fork below the limit: no output", () => {
  expect(decideDirectGuard({ env: {}, cfg: on, hook: fork, contextTokens: () => 199_999 })).toEqual({});
  expect(decideDirectGuard({ env: {}, cfg: on, hook: fork, contextTokens: () => undefined })).toEqual({});
});
test("Explore helper: no output", () => {
  const h = { ...fork, tool_input: { subagent_type: "Explore" } };
  expect(decideDirectGuard({ env: {}, cfg: on, hook: h, contextTokens: () => 900_000 })).toEqual({});
  expect(decideDirectGuard({ env: {}, cfg: on, hook: { ...fork, tool_name: "Bash" }, contextTokens: () => 900_000 })).toEqual({});
});

function rig(lines: unknown[], enabled = true): { config: string; transcript: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-guard-"));
  temps.push(dir);
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ usage: { directGuard: { enabled, forkContextTokens: 200_000 } } }));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { config, transcript };
}
const resp = (id: string, input: number, extra: Record<string, unknown> = {}) => ({
  type: "assistant", timestamp: "2026-11-12T10:00:00Z", entrypoint: "cli", sessionId: "s", cwd: "/x", isSidechain: false,
  message: { id, model: "m", content: [{ type: "text", text: "SECRET-REPLY-TEXT" }], usage: { input_tokens: 10, cache_read_input_tokens: input, output_tokens: 5 } }, ...extra,
});

test("the main entry reads the transcript tail: deny above the limit, counters only", () => {
  const r = rig([resp("m1", 100), resp("m2", 300_000), resp("side", 900_000, { isSidechain: true })]);
  const out = runDirectGuard(JSON.stringify({ ...fork, transcript_path: r.transcript }), { env: { CLAUDE_CODE_ENTRYPOINT: "cli" }, config: r.config });
  expect(out.code).toBe(0);
  const j = JSON.parse(out.stdout);
  expect(j.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  expect(out.stdout).not.toContain("SECRET");
});
test("main entry: the newest main-thread response below the limit gives no output", () => {
  const r = rig([resp("m1", 300_000), resp("m2", 1000)]);
  expect(runDirectGuard(JSON.stringify({ ...fork, transcript_path: r.transcript }), { env: {}, config: r.config })).toEqual({ code: 0, stdout: "" });
});
test("garbage stdin: exit 0 and no output", () => {
  const r = rig([]);
  for (const bad of ["", "not json", "[]", "null", '{"tool_name":5}']) expect(runDirectGuard(bad, { env: {}, config: r.config })).toEqual({ code: 0, stdout: "" });
});
test("missing transcript or config: no output", () => {
  const r = rig([], true);
  expect(runDirectGuard(JSON.stringify({ ...fork, transcript_path: "/nope/x.jsonl" }), { env: {}, config: r.config })).toEqual({ code: 0, stdout: "" });
  expect(runDirectGuard(JSON.stringify(fork), { env: {}, config: "/nope/config.json" })).toEqual({ code: 0, stdout: "" });
});
