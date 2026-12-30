import { createHungHolderGuard } from "../src/engine/hung-holder";
import { DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry, type Registry } from "../src/engine/registry";
import { DEFAULT_LIVENESS_THRESHOLDS } from "../src/engine/liveness";
import { holderRefs, holderText, holdersText, identityKey, readHolder, sameHolders, waitLine, type HolderDeps, type HolderRef } from "../src/engine/queue-holder";
import type { Order, SessionControl } from "../src/types";
import { createCommitFinish, DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { createTodoQueue } from "../src/engine/todo-queue";
import { noteTodoWait, readTodoWait } from "../src/engine/todo-wait";
import { projectDeps, projectSummaries } from "../src/engine/project-view";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { DispatchDeps } from "../src/engine/dispatch";

const root = mkdtempSync(join(tmpdir(), "neo-holder-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const MIN = 60_000;
const NOW = 100 * MIN;
let n = 0;
let ledger: Ledger;
let registry: Registry;
beforeEach(() => {
  ledger = openLedger(join(root, `l${++n}.sqlite`));
  registry = createRegistry();
});

const order = (id: string, folder = join(root, "app")): Order => ({ id, chatId: 1, folder, task: "x", source: "neo", createdAt: 1 });
const deps = (over: Partial<HolderDeps> = {}): HolderDeps =>
  ({ ledger, registry, thresholds: DEFAULT_LIVENESS_THRESHOLDS, longTurnAlertMs: 20 * MIN, queueHungHolderMs: 60 * MIN, ...over });
/** A running todo whose order has a running registry session. */
function run(control: Partial<SessionControl> = {}, progressAt = NOW - 2 * MIN) {
  const folder = join(root, String(registry.list().length), "app");
  const todo = ledger.addTodo({ folder, project: "app", brief: "b", workClass: "interactive", createdBy: "operator" }, NOW - 48 * MIN);
  const o = order(`o-${todo.id}`, folder);
  ledger.recordOrder(o);
  ledger.updateTodo(todo.id, { orderId: o.id, status: "running", startedAt: NOW - 48 * MIN });
  registry.add(o, NOW - 48 * MIN);
  registry.noteRun(o.id, { orderId: o.id, todoId: todo.id });
  registry.noteProgress(o.id, progressAt);
  registry.touch(o.id, NOW);
  registry.attachControl(o.id, { active: () => true, ...control } as SessionControl);
  const ref: HolderRef = { kind: "todo", key: `order:${o.id}`, todoId: todo.id, orderId: o.id, sessionId: o.id, since: NOW - 48 * MIN };
  return { todo, o, ref };
}
const bash = (summary: string) => ({ tools: { provider: "claude" as const, running: () => [{ toolUseId: "t1", tool: "Bash", summary, since: NOW - 41 * MIN }] } }) as unknown as Partial<SessionControl>;

test("working: progress inside the wedge threshold", () => {
  const { todo, ref } = run();
  const v = readHolder(ref, deps(), NOW);
  expect(v.state).toBe("working");
  expect(holderText(v, "operator")).toBe(`held by #${todo.id} (working for 48 min, last activity 2 min ago). It ends when that task ends.`);
});

test("approval and plan", () => {
  const a = run();
  registry.noteBlocked(a.o.id, { kind: "approval", label: "Bash", since: NOW });
  expect(readHolder(a.ref, deps(), NOW).state).toBe("approval");
  const p = run({ held: () => "docs/plan.md" });
  expect(readHolder(p.ref, deps(), NOW).state).toBe("plan");
});

test("background, idle and stopping", () => {
  const bg = run({ active: () => false, tools: { liveTasks: () => 1, running: () => [] } } as unknown as Partial<SessionControl>);
  expect(readHolder(bg.ref, deps(), NOW).state).toBe("background");
  const idle = run({ active: () => false });
  expect(readHolder(idle.ref, deps(), NOW).state).toBe("idle");
  const closing = run({ closed: () => true });
  expect(readHolder(closing.ref, deps(), NOW).state).toBe("stopping");
  const asked = run();
  ledger.recordEvent("run_stop_requested", { orderId: asked.o.id, data: { by: "operator" } });
  expect(readHolder(asked.ref, deps(), NOW).state).toBe("stopping");
});

test("a finished session says so, and that it is closing", () => {
  const { todo, ref } = run({ active: () => false });
  ledger.updateTodo(todo.id, { status: "done" });
  const v = readHolder(ref, deps(), NOW);
  expect(holderText(v, "operator")).toBe(`#${todo.id} has finished, its session is closing.`);
});

test("silent and hung: heartbeats do not hide a hang", () => {
  const { todo, ref, o } = run(bash("python3 -"), NOW - 41 * MIN);
  const silent = readHolder(ref, deps(), NOW);
  expect(silent.state).toBe("silent");
  expect(holderText(silent, "operator")).toContain(`#${todo.id}: its command "python3 -" has been silent for 41 min.`);
  const hung = readHolder(ref, deps({ cpuIdleSince: (id) => (id === o.id ? NOW - 30 * MIN : undefined) }), NOW);
  expect(hung.state).toBe("hung");
  expect(holderText(hung, "operator")).toBe(`held by #${todo.id}: its command "python3 -" has been silent for 41 min. Tap Stop, or Neo stops it at 60 min.`);
  expect(holderText({ ...hung, hungAfterMs: 0 }, "operator")).not.toContain("Neo stops it");
  const busy = readHolder(ref, deps({ cpuIdleSince: () => NOW - MIN }), NOW);
  expect(busy.state).toBe("working");
  expect(holderText(busy, "operator")).toContain("using CPU");
});

test("a silent run with no command is silent even with an idle CPU clock", () => {
  const { ref } = run({}, NOW - 41 * MIN);
  expect(readHolder(ref, deps({ cpuIdleSince: () => 0 }), NOW).state).toBe("silent");
});

test("a new turn of a reused session is not silent", () => {
  const { ref, o } = run({}, NOW - 41 * MIN);
  registry.noteTurnActive(o.id, NOW - MIN);
  expect(readHolder(ref, deps(), NOW).state).toBe("working");
});

test("no live run or claim backs it: a leftover", () => {
  const { todo, ref, o } = run();
  registry.remove(o.id);
  const v = readHolder(ref, deps(), NOW);
  expect(v.state).toBe("leftover");
  expect(holderText(v, "operator")).toContain(`held by #${todo.id} (not running in this process: a leftover, waiting will not clear it)`);
  expect(readHolder(ref, deps({ live: () => true }), NOW).state).toBe("working");
});

test("the worker text has no command, and a secret is redacted for the operator", () => {
  const secret = `curl -H "Authorization: Bearer ghp_${"a1B2".repeat(9)}" x`;
  const { ref } = run(bash(secret), NOW - 41 * MIN);
  const v = readHolder(ref, deps(), NOW);
  expect(holderText(v, "worker")).not.toContain("curl");
  expect(holderText(v, "operator")).not.toContain("ghp_");
  expect(holderText(v, "operator")).toContain("hidden");
});

test("a registry session, a claim and a reused session are named once each", () => {
  const a = run();
  registry.noteRun(a.o.id, { orderId: "o-next", todoId: 77 });
  const lone = order("o-lone", join(root, "app"));
  ledger.recordOrder(lone);
  registry.add(lone, NOW - MIN);
  const refs = holderRefs(
    [{ key: `order:${a.o.id}` }, { key: "order:o-next" }, { key: "order:o-lone" }, { key: "claim:abc" }],
    { ledger, registry, now: NOW },
  );
  expect(refs.map((r) => [r.kind, identityKey(r)])).toEqual([["todo", "t:77"], ["session", "o:o-lone"], ["claim", "claim:abc"]]);
  const session = holderText(readHolder(refs[1]!, deps(), NOW), "operator");
  expect(session).toContain('held by the session "app');
  const claim = readHolder(refs[2]!, deps(), NOW);
  expect(holderText(claim, "operator")).toContain("a launch being prepared");
});

test("identity ignores order and time", () => {
  const a: HolderRef = { kind: "todo", key: "order:a", todoId: 1, since: 1 };
  const b: HolderRef = { kind: "claim", key: "claim:b", since: 2 };
  expect(sameHolders([a, b], [{ ...b, since: 9 }, { ...a, key: "workspace:1", since: 9 }])).toBe(true);
  expect(sameHolders([a], [b])).toBe(false);
  expect(sameHolders(undefined, [])).toBe(true);
});

test("waitLine composes the reason and the holder; a record without holder shows its guide", () => {
  const { todo, ref } = run();
  const line = waitLine({ reason: "exclusive_run", text: "Waiting.", holder: [ref] }, deps(), NOW, "operator");
  expect(line).toContain(holderText(readHolder(ref, deps(), NOW), "operator"));
  expect(line).toContain(`#${todo.id}`);
  const old = waitLine({ reason: "exclusive_run", text: "Waiting." }, deps(), NOW, "operator");
  expect(old).toBe("Waiting. It ends when the run that holds this project ends (a run cut short by a restart is finalized at boot).");
  expect(waitLine({ reason: "API cooldown", text: "Waiting." }, deps(), NOW, "operator")).toBe("Waiting.");
});

// Task 6 (AC4, AC9, AC10): the queue records one holder fact and every surface renders it.
function queueRig(opts: { reload?: { value: boolean }; folder?: string; waitAlertMs?: number; cpuIdleSince?: HolderDeps["cpuIdleSince"] } = {}) {
  const workRoot = mkdtempSync(join(root, "work-"));
  const folder = opts.folder ?? join(workRoot, "app");
  mkdirSync(folder, { recursive: true });
  const clock = { t: NOW };
  const deps: DispatchDeps = {
    ledger, registry, workRoot, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny",
    ...(opts.reload ? { lifecycle: { draining: () => false, reloadPending: () => opts.reload!.value } as unknown as DispatchDeps["lifecycle"] } : {}),
  };
  const queue = createTodoQueue({ ledger, registry, now: () => clock.t, waitAlertMs: () => opts.waitAlertMs ?? MIN, ...(opts.cpuIdleSince ? { holder: { cpuIdleSince: opts.cpuIdleSince } } : {}), onFailure: () => "continue",
    dispatchOpts: { start: (() => { throw new Error("no worker expected"); }) as never } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const running = () => {
    const t = ledger.addTodo({ folder, project: "app", brief: "first", workClass: "interactive", createdBy: "operator" }, clock.t - 48 * MIN);
    const o = order(`q-${t.id}`, folder);
    ledger.recordOrder(o);
    ledger.updateTodo(t.id, { orderId: o.id, status: "running", startedAt: clock.t - 48 * MIN });
    registry.add(o, clock.t - 48 * MIN);
    registry.noteRun(o.id, { orderId: o.id, todoId: t.id });
    registry.noteProgress(o.id, clock.t);
    registry.attachControl(o.id, { active: () => true } as SessionControl);
    return { t, o };
  };
  const queued = (at = folder) => ledger.addTodo({ folder: at, project: "app", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  const holderOf = (id: number) => {
    const d: HolderDeps = { ledger, registry, thresholds: DEFAULT_LIVENESS_THRESHOLDS, longTurnAlertMs: 20 * MIN, queueHungHolderMs: 0 };
    return holdersText(readTodoWait(ledger, id)?.holder, d, clock.t, "worker");
  };
  const waitEvents = () => ledger.listEvents({ kind: "todo_wait" }).length;
  return { workRoot, folder, clock, deps, queue, running, queued, holderOf, waitEvents };
}

test("one held todo carries the same holder text on the wait line, /todo, the project view and the dispatch reply", async () => {
  const r = queueRig();
  const first = r.running();
  const reply = await r.queue.submit({ project: "app", brief: "second", workClass: "interactive" }, r.deps, 1);
  await r.queue.pump();
  const id = ledger.listTodos({}).find((t) => t.id !== first.t.id)!.id;
  const text = r.holderOf(id);
  expect(text).toContain(`held by #${first.t.id}`);
  expect(reply.toLowerCase()).toContain(text.toLowerCase());
  expect(r.queue.list("app")).toContain(text);
  const view = projectSummaries(projectDeps({ ledger, registry, cfg: {}, neoFolder: r.folder, read: (async () => undefined) as never }), r.clock.t, 10);
  expect(view.rows.map((row) => row.waits ?? "").join("\n")).toContain(text);
});

test("the stuck-todo alert carries the holder text of the wait line", async () => {
  const r = queueRig();
  const ghost = r.queued();
  ledger.recordOrder(order("ghost", r.folder));
  ledger.updateTodo(ghost.id, { orderId: "ghost" });
  ledger.requireTodoFinalization({ todoId: ghost.id, orderId: "ghost" }, r.clock.t);
  const next = r.queued();
  noteTodoWait(ledger, next.id, "exclusive_run", "Waiting: another run holds this project.", r.clock.t,
    [{ kind: "session", key: "order:ghost", orderId: "ghost", todoId: ghost.id, since: r.clock.t }]);
  r.clock.t += 2 * MIN;
  await r.queue.pump();
  const card = ledger.attentionRows("app", "verify").find((a) => a.kind === "todo_wait" && a.key === `todo:${next.id}`)!;
  const text = r.holderOf(next.id);
  expect(text).toContain(`#${ghost.id}`);
  expect(card.detail).toContain(text);
  expect(r.queue.list("app")).toContain(text);
});

test("an old wait record is filled at the next pass, and a holder's state change writes no new wait event", async () => {
  const r = queueRig();
  const first = r.running();
  const next = r.queued();
  noteTodoWait(ledger, next.id, "busy", "Waiting: a session is working in this project.", r.clock.t);
  await r.queue.pump();
  expect(readTodoWait(ledger, next.id)?.holder?.[0]).toMatchObject({ todoId: first.t.id });
  const events = r.waitEvents();
  const before = r.holderOf(next.id);
  r.clock.t += 30 * MIN; // working -> silent
  await r.queue.pump();
  expect(r.holderOf(next.id)).not.toBe(before);
  expect(r.waitEvents()).toBe(events);
});

test("a reload changes the reason and keeps the holder", async () => {
  const reload = { value: true };
  const r = queueRig({ reload });
  const first = r.running();
  // The holder runs in another folder (a full host), so the next pass reaches the reload hold.
  const other = join(r.workRoot, "other");
  mkdirSync(other);
  const next = r.queued(other);
  noteTodoWait(ledger, next.id, "host_capacity", "Waiting: every work slot on this host is in use.", r.clock.t,
    [{ kind: "session", key: `order:${first.o.id}`, orderId: first.o.id, todoId: first.t.id, since: r.clock.t }]);
  await r.queue.pump();
  const wait = readTodoWait(ledger, next.id)!;
  expect(wait.reason).toBe("engine reloading");
  expect(wait.holder?.[0]).toMatchObject({ todoId: first.t.id });
  expect(r.queue.list()).toContain(`held by #${first.t.id}`);
});

test("a commit finish in another folder of the repository is returned and named", async () => {
  const repo = mkdtempSync(join(root, "repo-"));
  const sh = (...a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  sh("init", "-q", "-b", "main"); sh("config", "user.email", "t@t"); sh("config", "user.name", "t");
  mkdirSync(join(repo, "a")); mkdirSync(join(repo, "b"));
  writeFileSync(join(repo, "a", "x.ts"), "x\n"); sh("add", "."); sh("commit", "-qm", "init");
  const r = queueRig({ folder: join(repo, "b") });
  const next = r.queued();
  const finish = createCommitFinish(join(repo, "a"), DEFAULT_COMMIT_FINISH_CFG);
  writeFileSync(join(repo, "a", "y.ts"), "y\n");
  finish.atSettle();
  try {
    await r.queue.pump();
    expect(readTodoWait(ledger, next.id)?.holder).toEqual([expect.objectContaining({ kind: "commit", key: `commit:${join(repo, "a")}` })]);
    expect(r.queue.list("app")).toContain("held by the commit finish in a ");
  } finally { finish.end(); }
});

test("a holder in a usage or API limit wait has its own state, never idle or finished", () => {
  for (const [kind, words] of [["rate_limit", "waiting for the usage limit to reset"], ["overloaded", "waiting to retry the API"]] as const) {
    for (const active of [false, true]) {
      ledger = openLedger(":memory:");
      registry = createRegistry();
      const { todo, o, ref } = run({ active: () => active }, NOW - 41 * MIN);
      ledger.updateTodo(todo.id, { status: "done" });
      ledger.recordEvent("api_retry", { orderId: o.id, at: NOW - MIN, data: { delayMs: 11 * MIN, kind } });
      const v = readHolder(ref, deps(), NOW);
      expect(v.state).toBe("limit");
      expect(holderText(v, "operator")).toContain(`held by #${todo.id} (${words}, resumes `);
      expect(holderText(v, "operator")).toContain(`/todo retry ${todo.id} resumes now`);
      expect(holderText(v, "worker")).not.toContain("/todo retry");
      expect(holderText(v, "operator")).not.toMatch(/between turns|finished/);
      expect(readHolder(ref, deps(), NOW + 20 * MIN).state).not.toBe("limit");
    }
  }
});

test("a long limit wait raises no alert", async () => {
  const r = queueRig();
  const first = r.running();
  const next = r.queued();
  noteTodoWait(ledger, next.id, "busy", "Waiting: a session is working in this project.", r.clock.t);
  r.clock.t += 60 * MIN;
  ledger.recordEvent("api_retry", { orderId: first.o.id, at: r.clock.t, data: { delayMs: 600 * MIN, kind: "rate_limit" } });
  await r.queue.pump();
  expect(r.holderOf(next.id)).toContain("usage limit");
  expect(ledger.attentionRows("app", "verify").filter((a) => a.kind === "todo_wait")).toEqual([]);
});

test("an older alert's Stop refuses the run of a holder that now waits for a limit", async () => {
  const r = queueRig();
  const first = r.running();
  let interrupts = 0;
  registry.attachControl(first.o.id, { active: () => true, interrupt: async () => void interrupts++ } as unknown as SessionControl);
  const next = r.queued();
  noteTodoWait(ledger, next.id, "busy", "Waiting: a session is working in this project.", r.clock.t);
  r.clock.t += 30 * MIN; // silent: the alert names it
  await r.queue.pump();
  const card = ledger.attentionRows("app", "verify").find((a) => a.kind === "todo_wait" && a.key === `todo:${next.id}`)!;
  const mark = JSON.parse(String(card.facts!.stop));
  ledger.recordEvent("api_retry", { orderId: first.o.id, at: r.clock.t, data: { delayMs: 600 * MIN, kind: "rate_limit" } });
  const out = await r.queue.stopHolder(next.id, mark, { kind: "operator", surface: "web" });
  expect(out.ok).toBe(false);
  expect(out.text).toContain("waits for an API limit");
  expect(interrupts).toBe(0);
});

// AC6 with a database connection: never auto-stopped, but its CPU still says whether it is busy.
function connectedRig() {
  let guard: ReturnType<typeof createHungHolderGuard> | undefined;
  const r = queueRig({ waitAlertMs: 10 * MIN, cpuIdleSince: (id) => guard?.cpuIdleSince(id) });
  const first = r.running();
  const stops: string[] = [];
  let ticks = 1;
  registry.attachControl(first.o.id, {
    followUp: () => {}, active: () => true, interrupt: async () => void stops.push("run"),
    tools: {
      provider: "claude", running: () => [{ toolUseId: "toolu_db", tool: "Bash", summary: "report", since: NOW }],
      stop: async (id: string) => (stops.push(id), { ok: true }), background: async () => ({ ok: false }),
    },
  } as unknown as SessionControl);
  guard = createHungHolderGuard({
    registry, ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, queueHungHolderMs: 60 * MIN, now: () => r.clock.t,
    proc: {
      list: () => [20], environ: () => "NEO_TOOL_USE_ID=toolu_db", cmdline: () => ["worker"], ppid: () => 5,
      cwd: () => undefined, cpuTicks: () => ticks, established: () => true,
    },
    docker: { get: async () => undefined }, signal: () => true, alive: () => false, sleep: async () => {},
    todoWaiting: (s) => s.id === first.o.id,
  });
  const next = r.queued();
  noteTodoWait(ledger, next.id, "busy", "Waiting: a session is working in this project.", r.clock.t);
  const card = () => ledger.attentionRows("app", "verify").find((a) => a.kind === "todo_wait" && a.key === `todo:${next.id}`);
  const run = async (minutes: number, busy: boolean) => {
    for (let i = 0; i < minutes; i++) {
      r.clock.t += MIN;
      if (busy) ticks++;
      await guard!.sweep();
      await r.queue.pump();
    }
  };
  return { r, next, stops, card, run };
}

test("a busy command with a database connection alerts only at longTurnAlertMs and is never stopped", async () => {
  const c = connectedRig();
  await c.run(19, true);
  expect(c.card()).toBeUndefined();
  await c.run(2, true);
  expect(c.card()!.detail).toContain("using CPU");
  await c.run(60, true);
  expect(c.stops).toEqual([]);
});

test("an idle command with a database connection alerts at 10 min as silent, never hung, never stopped", async () => {
  const c = connectedRig();
  await c.run(9, false);
  expect(c.card()).toBeUndefined();
  await c.run(2, false);
  expect(c.card()!.detail).toContain("has been silent");
  await c.run(70, false);
  expect(c.r.holderOf(c.next.id)).not.toContain("CPU");
  expect(c.stops).toEqual([]);
});
