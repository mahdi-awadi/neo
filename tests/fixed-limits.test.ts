// Operator order 2026-11-06 (plan remove-fixed-task-limits, parts A-C): no fixed limit the operator did not set.
// Namespace imports, so each test fails on its own when an export is missing.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import * as workerEnv from "../src/engine/worker-env";
import { runConfig, startOrder, type RunHandlers, type RunResult } from "../src/engine/session-runner";
import { briefForSize, dispatchToProject, livenessCheckMs, type DispatchDeps } from "../src/engine/dispatch";
import { createConsultRunner } from "../src/engine/consult";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { ProcFs } from "../src/engine/proc-tree";
import { createToolCalls } from "../src/engine/tool-calls";
import type { Order } from "../src/types";

const MAX = 2_147_483_647;

// ---- A: config + worker env ----
test("config: dispatchStallMs defaults to 0 (off) and workerShell to no limit", () => {
  const c = config.loadConfig("/nonexistent-dir");
  expect(c.dispatchStallMs).toBe(0);
  expect(c.workerShell).toEqual({ defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 0 });
  // the customer/ingress path keeps the CLI's stock bounds and a 5 min stall bound (not the operator's choice)
  expect(c.ingress).toEqual({ workerShell: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000, bgWaitCeilingMs: 600_000 }, stallMs: 300_000 });
});

test("config: workerShell reads values and ignores bad ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-ws-"));
  Bun.write(join(dir, "config.json"), JSON.stringify({ workerShell: { defaultTimeoutMs: 5000, maxTimeoutMs: -3 } }));
  return Bun.sleep(20).then(() => {
    const c = config.loadConfig(dir);
    expect(c.workerShell.defaultTimeoutMs).toBe(5000);
    expect(c.workerShell.maxTimeoutMs).toBe(0);
  });
});

