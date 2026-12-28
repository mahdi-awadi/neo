// ADR-0057: the todo queue starts side todos in free side slots, beside the main lane.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_MODELS } from "../src/config";
import { createTodoQueue } from "../src/engine/todo-queue";
import { canStartSide, DEFAULT_LANES_CFG, laneVerdict, type LanesCfg } from "../src/engine/lanes";
import { listOpen } from "../src/engine/attention";
import { configureWorkerNetwork, DEFAULT_WORKER_NETWORK_CFG } from "../src/engine/worker-network";

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const ok = (summary = "all green"): RunResult => ({ ok: true, sessionId: "s1", summary, costUsd: 0 });

function setup(over: { lanes?: Partial<LanesCfg>; deps?: Partial<DispatchDeps>; git?: boolean; uncommitted?: (f: string) => string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-tl-"));
  for (const p of ["eticket-v3", "waselni"]) mkdirSync(join(root, p));
  if (over.git) {
    const f = join(root, "eticket-v3");
    const g = (...a: string[]) => spawnSync("git", ["-C", f, ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "dev");
    g("config", "user.email", "t@t");
    g("config", "user.name", "t");
    writeFileSync(join(f, "a.txt"), "a\n");
    g("add", "-A");
    g("commit", "-qm", "init");
  }
  const replies: string[] = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const wtRoot = mkdtempSync(join(tmpdir(), "neo-tl-wt-"));
  const lanes: LanesCfg = { ...DEFAULT_LANES_CFG, worktreeRoot: wtRoot, ...over.lanes };
  const deps: DispatchDeps = {
    ledger,
    registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text),
    askApproval: async () => "deny",
    workRoot: root,
    lanes,
    ...over.deps,
  };
  const runs: Array<{ task: string; folder: string; deps: RunDeps; finish: (r: RunResult) => void }> = [];
  const start = (order: { task: string; folder: string }, handlers: RunHandlers, d: RunDeps) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = (r) => {
      if (r.sessionId) handlers.onEvent?.("worker_context_launch", { sdkSessionId: r.sessionId, provider: d.provider ?? "subscription", model: d.model, effort: d.effort, orderSize: d.orderSize, contextTokens: d.contextTokens });
      res(r);
    }));
    runs.push({ task: order.task, folder: order.folder, deps: d, finish });
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, now: () => 1_000 }, lanes: () => lanes, ...(over.uncommitted ? { uncommitted: over.uncommitted } : {}) });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const submit = (project: string, brief: string, lane?: "side" | "queue", kind?: "ops" | "test" | "read-only" | "code") =>
    queue.submit({ project, brief, workClass: "interactive", ...(lane ? { lane } : {}), ...(kind ? { kind } : {}) }, deps, 1);
  return { root, replies, ledger, registry, deps, queue, runs, submit, lanes };
}

test("a free side lane reads its queue head and measures capacity without loading running briefs", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const first = s.ledger.addTodo({ project: "eticket-v3", folder, lane: "side", laneKind: "ops",
    brief: "inspect", workClass: "interactive", createdBy: "operator" }, 1);
  const list = s.ledger.listTodos;
  const limits: Array<number | undefined> = [];
  let runningReads = 0;
  s.ledger.listTodos = opts => {
    if (opts.lane === "side" && opts.statuses?.includes("queued")) limits.push(opts.limit);
    if (opts.statuses?.includes("running")) runningReads++;
    return list(opts);
  };
  await s.queue.pump();
  expect(s.ledger.todoById(first.id)?.status).toBe("running");
  expect(limits.length).toBeGreaterThan(0);
  expect(limits.every(n => n === 1)).toBe(true);
  expect(runningReads).toBe(0);
  s.runs[0]!.finish(ok());
});

