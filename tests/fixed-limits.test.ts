// Operator order 2026-11-06 (plan remove-fixed-task-limits, parts A-C): no fixed limit the operator did not set.
// Namespace imports, so each test fails on its own when an export is missing.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import * as workerEnv from "../src/engine/worker-env";
import { runConfig, startOrder, type RunHandlers, type RunResult } from "../src/engine/session-runner";
import { briefForSize, dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createConsultRunner } from "../src/engine/consult";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { ProcFs } from "../src/engine/proc-tree";
import type { Order } from "../src/types";

const MAX = 2_147_483_647;

// ---- A: config + worker env ----
test("config: dispatchStallMs defaults to 0 (off) and workerShell to no limit", () => {
  const c = config.loadConfig("/nonexistent-dir");
  expect(c.dispatchStallMs).toBe(0);
  expect(c.workerShell).toEqual({ defaultTimeoutMs: 0, maxTimeoutMs: 0 });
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
  expect(f({ defaultTimeoutMs: 0, maxTimeoutMs: 0 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX) });
  expect(f({ defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: "120000", BASH_MAX_TIMEOUT_MS: "600000" });
  expect(f({ defaultTimeoutMs: MAX + 1000, maxTimeoutMs: 9e15 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX) });
  expect(f()).toEqual({ BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX) });
});

test("the SDK options env carries both BASH_* vars by default, and the scrub keeps them", () => {
  const scrub = { engineKeys: new Set(["BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "TELEGRAM_TOKEN"]), relayKeys: new Set<string>(), inherit: new Set<string>(), mode: "strip" as const };
  const c = runConfig({ env: { NEO_WORKER: "1", BASH_DEFAULT_TIMEOUT_MS: String(MAX), BASH_MAX_TIMEOUT_MS: String(MAX), TELEGRAM_TOKEN: "x" }, envScrub: scrub } as never) as { env: Record<string, string> };
  expect(c.env.BASH_DEFAULT_TIMEOUT_MS).toBe(String(MAX));
  expect(c.env.BASH_MAX_TIMEOUT_MS).toBe(String(MAX));
  expect(c.env.TELEGRAM_TOKEN).toBeUndefined();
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
function silentStart(running: () => unknown[], state: { interrupted: boolean }) {
  return () => {
    let resolve!: (r: RunResult) => void;
    const done = new Promise<RunResult>((r) => (resolve = r));
    return {
      followUp: () => {}, queued: () => 0, active: () => false, close() {}, done,
      interrupt: async () => { state.interrupted = true; resolve({ ok: false, sessionId: "s", summary: "interrupted", costUsd: 0 }); },
      tools: { running },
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

test("dispatch: stall on + a backgrounded task is not aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const calls = [{ toolUseId: "tu1", tool: "Bash", summary: "sleep", since: 0, taskId: "task-1" }];
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => calls, state) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(false);
});

test("dispatch: stall on + the command is gone and the run is silent -> aborted", async () => {
  const state = { interrupted: false };
  const d = { ...makeDeps(), dispatchStallMs: 20, dispatchGraceMs: 5, dispatchProgressMs: 0, procFs: fakeFs(false) };
  const calls = [{ toolUseId: "tu1", tool: "Bash", summary: "git push", since: 0 }];
  void dispatchToProject("eticket-v3", "t", d, 1, { start: silentStart(() => calls, state) as never, root: root() });
  await Bun.sleep(250);
  expect(state.interrupted).toBe(true);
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
const HEAD_LEN = { quick: 4036, standard: 5709, big: 6059 } as const;
for (const size of ["quick", "standard", "big"] as const) {
  test(`preamble ${size}: abort sentence gone, run_in_background rule present, not longer than HEAD`, () => {
    const b = briefForSize(size, "");
    expect(b).not.toContain("ABORTS a run after");
    expect(b).not.toContain("~5 min");
    expect(b).toContain("run_in_background");
    expect(b.length).toBeLessThanOrEqual(HEAD_LEN[size]);
  });
}
