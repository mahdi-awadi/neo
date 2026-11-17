// Bug (2026-11-17, waselni #1401-#1405): a required worker-transition handoff whose turn never wrote a
// note (timeout, error) left the old session untouched and recorded nothing. The queue then started the
// next attempt at once: another 3-minute handoff on the same fat session, for ever, while every todo read
// "the project's session is writing its handoff note" with no session shown.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { runHandoff, recordSessionContextLaunch, handoffFailureBlock, HANDOFF_SECTIONS } from "../src/engine/context-policy";
import { profileDeps } from "../src/engine/worker-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { readTodoWait } from "../src/engine/todo-wait";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, SessionRun } from "../src/engine/session-runner";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function rig(ok: { value: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "neo-handoff-fail-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "old-big", source: "neo" as const, folder, task: "earlier big order", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next request", workClass: "interactive", createdBy: "operator", size: "standard" }, 2);
  const state = { started: 0, handoffs: 0, now: Date.now() };
  const queue = createTodoQueue({ ledger, registry, now: () => Date.now(), waitAlertMs: () => 10 * 60_000, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (_order, _handlers, _selected: RunDeps = {}) => {
      state.started++;
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      state.handoffs++;
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ok.value ? ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) : ({ ok: false, sessionId: "big-original", summary: "timed out, no note", costUsd: 0 }) });
    },
  } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  return { folder, ledger, registry, queue, todo, state, policy: cfg.contextPolicy };
}

test("a required handoff that writes no note is recorded as a failure on the session", async () => {
  const { folder, ledger, registry, policy } = rig({ value: false });
  const s = registry.get("old-big")!;
  await runHandoff(s, policy, { registry, ledger, requireContinuity: true, run: async () => ({ ok: false, sessionId: "big-original", summary: "no note", costUsd: 0 }) });
  const rows = ledger.listContextEvents({ folder }).filter((r) => r.verdict === "handoff-failed");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.sessionId).toBe("big-original");
  expect(registry.get("old-big")?.sdkSessionId).toBe("big-original"); // the old session is untouched (fail closed)
});

test("failures block more handoffs on that session until the window ends, a reset, or a new session", () => {
  const ledger = openLedger(":memory:");
  const folder = "/tmp/hf-block";
  const cfg = { handoffFailureLimit: 2, handoffFailureWindowMs: 1_800_000 };
  const T = 1_000_000;
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);
  ledger.recordContextEvent(folder, "handoff-failed", 0, T - 5000, { sessionId: "s1" });
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);
  ledger.recordContextEvent(folder, "handoff-failed", 0, T - 4000, { sessionId: "s1" });
  const b = handoffFailureBlock(ledger, folder, "s1", cfg, T);
  expect(b).toMatchObject({ blocked: true, failures: 2, lastAt: T - 4000 });
  expect(handoffFailureBlock(ledger, folder, "s2", cfg, T).blocked).toBe(false);          // another session
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T + 1_800_001).blocked).toBe(false); // window over
  ledger.recordContextEvent(folder, "handoff-failed-reset", 0, T - 1000, {});
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);          // operator retry
});

test("the queue stops retrying a failing handoff, says why, and one `todo retry` allows one more try", async () => {
  const ok = { value: false };
  const { ledger, queue, todo, state } = rig(ok);
  for (let i = 0; i < 6; i++) { await queue.pump(); await tick(); }
  expect(state.started).toBe(0);
  expect(state.handoffs).toBe(2); // the limit, not one per pump
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  const wait = readTodoWait(ledger, todo.id)!;
  expect(wait.text).toContain("could not write its handoff note");
  expect(wait.text).toContain("todo retry");
  // The operator retries: one more try, and it now works.
  ok.value = true;
  await queue.retry(todo.id); await tick(); await queue.pump(); await tick();
  expect(state.handoffs).toBe(3);
  expect(state.started).toBe(1);
});