test("canStartSide: off, provider, per-project cap, host cap and hold each say why", () => {
  const base = { sideRunning: 0, hostRunning: 1, codex: false, hold: undefined };
  expect(canStartSide(base, DEFAULT_LANES_CFG)).toEqual({ ok: true });
  expect(canStartSide(base, { ...DEFAULT_LANES_CFG, enabled: false })).toMatchObject({ queue: expect.stringContaining("off") });
  expect(canStartSide({ ...base, codex: true }, DEFAULT_LANES_CFG)).toMatchObject({ queue: expect.stringContaining("Codex") });
  expect(canStartSide({ ...base, sideRunning: 1 }, DEFAULT_LANES_CFG)).toMatchObject({ wait: expect.stringContaining("1 side lane") });
  expect(canStartSide({ ...base, hostRunning: 3 }, DEFAULT_LANES_CFG)).toMatchObject({ wait: expect.stringContaining("3 dispatch runs") });
  expect(canStartSide({ ...base, hold: "interactive reserve" }, DEFAULT_LANES_CFG)).toEqual({ wait: "interactive reserve" });
});

test("a code side brief for a FREE project runs in the main lane, as today", async () => {
  const s = setup();
  await s.submit("eticket-v3", "fix the docker status page", "side", "code");
  await settle();
  const [t] = s.ledger.listTodos({});
  expect(t).toMatchObject({ status: "running", lane: "main" });
  expect(s.runs[0]!.deps.lane).toBeUndefined();
});

test("an ops side brief for a FREE project is a side lane too (no clean-tree handoff, prod-ops #1418)", async () => {
  const s = setup();
  await s.submit("eticket-v3", "check docker status", "side", "ops");
  await settle();
  const [t] = s.ledger.listTodos({});
  expect(t).toMatchObject({ status: "running", lane: "side", laneKind: "ops" });
  expect(s.runs[0]!.deps.lane).toMatchObject({ kind: "ops" });
});

test("a side brief for a BUSY project starts now as a side lane; the main run goes on", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build the big feature");
  await settle();
  const out = await s.submit("eticket-v3", "create a dev super-admin user", "side", "ops");
  await settle();
  expect(out).toContain("side lane (ops)");
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  expect(side).toMatchObject({ status: "running", laneKind: "ops" });
  expect(s.runs).toHaveLength(2);
  expect(s.runs[1]!.deps.lane).toMatchObject({ kind: "ops", todoId: side.id });
  expect(s.ledger.listTodos({ lane: "main", statuses: ["running"] })).toHaveLength(1);
});

test("Codex main work runs beside a governed Claude read-only side check with the same lane restrictions", async () => {
  const s = setup({ deps: {
    providers: { ownWork: "codex" } as never,
    models: { default: "claude-sonnet-5-5", aliases: { ...DEFAULT_MODELS.aliases } } as never,
    workers: { dispatch: { taskBudgetTokens: 12_000 } } as never,
  } });
  await s.submit("eticket-v3", "build the feature");
  await settle();
  const out = await s.submit("eticket-v3", "inspect project status", "side", "read-only");
  await settle();
  expect(out).toContain("side lane (read-only)");
  expect(s.runs).toHaveLength(2);
  expect(s.runs[0]!.deps.provider).toBe("codex");
  const run = s.runs[1]!.deps;
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  expect(run).toMatchObject({
    provider: "subscription", model: "sonnet", taskBudgetTokens: 12_000,
    lane: { kind: "read-only", projectFolder: join(s.root, "eticket-v3"), todoId: side.id },
    spend: { labels: { source: "dispatch", workClass: "interactive", project: "eticket-v3-side-read-only", todoId: side.id } },
  });
  expect(run).not.toHaveProperty("codexNetworkAccessEnabled");
  expect(run.mcpServers).toEqual({});
  const context = { folder: s.runs[1]!.folder, lane: run.lane! };
  expect(laneVerdict("Write", { file_path: join(context.folder, "source.ts"), content: "changed" }, context)).toBeDefined();
  expect(laneVerdict("Bash", { command: "git push origin dev" }, context)).toBeDefined();
  expect(s.ledger.listTodos({ lane: "main", statuses: ["running"] })).toHaveLength(1);
  s.runs[1]!.finish({ ...ok(), sessionId: "claude-read-only-side", costUsd: 0.25 });
  await settle(80);
  const recorded = s.ledger.listRecent().find((order) => order.id === run.spend!.labels.orderId)!;
  expect(s.ledger.lastSessionRow(context.folder, recorded.chatId)).toEqual({ sessionId: "claude-read-only-side", provider: "subscription" });
  expect(s.ledger.listEvents({ kind: "dispatch_end", orderId: recorded.id })[0]?.data).toMatchObject({ workClass: "interactive", costUsd: 0.25 });
});

