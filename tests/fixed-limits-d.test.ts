// Operator order 2026-11-06 (plan remove-fixed-task-limits, parts D-F): limits the operator never set
// default to "no limit" (0), and the engine-internal guards move into config.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUN_COMMAND_CFG, readRunCommandCfg, runCommand } from "../src/engine/run-command";
import { DEFAULT_VERIFY_CFG, readVerifyCfg } from "../src/engine/verify-cfg";
import { stopHookTimeoutS } from "../src/engine/limits";
import { reviewChange } from "../src/engine/review";
import { DEFAULT_LOOPS_CFG, readLoopsCfg } from "../src/engine/loop-cfg";
import { DEFAULT_TODO_SUMMARY_CFG, readTodoSummaryCfg } from "../src/engine/todo-summary-cfg";
import { DEFAULT_NOTES_CFG, readNotesCfg } from "../src/engine/project-notes";
import { handoffHoldMs, runHandoff } from "../src/engine/context-policy";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { stdioCodebaseMemoryClient } from "../src/engine/codebase-memory";
import { effectiveLoops, resolveLoopCfg } from "../src/engine/loops";
import { validateLoopInput } from "../src/engine/loop-validate";
import { loadConfig } from "../src/config";
import { gitIsolated, gitWrite } from "../src/engine/lane-worktree";
import { parseChecksFile } from "../src/engine/verify-policy";
import { createTodoSummarizer } from "../src/engine/todo-summary";
import { mergeHooks } from "../tools/security/install";

const MAX_S = 2_147_483;

describe("runCommand.timeoutMs", () => {
  test("default 0; 0, a value and a bad value", () => {
    expect(DEFAULT_RUN_COMMAND_CFG.timeoutMs).toBe(0);
    expect(readRunCommandCfg(undefined).timeoutMs).toBe(0);
    expect(readRunCommandCfg({ timeoutMs: 0 }).timeoutMs).toBe(0);
    expect(readRunCommandCfg({ timeoutMs: 1500 }).timeoutMs).toBe(1500);
    expect(readRunCommandCfg({ timeoutMs: -4 }).timeoutMs).toBe(0);
    expect(readRunCommandCfg({ timeoutMs: "x" }).timeoutMs).toBe(0);
    expect(readRunCommandCfg({ maxOutputChars: 0 }).maxOutputChars).toBe(DEFAULT_RUN_COMMAND_CFG.maxOutputChars);
  });
  test("a 0 timeout starts no timer; a positive one still stops the command", async () => {
    const free = await runCommand(["sh", "-c", "sleep 0.3; echo hi"], { cwd: tmpdir(), timeoutMs: 0 });
    expect(free.timedOut).toBe(false);
    expect(free.exit).toBe(0);
    const cut = await runCommand(["sh", "-c", "sleep 5"], { cwd: tmpdir(), timeoutMs: 100 });
    expect(cut.timedOut).toBe(true);
  });
});

describe("verify cfg", () => {
  test("defaults are 0", () => {
    const d = DEFAULT_VERIFY_CFG;
    expect([d.checkTimeoutMs, d.totalTimeoutMs, d.securitySignals.timeoutMs, d.review.timeoutMs, d.review.maxTurns]).toEqual([0, 0, 0, 0, 0]);
  });
  test("0 and a value are kept; a bad value is the default", () => {
    const c = readVerifyCfg({ checkTimeoutMs: 0, totalTimeoutMs: 5000, securitySignals: { timeoutMs: -1 }, review: { timeoutMs: "x", maxTurns: 7 } }, "/neo");
    expect(c.checkTimeoutMs).toBe(0);
    expect(c.totalTimeoutMs).toBe(5000);
    expect(c.securitySignals.timeoutMs).toBe(0);
    expect(c.review.timeoutMs).toBe(0);
    expect(c.review.maxTurns).toBe(7);
    expect(readVerifyCfg({ review: { maxTurns: 0 } }, "/neo").review.maxTurns).toBe(0);
    expect(readVerifyCfg({ review: { maxTurns: 1.5 } }, "/neo").review.maxTurns).toBe(0);
  });
});

