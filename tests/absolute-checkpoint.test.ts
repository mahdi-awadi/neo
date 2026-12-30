import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { runHandoff, neoNotePath, setNeoNotesDir, HANDOFF_SECTIONS, recordSessionContextLaunch } from "../src/engine/context-policy";
import { profileDeps } from "../src/engine/worker-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { SUB_CHAT, dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, SessionRun } from "../src/engine/session-runner";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

for (const fault of ["note-persistence", "git-unavailable"] as const) test(`absolute resume checkpoint preserves identical queued todo through ${fault} and recovers once`, async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-absolute-queue-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  cfg.contextPolicy.checkpointTokens = 200000;
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "absolute-owned", source: "neo" as const, folder, task: "unfinished owned task", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", claudeBilling: "subscription", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const cause = { msgId: 81, threadId: 82 };
  const todo = ledger.addTodo({ project: "project", folder, brief: "finish the same request", workClass: "interactive", createdBy: "operator", size: "big", cause }, 2);
  ledger.setOrderStart(prior.id, { todoId: todo.id });
  ledger.recordEvent("todo_size_set", { folder, data: { id: todo.id, override: "big" }, cause });
  let started = 0; let handoffs = 0;
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (order, _handlers, selected: RunDeps = {}) => {
      started++; expect(order.task).toContain("owned progress and next step"); expect(selected.resume).toBeUndefined(); expect(selected.contextTokens).toBe(1000000);
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      handoffs++; expect(handoffDeps.requireContinuity).toBe(true); expect(handoffDeps.decision?.reason).toBe("absolute-checkpoint");
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) });
    },
  } });
  const previousNotes = dirname(neoNotePath(folder));
  if (fault === "git-unavailable") renameSync(join(folder, ".git"), join(folder, ".git-paused"));
  else { const blocker = join(root, "not-a-directory"); writeFileSync(blocker, "blocks canonical note persistence"); setNeoNotesDir(join(blocker, "nested")); }
  try {
    await queue._launchForTest(todo.id, { deps, replyChat: 1 });
    expect(ledger.todoById(todo.id)).toEqual(todo);
    expect(started).toBe(0);
    expect(registry.get(s.id)?.sdkSessionId).toBe("big-original");
    expect(registry.get(s.id)?.status).toBe("idle");
    expect(ledger.listContextEvents({ folder }).filter((event) => event.verdict === "handoff")).toHaveLength(0);
    if (fault === "git-unavailable") renameSync(join(folder, ".git-paused"), join(folder, ".git"));
    else setNeoNotesDir(previousNotes);
    await queue._launchForTest(todo.id, { deps, replyChat: 1 }); await tick();
    expect(started).toBe(1);
    expect(ledger.todoById(todo.id)).toMatchObject({ id: todo.id, status: "running", cause });
    expect(ledger.listContextEvents({ folder }).filter((event) => event.verdict === "handoff")).toHaveLength(1);
    expect(handoffs).toBe(fault === "note-persistence" ? 2 : 1);
    await queue.pump(); expect(started).toBe(1);
  } finally { setNeoNotesDir(previousNotes); }
});

test("absolute resume checkpoint on a dirty tree hands off the idle session once and starts the todo (ADR-0021 amendment, 2026-11-18)", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-absolute-dirty-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  cfg.contextPolicy.checkpointTokens = 200000;
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "absolute-dirty", source: "neo" as const, folder, task: "earlier task", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", claudeBilling: "subscription", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next big request", workClass: "interactive", createdBy: "operator", size: "big" }, 2);
  ledger.setOrderStart(prior.id, { todoId: todo.id });
  ledger.recordEvent("todo_size_set", { folder, data: { id: todo.id, override: "big" } });
  let started = 0; let handoffs = 0;
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (order, _handlers, selected: RunDeps = {}) => {
      started++; expect(order.task).toContain("owned progress and next step"); expect(selected.resume).toBeUndefined();
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      handoffs++; expect(handoffDeps.decision?.reason).toBe("absolute-checkpoint"); expect(handoffDeps.allowUncommitted).toBe(true);
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) });
    },
  } });
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue._launchForTest(todo.id, { deps, replyChat: 1 }); await tick();
  expect(handoffs).toBe(1);
  expect(started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(ledger.listContextEvents({ folder }).filter((event) => event.verdict === "handoff")).toHaveLength(1);
});

test("late resume measurements preserve the accepted compatible query and checkpoint at its next settled boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-absolute-late-facts-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root); cfg.contextPolicy.checkpointTokens = 200000;
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "late-prior", source: "neo" as const, folder, task: "owned request", chatId: SUB_CHAT, createdAt: 1 };
  const session = registry.add(prior, 1); registry.setStatus(session.id, "idle"); registry.setSdkSessionId(session.id, "late-big", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "late-big", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "late-big", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  let reads = 0; let starts = 0; let launched = 0; let handoffs = 0;
  const ended: Array<{ ok: boolean; failure?: string }> = [];
  await dispatchToProject("project", "continue the accepted request", deps, 1, {
    root, size: "big", trustedSize: true,
    signals: () => { const contextTokens = ++reads === 1 ? 199999 : 250000; return { occupancy: contextTokens / 1000000, contextTokens, turns: 1, ageMs: 0, idleMs: 0 }; },
    start: (_order, _handlers, selected) => { starts++; expect(selected?.resume).toBe("late-big"); return { followUp() {}, queued: () => 0, active: () => false, closed: () => false, close() {}, interrupt: async () => {}, done: Promise.resolve({ ok: true, sessionId: "late-big", summary: "completed accepted request", costUsd: 0 }) }; },
    handoff: async (s, policy, hd) => { handoffs++; expect(hd.boundary).toBe("settled"); expect(hd.requireContinuity).toBe(true); await runHandoff(s, policy, { ...hd, run: async () => ({ ok: true, sessionId: "late-big", summary: note, costUsd: 0 }) }); },
    hooks: { onLaunched: () => { launched++; }, onEnd: (outcome) => { ended.push(outcome); } },
  });
  await tick();
  expect(launched).toBe(1); expect(starts).toBe(1); expect(ended).toHaveLength(1);
  expect(ended[0]).toMatchObject({ ok: true }); expect(ended[0]?.failure).toBeUndefined();
  expect(handoffs).toBe(1);
  expect(ledger.listContextEvents({ folder }).filter((event) => event.verdict === "handoff")).toHaveLength(1);
});