test("Codex main queue advances in order while a read-only side lane runs", async () => {
  const s = setup({ deps: { providers: { ownWork: "codex" } as never } });
  await s.submit("eticket-v3", "first main task");
  await settle();
  await s.submit("eticket-v3", "read-only side", "side", "read-only");
  const queued = await s.submit("eticket-v3", "second main task");
  await settle();
  expect(queued).toContain("queued as");
  expect(s.runs).toHaveLength(2);
  s.runs[0]!.finish(ok());
  await settle(80);
  expect(s.runs).toHaveLength(3);
  expect(s.runs[2]!.task).toContain("second main task");
  expect(s.runs[2]!.deps.provider).toBe("codex");
  expect(s.ledger.listTodos({ lane: "side", statuses: ["running"] })).toHaveLength(1);
});

test("Codex runs work for different projects independently while each main queue stays ordered", async () => {
  const s = setup({ deps: { providers: { ownWork: "codex" } as never } });
  await s.submit("eticket-v3", "first project work");
  await s.submit("waselni", "other project work");
  await s.submit("eticket-v3", "queued project work");
  await settle();
  expect(s.runs).toHaveLength(2);
  expect(s.runs.map((run) => run.deps.provider)).toEqual(["codex", "codex"]);
  expect(s.ledger.listTodos({ lane: "main", statuses: ["queued"] })).toHaveLength(1);
  s.runs[0]!.finish(ok());
  await settle(100);
  expect(s.runs).toHaveLength(3);
  expect(s.runs[2]!.task).toContain("queued project work");
  expect(s.runs[2]!.deps.provider).toBe("codex");
});

test("governed read-only side checks beside Codex wait for a slot and keep their lane when it frees", async () => {
  const s = setup({ deps: { providers: { ownWork: "codex" } as never } });
  await s.submit("eticket-v3", "main build");
  await settle();
  await s.submit("eticket-v3", "first check", "side", "read-only");
  await settle();
  expect(await s.submit("eticket-v3", "second check", "side", "read-only")).toContain("side slot");
  expect(s.ledger.listTodos({ lane: "side", statuses: ["queued"] })).toHaveLength(1);
  s.runs[1]!.finish(ok());
  await settle(100);
  expect(s.runs).toHaveLength(3);
  expect(s.runs[2]!.task).toContain("second check");
  expect(s.runs[2]!.deps).toMatchObject({ provider: "subscription", lane: { kind: "read-only" } });
});

test("network-disabled read-only side work never starts an unrestricted Codex session", async () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  try {
    const s = setup({ deps: { providers: { ownWork: "codex" } as never } });
    await s.submit("eticket-v3", "main build");
    await settle();
    await s.submit("eticket-v3", "offline inspect", "side", "read-only");
    await settle();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.task).toContain("main build");
    expect(s.ledger.listTodos({ lane: "side", statuses: ["running"] })).toHaveLength(0);
  } finally { configureWorkerNetwork(DEFAULT_WORKER_NETWORK_CFG); }
});

test("switching to Codex moves an unsupported queued side lane into the main queue", async () => {
  const providers = { ownWork: "subscription" as "subscription" | "codex", customerWork: "gemini" as const };
  const s = setup({ deps: { providers } });
  await s.submit("eticket-v3", "main build");
  await settle();
  await s.submit("eticket-v3", "first check", "side", "read-only");
  await settle();
  await s.submit("eticket-v3", "database task", "side", "ops");
  providers.ownWork = "codex";
  s.runs[1]!.finish(ok());
  await settle(100);
  expect(s.runs).toHaveLength(2);
  expect(s.ledger.listTodos({ lane: "side", statuses: ["queued"] })).toHaveLength(0);
  expect(s.ledger.listTodos({ lane: "main", statuses: ["queued"] }).some((todo) => todo.brief === "database task")).toBe(true);
});