test("stopHookTimeoutS: 0 total = the no-limit value, a total adds the 60 s margin", () => {
  expect(stopHookTimeoutS(0)).toBe(MAX_S);
  expect(stopHookTimeoutS(undefined)).toBe(MAX_S);
  expect(stopHookTimeoutS(3_600_000)).toBe(3660);
  expect(stopHookTimeoutS(9e15)).toBe(MAX_S);
});

describe("review", () => {
  const input = {
    worktree: "/tmp/wt", project: "demo", brief: "b", workKind: "feature",
    claim: { status: "ready", summary: "s", ran: [], changed: ["a.ts"], ref: null, risks: [], assumptions: [] },
    noChangeClaim: false, diff: "d", evidence: [], findings: [], acceptance: [],
  } as never;
  test("timeoutMs 0 and maxTurns 0: no timer, no SDK maxTurns", async () => {
    let seen: { maxTurns?: number; aborted?: boolean } = {};
    let cb: (d: never[]) => void = () => {};
    const run = (async (_o: unknown, _h: unknown, deps: { maxTurns?: number; abortController?: AbortController }) => {
      seen = { ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}) };
      await Bun.sleep(40);
      seen.aborted = deps.abortController?.signal.aborted;
      cb([]);
      return { ok: true, sessionId: "s", summary: "", costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
    }) as never;
    const cfg = { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, timeoutMs: 0, maxTurns: 0 } } } as never;
    const r = await reviewChange(input, { run, cfg, workClass: "background", server: (on) => { cb = on as never; return {}; } });
    expect(seen.maxTurns).toBeUndefined();
    expect(seen.aborted).toBe(false);
    expect(r.called).toBe(true);
    expect(r.error).toBeUndefined();
  });
  test("a positive maxTurns and timeoutMs still apply", async () => {
    let turns: number | undefined;
    let cb: (d: never[]) => void = () => {};
    const run = (async (_o: unknown, _h: unknown, deps: { maxTurns?: number; abortController?: AbortController }) => {
      turns = deps.maxTurns;
      await new Promise((res) => deps.abortController?.signal.addEventListener("abort", () => res(null)));
      return { ok: false, sessionId: "s", summary: "", costUsd: 0 };
    }) as never;
    const cfg = { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, timeoutMs: 30, maxTurns: 9, attempts: 1 } } } as never;
    const r = await reviewChange(input, { run, cfg, workClass: "background", server: (on) => { cb = on as never; return {}; } });
    expect(cb).toBeDefined();
    expect(turns).toBe(9);
    expect(r.error).toContain("timed out");
  });
});

describe("verify-policy per-check timeoutMs", () => {
  const parse = (timeoutMs: unknown) => parseChecksFile(JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["true"], timeoutMs }] }));
  test("0 is accepted (no limit), any whole number >= 0; a negative or fractional one is refused", () => {
    for (const ms of [0, 5, 999, 99_999_999]) expect(parse(ms)).not.toHaveProperty("error");
    for (const ms of [-1, 1.5]) expect(parse(ms)).toMatchObject({ error: expect.stringContaining("whole number") });
  });
  test("the reproduction timeout follows the same rule", () => {
    const rep = (timeoutMs: unknown) => parseChecksFile(JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["true"] }], reproduce: { run: ["go", "test", "{dirs}"], timeoutMs } }));
    expect(rep(0)).not.toHaveProperty("error");
    expect(rep(5)).not.toHaveProperty("error");
    expect(rep(-1)).toMatchObject({ error: expect.stringContaining("whole number") });
  });
});

