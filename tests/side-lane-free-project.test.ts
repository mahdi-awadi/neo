// Bug (2026-11-17, prod-ops #1418): a read-only side-lane todo for a project with no running or queued work
// was queued in the MAIN lane ("a free project simply runs in the main lane"), so the clean-tree rule of the
// big-session handoff held it: "Not started: /home/prod-ops has uncommitted changes ...". A shared-folder side
// lane (read-only, ops, test) never edits the folder, so it must start in its own fresh session at once.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { runHandoff, recordSessionContextLaunch, HANDOFF_SECTIONS } from "../src/engine/context-policy";
import { profileDeps } from "../src/engine/worker-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, SessionRun } from "../src/engine/session-runner";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function rig(sameTask = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-side-free-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "old-big", source: "neo" as const, folder, task: "earlier big order", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", claudeBilling: "subscription", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next request", workClass: "interactive", createdBy: "operator", size: "standard" }, 2);
  if (sameTask) ledger.setOrderStart(prior.id, { todoId: todo.id });
  const state = { started: 0, handoffs: 0, seen: [] as Array<{ task: string; resume?: string }> };
  const queue = createTodoQueue({ ledger, registry, now: () => Date.now(), waitAlertMs: () => 10 * 60_000, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (order, _handlers, selected: RunDeps = {}) => {
      state.started++;
      state.seen.push({ task: order.task, resume: selected.resume });
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      state.handoffs++;
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) });
    },
  } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  if (!sameTask) ledger.updateTodo(todo.id, { status: "cancelled" }); // unrelated requests have no queued predecessor
  writeFileSync(join(folder, "owned-ops-notes.md"), "operator's uncommitted docs"); // dirty tree
  return { folder, ledger, queue, deps, state, todo };
}

const submit = (r: ReturnType<typeof rig>, extra: Record<string, unknown>) =>
  r.queue.submit({ project: "project", brief: "audit the refunds", workClass: "interactive", engineSize: "quick", ...extra } as never, r.deps, 1);

for (const kind of ["read-only", "ops", "test"] as const) {
  test(`a ${kind} side todo on a free project with a dirty tree and an earlier big session starts at once, in a side lane`, async () => {
    const r = rig();
    await submit(r, { lane: "side", kind });
    await tick();
    expect(r.state.started).toBe(1);
    expect(r.state.handoffs).toBe(0); // no handoff: a side lane never resumes the old session
    const row = r.ledger.listTodos({ folder: r.folder, statuses: ["running"] })[0]!;
    expect(row.lane).toBe("side");
    expect(row.laneKind).toBe(kind);
    expect(r.deps.registry.findByFolder(r.folder)?.sdkSessionId).toBe("big-original");
  });
}

test("unrelated main and code orders on a dirty tree start fresh and preserve the prior ledger history", async () => {
  for (const extra of [{}, { lane: "queue" }, { lane: "side", kind: "code" }]) {
    const r = rig();
    const out = await submit(r, extra);
    await tick();
    expect(r.state.handoffs).toBe(0);
    expect(r.state.started).toBe(1);
    expect(r.state.seen[0]?.resume).toBeUndefined();
    expect(r.state.seen[0]?.task).not.toContain("owned progress and next step");
    expect(r.ledger.lastSessionFor(r.folder, SUB_CHAT)).toBe("big-original");
    const main = r.deps.registry.list().filter(s => !s.lane && s.order.folder === r.folder);
    expect(main.map(s => s.name)).toEqual(["project"]);
    expect(out).not.toContain("uncommitted changes");
  }
});

test("a same-task continuation on a readable dirty tree hands off the idle big session once", async () => {
  const r = rig(true);
  await r.queue._launchForTest(r.todo.id, { deps: r.deps, replyChat: 1 });
  await tick();
  expect(r.state.handoffs).toBe(1);
  expect(r.state.started).toBe(1);
  expect(r.state.seen[0]?.resume).toBeUndefined();
  expect(r.state.seen[0]?.task).toContain("owned progress and next step");
  expect(r.state.seen[0]?.task).toContain("owned-ops-notes.md");
});