test("shellTimeoutEnv: 0 = the largest timer delay, a value is kept, an over-max value is clamped", () => {
  const f = workerEnv.shellTimeoutEnv;
  expect(f({ defaultTimeoutMs: 0, maxTimeoutMs: 0 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
  expect(f({ defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: "120000", BASH_MAX_TIMEOUT_MS: "600000", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
  expect(f({ defaultTimeoutMs: MAX + 1000, maxTimeoutMs: 9e15 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
  expect(f()).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
});

test("shellTimeoutEnv: bgWaitCeilingMs 0 = wait indefinitely (env \"0\"), a value is kept, junk is 0", () => {
  const f = workerEnv.shellTimeoutEnv;
  expect(f().CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
  expect(f({ defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 600_000 }).CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("600000");
  expect(f({ defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 9e15 }).CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe(String(MAX));
  expect(f({ defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: -5 }).CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
});

test("the SDK options env carries both BASH_* vars by default, and the scrub keeps them", () => {
  const scrub = { engineKeys: new Set(["BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "TELEGRAM_TOKEN"]), relayKeys: new Set<string>(), inherit: new Set<string>(), mode: "strip" as const };
  const c = runConfig({ env: { NEO_WORKER: "1", BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX), TELEGRAM_TOKEN: "x" }, envScrub: scrub } as never) as { env: Record<string, string> };
  expect(c.env.BASH_DEFAULT_TIMEOUT_MS).toBe(String(MAX));
  expect(c.env.BASH_MAX_TIMEOUT_MS).toBe(String(MAX));
  expect(c.env.TELEGRAM_TOKEN).toBeUndefined();
});

test("the scrub keeps the bg wait ceiling env", () => {
  const scrub = { engineKeys: new Set(["CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS"]), relayKeys: new Set<string>(), inherit: new Set<string>(), mode: "strip" as const };
  const c = runConfig({ env: { NEO_WORKER: "1", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" }, envScrub: scrub } as never) as { env: Record<string, string> };
  expect(c.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
});

test("a worker started with no env still gets both BASH_* vars (resolvedRunDeps)", async () => {
  let seen: Record<string, string> | undefined;
  const query = (args: { options: { env?: Record<string, string> } }) => {
    seen = args.options.env;
    return (async function* () { yield { type: "result", subtype: "success", result: "ok", session_id: "s", total_cost_usd: 0, is_error: false }; })();
  };
  const order: Order = { id: "o", source: "operator", text: "t", projectFolder: "/tmp" } as never;
  const h = startOrder(order, {} as RunHandlers, { query: query as never, env: {}, workerShell: { defaultTimeoutMs: 0, maxTimeoutMs: 700_000 } } as never);
  await h.done;
  expect(seen?.BASH_DEFAULT_TIMEOUT_MS).toBe(String(MAX));
  expect(seen?.BASH_MAX_TIMEOUT_MS).toBe("700000");
  expect(seen?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
});

// ---- B: dispatch stall ----
function makeDeps() {
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny",
  };
  return d;
}
function root() {
  const r = mkdtempSync(join(tmpdir(), "neo-fl-"));
  mkdirSync(join(r, "eticket-v3"));
  return r;
}
/** A worker that goes silent after init; `running` is what its tool-call tracker reports. */
function silentStart(running: () => unknown[], state: { interrupted: boolean }, liveBackground?: () => unknown[]) {
  return () => {
    let resolve!: (r: RunResult) => void;
    const done = new Promise<RunResult>((r) => (resolve = r));
    return {
      followUp: () => {}, queued: () => 0, active: () => false, close() {}, done,
      interrupt: async () => { state.interrupted = true; resolve({ ok: false, sessionId: "s", summary: "interrupted", costUsd: 0 }); },
      tools: { running, liveBackground },
    };
  };
}
const fakeFs = (marked: boolean): ProcFs => ({
  list: () => (marked ? [42] : []), environ: () => (marked ? "NEO_TOOL_USE_ID=tu1\0" : undefined), cmdline: () => (marked ? ["bash", "-c", "export NEO_TOOL_USE_ID=tu1; git push"] : undefined),
  ppid: () => 1, cwd: () => "/tmp",
});

test("dispatch: with the default config a long silence is not aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchProgressMs: 0, dispatchGraceMs: 5 };
  const p = dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => [], state) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(false);
  void p;
});

test("dispatch: stall on + a command with a live marked process is not aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(true) };
  const calls = [{ toolUseId: "tu1", tool: "Bash", summary: "git push", since: 0 }];
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => calls, state) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(false);
});

/** The real tracker, fed real-shaped SDK messages: a `run_in_background` call. */
function backgroundTracker(ended: boolean) {
  const tc = createToolCalls(() => 0);
  tc.onToolUse("tu1", "Bash", { command: "sleep 900", run_in_background: true });
  tc.onTask({ subtype: "task_started", task_id: "bx1", tool_use_id: "tu1" });
  tc.onToolResult("tu1", "Command running in background with ID: bx1. Output is being written to: /tmp/claude-0/x/tasks/bx1.output. If it is still running");
  if (ended) tc.onTask({ subtype: "task_notification", task_id: "bx1", tool_use_id: "tu1", status: "completed", output_file: "/tmp/claude-0/x/tasks/bx1.output" });
  return tc;
}

test("dispatch: stall on + a live background task (the call already returned) is not aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const tc = backgroundTracker(false);
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(tc.running, state, tc.liveBackground) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(false);
});

test("dispatch: stall on + the background task ended and the run is silent -> aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const tc = backgroundTracker(true);
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(tc.running, state, tc.liveBackground) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(true);
});

test("dispatch: stall on + a foreground call with a task id whose process is gone and silent -> aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const tc = createToolCalls(() => 0);
  tc.onToolUse("tu1", "Bash", { command: "git push" });
  tc.onTask({ subtype: "task_started", task_id: "fg1", tool_use_id: "tu1" });
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(tc.running, state, tc.liveBackground) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(true);
});

test("dispatch: stall on + the command is gone and the run is silent -> aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const calls = [{ toolUseId: "tu1", tool: "Bash", summary: "git push", since: 0 }];
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => calls, state) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(true);
});

test("dispatch: stall and digest off, a reload drain is still noticed within the drain window (tick follows drainWindowMs)", async () => {
  const state = { interrupted: false };
  let polls = 0;
  const d = { ...makeDeps(), dispatchStallMs: 0, dispatchProgressMs: 0, drainWindowMs: 80, lifecycle: { draining: () => (polls++, false) } };
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => [], state) as never, root: root() });
  await Bun.sleep(250);
  expect(polls).toBeGreaterThanOrEqual(4);
  expect(livenessCheckMs({ stallMs: 0, progressMs: 0, drainWindowMs: 80, lifecycle: true })).toBe(20);
  expect(livenessCheckMs({ stallMs: 0, progressMs: 0, lifecycle: false })).toBe(0);
  expect(livenessCheckMs({ stallMs: 400, progressMs: 0, drainWindowMs: 1000, lifecycle: true })).toBe(100);
  expect(livenessCheckMs({ stallMs: 4000, progressMs: 0, drainWindowMs: 1000, lifecycle: true })).toBe(250);
});

// ---- B: consult ----
test("consult: dispatchStallMs 0 has no stall bound", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-fl-consult-"));
  const c = config.loadConfig(mkdtempSync(join(tmpdir(), "neo-fl-cfg-")));
  const cfg = { ...c, dispatchStallMs: 0, providers: { ownWork: "subscription", customerWork: "gemini" } as never, memory: { ...c.memory, scopes: [folder] } };
  const run = (_o: Order, _h: RunHandlers): Promise<RunResult> =>
    new Promise((resolve) => setTimeout(() => resolve({ ok: true, sessionId: "s", summary: "late", costUsd: 0 }), 300));
  const out = await createConsultRunner({ runOrder: run, cfg, ledger: openLedger(":memory:") })({ folder, prompt: "P", workClass: "interactive" });
  expect(out).toEqual({ ok: true, answer: "late" });
});

// ---- C: preamble ----
const HEAD_LEN = { quick: 4027, standard: 5706, big: 6056 } as const;
for (const size of ["quick", "standard", "big"] as const) {
  test(`preamble ${size}: abort sentence gone, run_in_background rule present, not longer than HEAD`, () => {
    const b = briefForSize(size, "");
    expect(b).not.toContain("ABORTS a run after");
    expect(b).not.toContain("~5 min");
    expect(b).toContain("run_in_background");
    expect(b).toContain("Never pass `timeout` to a shell call");
    expect(b).not.toContain("is cut off");
    expect(b.length).toBeLessThanOrEqual(HEAD_LEN[size]);
  });
}

test("config: dispatchStallMs is a whole number of ms >= 0, capped at the largest timer delay; bad = off", () => {
  const read = (v: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "neo-stall-"));
    Bun.write(join(dir, "config.json"), JSON.stringify({ dispatchStallMs: v }));
    return Bun.sleep(20).then(() => config.loadConfig(dir).dispatchStallMs);
  };
  return Promise.all([read(9e15), read(-5), read("x"), read(120_000)]).then((r) => expect(r).toEqual([2_147_483_647, 0, 0, 120_000]));
});

test("consult: a huge dispatchStallMs is capped by config, not an instant stall", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-fl-consult2-"));
  const dir = mkdtempSync(join(tmpdir(), "neo-fl-cfg2-"));
  await Bun.write(join(dir, "config.json"), JSON.stringify({ dispatchStallMs: 9e15 }));
  const c = config.loadConfig(dir);
  const cfg = { ...c, providers: { ownWork: "subscription", customerWork: "gemini" } as never, memory: { ...c.memory, scopes: [folder] } };
  const run = (_o: Order, _h: RunHandlers): Promise<RunResult> =>
    new Promise((resolve) => setTimeout(() => resolve({ ok: true, sessionId: "s", summary: "late", costUsd: 0 }), 100));
  const out = await createConsultRunner({ runOrder: run, cfg, ledger: openLedger(":memory:") })({ folder, prompt: "P", workClass: "interactive" });
  expect(out).toEqual({ ok: true, answer: "late" });
});
