// A run whose final message asks the operator something with no open decision card gets ONE follow-up
// asking it to raise ask_operator (eticket-v3 #1850, 3 Dec 2026).
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "neo-dqf-"));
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
function makeDeps(over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    postDecision: (async () => ({ id: "d1" })) as never,
    ...over,
  };
}
function drivenStart() {
  const ctl: { h?: RunHandlers; closes: number; followUps: string[]; resolve?: (r: RunResult) => void } = { closes: 0, followUps: [] };
  const start = (_o: Order, h: RunHandlers) => {
    ctl.h = h;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0,
      active: () => false,
      interrupt: async () => {},
      close: () => void ctl.closes++,
      closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const asks: RunResult = { ok: true, sessionId: "s1", summary: "Built and committed. A push needs your fresh approval.", costUsd: 0 };

test("a final message that asks the operator, with no open card, gets ONE ask_operator follow-up", async () => {
  const root = project();
  const d = makeDeps();
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root });
  await settle();
  ctl.h!.onTurnComplete!(asks);
  ctl.h!.onSettled!();
  expect(ctl.closes).toBe(0);
  expect(ctl.followUps).toHaveLength(1);
  expect(ctl.followUps[0]).toContain("ask_operator");
  expect(ctl.followUps[0]).toContain("needs your fresh approval");
  expect(d.ledger.listEvents({ kind: "question_finish_sent" })).toHaveLength(1);
  ctl.h!.onTurnComplete!(asks); // the same words again: never a second follow-up
  ctl.h!.onSettled!();
  expect(ctl.followUps).toHaveLength(1);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(asks);
});

test("a final message that asks nothing closes at once", async () => {
  const root = project();
  const d = makeDeps();
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root });
  await settle();
  const done: RunResult = { ...asks, summary: "Built and committed. Nothing is needed from you." };
  ctl.h!.onTurnComplete!(done);
  ctl.h!.onSettled!();
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(done);
});

test("with no decision poster (no ask_operator tool) there is no follow-up", async () => {
  const root = project();
  const d = makeDeps({ postDecision: undefined });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root });
  await settle();
  ctl.h!.onTurnComplete!(asks);
  ctl.h!.onSettled!();
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(asks);
});