test("per-project cap: the second side brief waits as a queued side todo and starts when the slot frees", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "run the CityNet API test", "side", "test");
  await settle();
  const reply = s.deps.reply;
  let failed = false;
  s.deps.reply = (...args) => {
    if (args[1].includes("queued side")) { failed = true; throw new Error("offline channel"); }
    return reply(...args);
  };
  const out = await s.submit("eticket-v3", "check docker", "side", "ops");
  expect(failed).toBe(true);
  s.deps.reply = reply;
  await settle();
  expect(out).toContain("side slot");
  expect(s.ledger.listTodos({ lane: "side", statuses: ["queued"] })).toHaveLength(1);
  expect(s.runs).toHaveLength(2);
  s.runs[1]!.finish(ok());
  await settle(60);
  expect(s.runs).toHaveLength(3); // the waiting side todo started — the main build is still running
  expect(s.ledger.listTodos({ lane: "side", statuses: ["running"] })).toHaveLength(1);
});

test("host cap: a side todo waits while the host runs maxDispatchesHost dispatches", async () => {
  const s = setup({ lanes: { maxDispatchesHost: 2 } });
  await s.submit("eticket-v3", "build A");
  await s.submit("waselni", "build B");
  await settle();
  const out = await s.submit("eticket-v3", "check docker", "side", "ops");
  await settle();
  expect(out).toContain("2 dispatch runs");
  expect(s.runs).toHaveLength(2);
  s.runs[1]!.finish(ok()); // waselni's build ends
  await settle(60);
  expect(s.runs).toHaveLength(3);
  expect(s.runs[2]!.deps.lane).toMatchObject({ kind: "ops" });
});

test("a running side lane never holds the main queue: the next main todo starts when the main one ends", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build A");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await s.submit("eticket-v3", "build B");
  await settle();
  expect(s.runs).toHaveLength(2);
  s.runs[0]!.finish(ok()); // the main build A ends; the side lane still runs
  await settle(60);
  expect(s.runs).toHaveLength(3);
  expect(s.runs[2]!.task).toContain("build B");
  expect(s.runs[2]!.deps.lane).toBeUndefined();
});

test("lanes off, or the Codex SDK: a side brief is queued in the main lane and the reply says why", async () => {
  const off = setup({ lanes: { enabled: false } });
  await off.submit("eticket-v3", "build");
  await settle();
  expect(await off.submit("eticket-v3", "check docker", "side", "ops")).toContain("queued");
  expect(off.ledger.listTodos({ lane: "side" })).toHaveLength(0);
  const codex = setup({ deps: { providers: { ownWork: "codex" } as never } });
  await codex.submit("eticket-v3", "build");
  await settle();
  const out = await codex.submit("eticket-v3", "check docker", "side", "ops");
  expect(out).toContain("Codex");
  expect(codex.ledger.listTodos({ lane: "side" })).toHaveLength(0);
  expect(codex.ledger.listTodos({ lane: "main", statuses: ["queued"] })).toHaveLength(1);
});

test("a failed side todo keeps its lane and kind when it is retried, and runs as a side lane again", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await settle();
  s.runs[1]!.finish({ ok: false, sessionId: "", summary: "docker not reachable", costUsd: 0 });
  await settle(60);
  const t = s.ledger.listTodos({ lane: "side" })[0]!;
  expect(t).toMatchObject({ status: "failed", lane: "side", laneKind: "ops" });
  s.queue.retry(t.id, { by: "operator" });
  await s.queue.pump();
  await settle(60);
  expect(s.ledger.todoById(t.id)).toMatchObject({ status: "running", lane: "side" });
  expect(s.runs.at(-1)!.deps.lane).toMatchObject({ kind: "ops", todoId: t.id });
});