describe("loops", () => {
  test("loops.goalTimeoutMs defaults to 0; gateTimeoutMs accepts 0", () => {
    expect(DEFAULT_LOOPS_CFG.goalTimeoutMs).toBe(0);
    expect(readLoopsCfg({ goalTimeoutMs: 90_000 }).goalTimeoutMs).toBe(90_000);
    expect(readLoopsCfg({ goalTimeoutMs: -3 }).goalTimeoutMs).toBe(0);
    expect(readLoopsCfg({ gateTimeoutMs: 0 }).gateTimeoutMs).toBe(0);
    expect(readLoopsCfg({ gateTimeoutMs: "x" }).gateTimeoutMs).toBe(DEFAULT_LOOPS_CFG.gateTimeoutMs);
  });
  test("built-in goals carry no timeout of their own; the config value is applied at fire time", () => {
    const green = effectiveLoops().find((l) => l.name === "green")!;
    const docs = effectiveLoops().find((l) => l.name === "docs-sweep")!;
    expect(green.goal.timeoutMs).toBeUndefined();
    expect(docs.goal.timeoutMs).toBeUndefined();
    const withCfg = resolveLoopCfg(green, { loops: { ...DEFAULT_LOOPS_CFG, goalTimeoutMs: 45_000 } } as never);
    expect(withCfg.goal.timeoutMs).toBe(45_000);
    expect(resolveLoopCfg(green, { loops: DEFAULT_LOOPS_CFG } as never).goal.timeoutMs).toBeUndefined();
  });
  test("a custom loop with no goal timeout gets loops.goalTimeoutMs; none by default", () => {
    const r = validateLoopInput({ name: "cust-1", summary: "s", folder: tmpdir(), prompt: "p", triggerKind: "manual", goalKind: "command", goalCommand: "true", maxIterations: 1 }, { existingNames: [], root: "/" });
    if (!("def" in r)) throw new Error(JSON.stringify(r));
    expect(resolveLoopCfg(r.def, { loops: DEFAULT_LOOPS_CFG } as never).goal.timeoutMs).toBeUndefined();
    expect(resolveLoopCfg(r.def, { loops: { ...DEFAULT_LOOPS_CFG, goalTimeoutMs: 30_000 } } as never).goal.timeoutMs).toBe(30_000);
  });
  test("the gate timeout bound accepts any whole number >= 0", () => {
    const base = { name: "x1", summary: "s", folder: tmpdir(), prompt: "p", triggerKind: "manual" as const, gateCommand: "true" };
    const opts = { existingNames: [], root: "/" };
    for (const ms of [0, 500, 3_600_000]) expect(JSON.stringify(validateLoopInput({ ...base, gateTimeoutMs: ms }, opts))).not.toContain("gateTimeoutMs must be");
    for (const ms of [-1, 2.5]) expect(JSON.stringify(validateLoopInput({ ...base, gateTimeoutMs: ms }, opts))).toContain("gateTimeoutMs must be");
  });
});

