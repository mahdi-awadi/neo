// eticket-v3 #1850 (3 Dec 2026): the worker's last turn ended ok with nothing running, then a reload drain
// started before the run closed. The finished task was re-queued as "reload" and set to run again. A
// reload cuts only work still in progress.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dispatchToProject, type DispatchDeps, type TodoEnd } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "neo-drf-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return root;
}
function makeDeps(draining: { on: boolean }): DispatchDeps {
  return {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    lifecycle: { draining: () => draining.on },
  };
}
function drivenStart(running: () => number = () => 0) {
  const ctl: { h?: RunHandlers; resolve?: (r: RunResult) => void } = {};
  const start = (_o: Order, h: RunHandlers) => {
    ctl.h = h;
    return {
      followUp: () => {},
      queued: () => 0,
      active: () => true,
      interrupt: async () => {},
      close: () => {},
      closed: () => false,
      tools: { provider: "claude", running: () => Array.from({ length: running() }, () => ({ toolUseId: "x", tool: "Bash", summary: "", since: 0 })), background: async () => ({ ok: false }), stop: async () => ({ ok: false }), liveTasks: () => 0 },
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const done: RunResult = { ok: true, sessionId: "s1", summary: "complete and committed", costUsd: 0 };

test("a turn that ended ok with nothing running before the drain is a finished task, not a reload cut", async () => {
  const root = project();
  const draining = { on: false };
  const ends: TodoEnd[] = [];
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", makeDeps(draining), 1, { start: start as never, root, hooks: { onEnd: (e) => void ends.push(e) } });
  await settle();
  ctl.h!.onTurnComplete!(done); // the final report; the CLI's idle did not close the run yet
  draining.on = true; // a reload starts; its wrap-up turn runs tools while draining
  ctl.h!.onToolUse!("t1", "Bash", { command: "git log -1" }, undefined, true);
  ctl.h!.onTurnComplete!({ ...done, summary: "wrap-up: WIP note written" });
  ctl.resolve!({ ...done, summary: "wrap-up: WIP note written" });
  await settle();
  expect(ends[0]).toMatchObject({ ok: true });
  expect(ends[0]!.failure).toBeUndefined();
});

test("work still in progress when the drain starts stays a reload cut", async () => {
  const root = project();
  const draining = { on: false };
  const ends: TodoEnd[] = [];
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", makeDeps(draining), 1, { start: start as never, root, hooks: { onEnd: (e) => void ends.push(e) } });
  await settle();
  ctl.h!.onTurnComplete!(done);
  ctl.h!.onToolUse!("t1", "Bash", { command: "go test ./..." }, undefined, true); // work resumed before the drain
  draining.on = true;
  ctl.resolve!(done);
  await settle();
  expect(ends[0]!.failure).toBe("reload");
});

test("a turn that ended while a tool still ran is not a finished task", async () => {
  const root = project();
  const draining = { on: false };
  const ends: TodoEnd[] = [];
  let live = 1;
  const { ctl, start } = drivenStart(() => live);
  await dispatchToProject("proj", "build it", makeDeps(draining), 1, { start: start as never, root, hooks: { onEnd: (e) => void ends.push(e) } });
  await settle();
  ctl.h!.onTurnComplete!(done);
  live = 0;
  draining.on = true;
  ctl.resolve!(done);
  await settle();
  expect(ends[0]!.failure).toBe("reload");
});