test("code lane end: commits queue a main-lane merge todo; the worktree is gone", async () => {
  const s = setup({ git: true });
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "fix the typo in a.txt", "side", "code");
  await settle(60);
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  const wt = s.runs[1]!.folder;
  writeFileSync(join(wt, "a.txt"), "b\n");
  spawnSync("git", ["-C", wt, "commit", "-qam", "fix typo"]);
  s.runs[1]!.finish(ok());
  await settle(150);
  const merge = s.ledger.listTodos({ lane: "main", statuses: ["queued"] })[0];
  expect(merge?.brief).toContain(`side/${side.id}`);
  expect(merge?.brief).toContain("dev");
});

test("code lane end with uncommitted work: the worktree is kept and raised as a dirty item", async () => {
  const s = setup({ git: true });
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "fix the typo", "side", "code");
  await settle(60);
  writeFileSync(join(s.runs[1]!.folder, "new.txt"), "x\n");
  s.runs[1]!.finish(ok());
  await settle(150);
  const dirty = listOpen(s.ledger, { now: 2_000 }).filter((i) => i.kind === "dirty");
  expect(dirty.some((i) => i.title.includes("side lane") && i.folder === s.runs[1]!.folder)).toBe(true);
});

test("the main lane's uncommitted-files check never runs for a shared-folder side lane", async () => {
  // The folder is dirty with the main build's work in progress; a side lane ending must not report it.
  const s = setup({ uncommitted: () => ["src/half-done.ts"] });
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await settle();
  s.runs[1]!.finish(ok());
  await settle(60);
  expect(listOpen(s.ledger, { now: 2_000 }).filter((i) => i.kind === "dirty")).toHaveLength(0);
  expect(s.replies.some((r) => r.includes("uncommitted"))).toBe(false);
});

test("boot: recover sweeps the lane worktree root — a clean orphan goes, a dirty one is raised", async () => {
  const s = setup({ git: true });
  const { createLaneWorktree } = await import("../src/engine/lane-worktree");
  const folder = join(s.root, "eticket-v3");
  const clean = createLaneWorktree(folder, "70", s.lanes.worktreeRoot);
  const dirty = createLaneWorktree(folder, "71", s.lanes.worktreeRoot);
  if ("error" in clean || "error" in dirty) throw new Error("setup");
  writeFileSync(join(dirty.path, "wip.txt"), "x\n");
  s.queue.recover({ now: 2_000 });
  const { existsSync } = await import("node:fs");
  expect(existsSync(clean.path)).toBe(false);
  expect(existsSync(dirty.path)).toBe(true);
  expect(listOpen(s.ledger, { now: 2_000 }).some((i) => i.kind === "dirty" && i.folder === dirty.path)).toBe(true);
});