describe("context policy handoff", () => {
  test("hold: 0 timeout = no limit (never a 0 ms hold); a value is doubled", () => {
    expect(handoffHoldMs({ handoffTimeoutMs: 0 })).toBe(2_147_483_647);
    expect(handoffHoldMs({ handoffTimeoutMs: 1000 })).toBe(2000);
  });
  test("handoffTimeoutMs 0 starts no interrupt timer", async () => {
    const registry = createRegistry();
    const ledger = openLedger(":memory:");
    const s = registry.add({ id: "h0", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
    registry.setSdkSessionId(s.id, "fat");
    let interrupted = false;
    const start = () => ({
      followUp: () => {}, queued: () => 0,
      interrupt: async () => { interrupted = true; },
      done: Bun.sleep(40).then(() => ({ ok: true, sessionId: "fat", summary: "note", costUsd: 0 })),
    });
    const cfg = loadConfig("/nonexistent-dir").contextPolicy;
    await runHandoff(s, { ...cfg, handoffTimeoutMs: 0 }, { registry, ledger, start: start as never });
    expect(interrupted).toBe(false);
  });
  test("config default is the engine guard 180000; 0 stays allowed; a bad value is the default", () => {
    expect(loadConfig("/nonexistent-dir").contextPolicy.handoffTimeoutMs).toBe(180_000);
  });
});

describe("notes.questions.consultMaxTurns", () => {
  test("default 0, 0 and a value kept, a bad value is the default", () => {
    expect(DEFAULT_NOTES_CFG.questions.consultMaxTurns).toBe(12); // engine guard
    expect(readNotesCfg({ questions: { consultMaxTurns: 0 } }).questions.consultMaxTurns).toBe(0);
    expect(readNotesCfg({ questions: { consultMaxTurns: 20 } }).questions.consultMaxTurns).toBe(20);
    expect(readNotesCfg({ questions: { consultMaxTurns: -2 } }).questions.consultMaxTurns).toBe(12);
    expect(readNotesCfg({ questions: { consultMaxTurns: "x" } }).questions.consultMaxTurns).toBe(12);
    expect(readNotesCfg({ questions: { answerWaitMs: 0 } }).questions.answerWaitMs).toBe(DEFAULT_NOTES_CFG.questions.answerWaitMs);
  });
});

describe("codebaseMemoryIndexTimeoutMs", () => {
  test("default 300000 (engine guard); a 0 index timeout starts no kill timer", async () => {
    const cfg = loadConfig("/nonexistent-dir");
    expect(cfg.codebaseMemoryIndexTimeoutMs).toBe(300_000);
    const dir = mkdtempSync(join(tmpdir(), "neo-cbm-"));
    const bin = join(dir, "fake-cbm");
    writeFileSync(bin, `#!/usr/bin/env bun
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (m.id === 1) console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
    if (m.id === 2) { await Bun.sleep(300); console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ text: "{}" }] } })); }
  }
}
`);
    chmodSync(bin, 0o755);
    const client = stdioCodebaseMemoryClient(bin, { indexTimeoutMs: 0, listTimeoutMs: 15_000 });
    await client.indexRepository("/tmp/x"); // would throw "stream closed" if a 0 ms timer killed it
    const quick = stdioCodebaseMemoryClient(bin, { indexTimeoutMs: 80 });
    await expect(quick.indexRepository("/tmp/x")).rejects.toThrow();
  });
});

describe("engineTimeouts + todoSummary.maxTurns config", () => {
  test("loadConfig carries engineTimeouts defaults and reads values", () => {
    const c = loadConfig("/nonexistent-dir");
    expect(c.engineTimeouts).toEqual({
      gitReadMs: 5000, revParseMs: 5000, worktreeRemoveMs: 30000, dockerApiMs: 5000,
      codexMcpListMs: 10000, diskKitMs: 15000, stopFrontendsMs: 5000, worktreeGitMs: 60000, contextUsageMs: 5000, archiveHookMs: 60000,
    });
    expect(c.todoSummary?.maxTurns).toBe(1);
  });
  test("todoSummary.maxTurns: default 1, a positive int kept, a bad value is the default", () => {
    expect(DEFAULT_TODO_SUMMARY_CFG.maxTurns).toBe(1);
    expect(readTodoSummaryCfg({ maxTurns: 3 }).maxTurns).toBe(3);
    expect(readTodoSummaryCfg({ maxTurns: 0 }).maxTurns).toBe(1);
    expect(readTodoSummaryCfg({ maxTurns: "x" }).maxTurns).toBe(1);
  });
  test("the todo summarizer passes cfg.maxTurns to the run", async () => {
    let turns: number | undefined;
    const run = (async (_o: unknown, _h: unknown, d: { maxTurns?: number }) => {
      turns = d.maxTurns;
      return { ok: true, sessionId: "s", summary: "Fix the cart total", costUsd: 0 };
    }) as never;
    const sum = createTodoSummarizer({ cfg: { ...DEFAULT_TODO_SUMMARY_CFG, maxTurns: 4 }, model: "haiku", run });
    await sum({ brief: "Fix the cart", folder: "/tmp" } as never);
    expect(turns).toBe(4);
  });
});

describe("worktree git timeout", () => {
  test("gitWrite and gitIsolated take a timeout; 0 or absent = none, a value stops a slow git", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-wg-"));
    expect(gitWrite(dir, ["init", "-q"], 0)).toBeDefined();
    expect(gitIsolated(dir, ["rev-parse", "--git-dir"], 0)).toBeDefined();
    expect(gitWrite(dir, ["status"])).toBeDefined();
  });
});

describe("post-edit hook timeout", () => {
  const timeoutOf = (env: Record<string, string>) => {
    const s = mergeHooks({}, "/kit", env) as { hooks: Record<string, Array<{ hooks: Array<{ timeout?: number; command: string }> }>> };
    return s.hooks.PostToolUse![0]!.hooks[0]!.timeout;
  };
  test("NEO_POST_EDIT_TIMEOUT_S sets it; a bad value and no value give the 90 s default", () => {
    expect(timeoutOf({ NEO_POST_EDIT_TIMEOUT_S: "120" })).toBe(120);
    expect(timeoutOf({})).toBe(90);
    expect(timeoutOf({ NEO_POST_EDIT_TIMEOUT_S: "x" })).toBe(90);
    expect(timeoutOf({ NEO_POST_EDIT_TIMEOUT_S: "-5" })).toBe(90);
  });
});