test("/todo and the todo tool list side lanes in their own group with kind; main positions skip them", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build A");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await s.submit("eticket-v3", "run the API test", "side", "test");
  await s.submit("eticket-v3", "build B");
  await settle();
  const out = s.queue.list("eticket-v3");
  const [mainPart, sidePart] = out.split("Side lanes");
  expect(mainPart).toContain("1. #");
  expect(mainPart).toContain("build B");
  expect(mainPart).not.toContain("check docker");
  expect(sidePart).toMatch(/▷ #\d+ \[quick\] side·ops running \d+m — check docker/);
  expect(sidePart).toMatch(/▷ #\d+ \[quick\] side·test waits for a side slot — run the API test/);
});

test("the console's todos carry lane and kind; queue positions count the main lane only", async () => {
  const { activeTodos } = await import("../src/engine/dashboard");
  const s = setup();
  await s.submit("eticket-v3", "build A");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await s.submit("eticket-v3", "run the API test", "side", "test");
  await s.submit("eticket-v3", "build B");
  await settle();
  const rows = activeTodos(s.ledger);
  const side = rows.filter((r) => r.lane === "side");
  expect(side.map((r) => [r.kind, r.status, r.position])).toEqual([["ops", "running", 0], ["test", "queued", 0]]);
  expect(rows.find((r) => r.title.includes("build B"))).toMatchObject({ position: 1 });
  expect(rows.find((r) => r.title.includes("build A"))!.lane).toBeUndefined();
});

test("a side lane that asked the operator parks a SIDE continuation; the answer resumes that lane", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "create a dev user", "side", "ops");
  await settle();
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  const dec = s.ledger.openDecision({ kind: "decision", question: "Which email?", folder: side.folder, orderId: side.orderId! }, 1);
  s.runs[1]!.finish(ok("asked the operator"));
  await settle(60);
  const parked = s.ledger.listTodos({ lane: "side", statuses: ["waiting"] })[0]!;
  expect(parked).toMatchObject({ waitingOn: dec, laneKind: "ops" });
  expect(s.queue.decisionAnswered(dec, "Which email?", "dev@x.test")?.id).toBe(parked.id);
  await s.queue.pump();
  await settle(60);
  expect(s.ledger.todoById(parked.id)).toMatchObject({ status: "running", lane: "side" });
  expect(s.runs.at(-1)!.task).toContain("dev@x.test");
  expect(s.runs.at(-1)!.deps.lane).toMatchObject({ kind: "ops" });
});

test("an answer that comes while the side lane still runs is held for its continuation", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "create a dev user", "side", "ops");
  await settle();
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  const dec = s.ledger.openDecision({ kind: "decision", question: "Which email?", folder: side.folder, orderId: side.orderId! }, 1);
  expect(s.queue.decisionAnswered(dec, "Which email?", "dev@x.test")?.id).toBe(side.id); // held, not sent to the main session
  s.runs[1]!.finish(ok());
  await settle(80);
  expect(s.runs.at(-1)!.task).toContain("dev@x.test");
  expect(s.runs.at(-1)!.deps.lane).toMatchObject({ kind: "ops" });
});

test("a failed code lane keeps its branch and queues no merge", async () => {
  const s = setup({ git: true });
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "fix the typo", "side", "code");
  await settle(60);
  const wt = s.runs[1]!.folder;
  writeFileSync(join(wt, "a.txt"), "b\n");
  spawnSync("git", ["-C", wt, "commit", "-qam", "half"]);
  s.runs[1]!.finish({ ok: false, sessionId: "", summary: "tests fail", costUsd: 0 });
  await settle(150);
  expect(s.ledger.listTodos({ lane: "main", statuses: ["queued"] })).toHaveLength(0);
  expect(s.replies.some((r) => r.includes("kept (1 commit, not merged)"))).toBe(true);
});

test("cancel on a running side todo names the side session to /kill, never the project's main one", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build");
  await settle();
  await s.submit("eticket-v3", "check docker", "side", "ops");
  await settle();
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  expect(s.queue.cancel(side.id)).toContain("/kill eticket-v3-side-ops");
  expect(s.queue.up(side.id)).toContain("not queued");
});

// WCCA W1 T17 (AC 1.5.6, todo side): the todo carries its work kind and acceptance items.
import { dispatchWorkKind } from "../src/engine/todo-queue";

test("T17: a todo stores its work kind and acceptance; the default is feature with no items", async () => {
  const s = setup();
  const items = [{ id: "a1", text: "the page loads", kind: "required-auto" as const, check: ["bun", "test"] }];
  await s.queue.submit({ project: "eticket-v3", brief: "fix the bug", workClass: "interactive", workKind: "bug", acceptance: items }, s.deps, 1);
  await s.queue.submit({ project: "eticket-v3", brief: "plain next", workClass: "interactive" }, s.deps, 1);
  const [a, b] = s.ledger.listTodos({});
  expect(a).toMatchObject({ workKind: "bug", acceptance: items });
  expect(b).toMatchObject({ workKind: "feature", acceptance: [] });
});

test("T17: a queued side todo stores them too", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build the big feature");
  await settle();
  await s.queue.submit({ project: "eticket-v3", brief: "check it", workClass: "interactive", lane: "side", kind: "ops", workKind: "docs" }, s.deps, 1);
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  expect(side).toMatchObject({ workKind: "docs", laneKind: "ops" });
});

test("T17: the dispatch work kind is investigate for read-only, ops and test side lanes only", () => {
  const row = (over: Record<string, unknown>) => ({ workKind: "feature", lane: "main", laneKind: undefined, ...over }) as never;
  for (const k of ["read-only", "ops", "test"]) expect(dispatchWorkKind(row({ lane: "side", laneKind: k, workKind: "bug" }))).toBe("investigate");
  expect(dispatchWorkKind(row({ lane: "side", laneKind: "code", workKind: "bug" }))).toBe("bug");
  expect(dispatchWorkKind(row({ workKind: "ui" }))).toBe("ui");
});

test("T24: reverify without a verify hub says it is not wired (T17's placeholder is gone)", async () => {
  const s = setup();
  expect(await s.queue.reverify(1, "company")).toContain("No todo #1");
});

// ── WCCA W1 T23 (ADR-0085): a side lane that ends waiting for your check says so, never "done" ─────────
test("a side todo that ends awaiting-acceptance reports 'waiting for your check', not 'done side'", async () => {
  const s = setup();
  await s.submit("eticket-v3", "build the big feature");
  await settle();
  await s.queue.submit(
    { project: "eticket-v3", brief: "create a dev super-admin user", workClass: "interactive", lane: "side", kind: "ops", acceptance: [{ id: "a1", text: "the user can log in", kind: "required-human" }] },
    s.deps, 1,
  );
  await settle();
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  await s.queue._finishForTest({ orderId: side.orderId!, ok: true, summary: "user created", verdict: { verdict: "ready", reason: "checks passed", claim: "ready" } });
  expect(s.ledger.todoById(side.id)!.status).toBe("awaiting-acceptance");
  const line = s.replies.find((r) => r.includes(`side #${side.id}`));
  expect(line).toBeDefined();
  expect(line).toContain("waiting for your check");
  expect(line).not.toContain("done side");
});

// ── T24 review gap: a side lane waiting for your check does not queue its merge until you accept ─────
const laneEnd = (branch: string) => ({ path: "/tmp/wt", branch, base: "dev", commits: 2, removed: true, branchDeleted: false });
async function sideAwaiting() {
  const s = setup({ git: true });
  await s.submit("eticket-v3", "build the big feature");
  await settle();
  await s.queue.submit(
    { project: "eticket-v3", brief: "fix it", workClass: "interactive", lane: "side", kind: "code", acceptance: [{ id: "a1", text: "looks right", kind: "required-human" }] },
    s.deps, 1,
  );
  await settle(60);
  const side = s.ledger.listTodos({ lane: "side" })[0]!;
  await s.queue._finishForTest({ orderId: side.orderId!, ok: true, summary: "fixed", lane: laneEnd(`side/${side.id}`), verdict: { verdict: "ready", reason: "checks passed", claim: "ready" } });
  const merges = () => s.ledger.listTodos({ lane: "main", statuses: ["queued"] }).filter((t) => t.brief.includes(`side/${side.id}`));
  return { s, side, merges };
}

test("a side code lane that ends awaiting-acceptance queues NO merge yet", async () => {
  const { s, side, merges } = await sideAwaiting();
  expect(s.ledger.todoById(side.id)!.status).toBe("awaiting-acceptance");
  expect(merges()).toHaveLength(0);
  expect(s.replies.find((r) => r.includes(`side #${side.id}`))).not.toContain("queued #");
});

test("accepting it queues the merge once; rejecting queues none", async () => {
  const a = await sideAwaiting();
  await a.s.queue.acceptTodo(a.side.id, 5_000);
  expect(a.merges()).toHaveLength(1);
  expect(a.s.ledger.todoById(a.side.id)!.status).toBe("done");
  const b = await sideAwaiting();
  await b.s.queue.rejectTodo(b.side.id, 5_000);
  expect(b.merges()).toHaveLength(0);
});
