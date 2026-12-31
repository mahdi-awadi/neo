import { test, expect } from "bun:test";
import { neoNotePath } from "../src/engine/context-policy";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { DEFAULT_PLANS_CFG, exactPlanHash, recordPlanReview, registerPlan } from "../src/engine/plans";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createApiCooldown } from "../src/engine/api-retry";
import { createApiWaits } from "../src/engine/api-wait";
import { dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { continuationBrief } from "../src/engine/context-policy";
import { createTodoQueue, projectBusy, todoTitle } from "../src/engine/todo-queue";
import { requestStop } from "../src/engine/run-stop";
import { listOpen } from "../src/engine/attention";
import { waitForObservation } from "./helpers/observe";

const settle = () => new Promise((r) => setTimeout(r, 25));

/** A fake worker run whose end the test controls. */
function fakeRuns() {
  const runs: Array<{ task: string; finish: (r: RunResult) => void }> = [];
  const start = (order: { task: string }, handlers: RunHandlers, deps: import("../src/engine/session-runner").RunDeps) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = (r) => {
      if (r.sessionId) handlers.onEvent?.("worker_context_launch", { sdkSessionId: r.sessionId, provider: deps.provider ?? "subscription", model: deps.model, effort: deps.effort, orderSize: deps.orderSize, contextTokens: deps.contextTokens });
      res(r);
    }));
    runs.push({ task: order.task, finish });
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  return { runs, start };
}

function gitProject(dir: string): void {
  const sh = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@t");
  sh("config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh("add", ".");
  sh("commit", "-qm", "init");
}

function setup(opts: { onFailure?: "continue" | "pause"; uncommitted?: (folder: string) => string[] | undefined; onDone?: (t: { id: number; status: string }) => void; git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-todo-"));
  mkdirSync(join(root, "eticket-v3"));
  if (opts.git) gitProject(join(root, "eticket-v3"));
  mkdirSync(join(root, "waselni"));
  const replies: Array<{ text: string; project?: string; priority?: string }> = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const deps: DispatchDeps = {
    ledger,
    registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text, project, priority) => void replies.push({ text, project, priority }),
    askApproval: async () => "deny",
    workRoot: root,
    ...(opts.git ? { commitFinish: DEFAULT_COMMIT_FINISH_CFG } : {}),
  };
  const { runs, start } = fakeRuns();
  const queue = createTodoQueue({
    ledger,
    registry,
    onFailure: () => opts.onFailure ?? "continue",
    dispatchOpts: { start: start as never, now: () => 1_000 },
    ...(opts.uncommitted ? { uncommitted: opts.uncommitted } : {}),
    ...(opts.onDone ? { onDone: opts.onDone } : {}),
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  return { root, replies, ledger, registry, deps, queue, runs };
}

const ok = (summary = "all green"): RunResult => ({ ok: true, sessionId: "s1", summary, costUsd: 0 });
const bad = (summary = "boom"): RunResult => ({ ok: false, sessionId: "", summary, costUsd: 0 });

// --- the ledger store -------------------------------------------------------------------------

test("queue folder selection skips unrelated lanes and preserves project order across lanes", () => {
  const ledger = openLedger(":memory:");
  const add = (name: string, lane: "main" | "side") => ledger.addTodo({
    project: name, folder: `/home/${name}`, brief: lane, lane, laneKind: lane === "side" ? "ops" : undefined,
    workClass: "interactive", createdBy: "operator",
  }, 1);
  add("p", "main");
  add("q", "side");
  add("r", "main");
  const side = add("p", "side");
  expect(ledger.queuedTodoFolders()).toEqual(["/home/p", "/home/q", "/home/r"]);
  expect(ledger.queuedTodoFolders("main")).toEqual(["/home/p", "/home/r"]);
  expect(ledger.queuedTodoFolders("side")).toEqual(["/home/p", "/home/q"]);
  ledger.updateTodo(side.id, { status: "running" });
  expect(ledger.queuedTodoFolders("side")).toEqual(["/home/q"]);
});

test("capacity counts only running rows and separates main work, operator and customer side lanes", () => {
  const ledger = openLedger(":memory:");
  const running = (project: string, lane: "main" | "side", createdBy: "operator" | "company" | "customer") => {
    const todo = ledger.addTodo({ project, folder: `/home/${project}`, brief: lane, lane, laneKind: lane === "side" ? "read-only" : undefined,
      workClass: "interactive", createdBy }, 1);
    ledger.updateTodo(todo.id, { status: "running" });
    return todo.id;
  };
  running("p", "main", "operator");
  running("p", "side", "operator");
  running("p", "side", "company");
  const customer = running("p", "side", "customer");
  running("q", "side", "customer");
  ledger.addTodo({ project: "p", folder: "/home/p", brief: "waiting", workClass: "interactive", createdBy: "operator" }, 1);
  expect(ledger.runningTodoCounts("/home/p")).toEqual({ host: 5, main: 1, side: 2, customer: 1 });
  ledger.updateTodo(customer, { status: "waiting" });
  expect(ledger.runningTodoCounts("/home/p")).toEqual({ host: 4, main: 1, side: 2, customer: 0 });
  expect(ledger.runningTodoCounts("/home/q")).toEqual({ host: 4, main: 0, side: 0, customer: 1 });
});

test("a main-only backlog does not load side work on every pump", async () => {
  const { queue, ledger, root } = setup();
  for (const project of ["eticket-v3", "waselni"]) {
    const folder = join(root, project);
    ledger.setTodoPaused(folder, "held");
    ledger.addTodo({ project, folder, brief: "main", workClass: "interactive", createdBy: "operator" }, 1);
  }
  const list = ledger.listTodos;
  let sideReads = 0;
  ledger.listTodos = opts => {
    if (opts.lane === "side") sideReads++;
    return list(opts);
  };
  await queue.pump();
  await queue.pump();
  expect(sideReads).toBe(0);
  expect(ledger.queuedTodoFolders()).toHaveLength(2);
});

test("ledger: todos are durable, numbered, and ordered by position within a project", () => {
  const ledger = openLedger(":memory:");
  const a = ledger.addTodo({ project: "p", folder: "/home/p", brief: "one", workClass: "interactive", createdBy: "operator" }, 10);
  const b = ledger.addTodo({ project: "p", folder: "/home/p", brief: "two", workClass: "interactive", createdBy: "operator" }, 11);
  const c = ledger.addTodo({ project: "p", folder: "/home/p", brief: "three", team: "frontend-backend", workClass: "background", createdBy: "company" }, 12);
  expect([a.id, b.id, c.id]).toEqual([1, 2, 3]);
  expect(ledger.listTodos({ folder: "/home/p", statuses: ["queued"] }).map((t) => t.brief)).toEqual(["one", "two", "three"]);
  expect(c.team).toBe("frontend-backend");
  expect(c.createdBy).toBe("company");

  ledger.moveTodo(c.id, 1);
  expect(ledger.listTodos({ folder: "/home/p", statuses: ["queued"] }).map((t) => t.brief)).toEqual(["three", "one", "two"]);

  ledger.updateTodo(a.id, { status: "running", orderId: "o-1", startedAt: 20 });
  expect(ledger.todoByOrder("o-1")?.id).toBe(a.id);
  expect(ledger.queuedTodoFolders()).toEqual(["/home/p"]);

  ledger.setTodoPaused("/home/p", "#1 failed", 30);
  expect(ledger.todoPaused("/home/p")?.reason).toBe("#1 failed");
  ledger.setTodoPaused("/home/p", null);
  expect(ledger.todoPaused("/home/p")).toBeUndefined();
});

// --- AC1/AC2: idle runs now, busy is queued ------------------------------------------------------

test("a brief to an idle project runs now and is tracked as a running todo", async () => {
  const { queue, ledger, runs } = setup();
  const out = await queue.submit({ project: "eticket-v3", brief: "fare step UI", workClass: "interactive" }, queue.launcher()!.deps, 1);
  expect(out).toContain("dispatched to eticket-v3");
  expect(out).toContain("#1");
  expect(runs).toHaveLength(1);
  const [t] = ledger.listTodos({});
  expect(t).toMatchObject({ id: 1, status: "running", project: "eticket-v3", createdBy: "operator" });
  expect(t.orderId).toBeTruthy();
});

test("a brief to a busy project is queued with its number and position, and nothing new starts", async () => {
  const { queue, ledger, runs, replies } = setup();
  const { deps } = queue.launcher()!;
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  const second = await queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  const third = await queue.submit({ project: "eticket-v3", brief: "third", workClass: "interactive" }, deps, 1);
  expect(second).toContain("queued as #2 for eticket-v3, position 1");
  expect(third).toContain("queued as #3 for eticket-v3, position 2");
  expect(runs).toHaveLength(1); // never pushed into the running session, never a second run
  expect(ledger.listTodos({ statuses: ["queued"] }).map((t) => t.brief)).toEqual(["second", "third"]);
  expect(replies.some((r) => r.text.includes("queued #2"))).toBe(true);
});

test("a stalled queue acknowledgement cannot delay a durable submission or cause a caller to resubmit", async () => {
  const { queue, deps, ledger } = setup();
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  const sent = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  deps.reply = (_chat, text) => {
    if (text.includes("queued #2")) { sent.resolve(); return hold.promise; }
  };
  let answer = "";
  const incoming = queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1)
    .then(text => { answer = text; });
  try {
    await Promise.race([incoming, sent.promise]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ledger.listTodos({ statuses: ["queued"] })).toHaveLength(1);
    expect(answer).toContain("queued as #2");
  } finally {
    hold.resolve();
    await incoming;
  }
});

test("a stalled start notice cannot hold another project's turn in the same pump", async () => {
  const { queue, ledger, deps, root, runs } = setup();
  for (const project of ["eticket-v3", "waselni"]) {
    ledger.addTodo({ project, folder: join(root, project), brief: project, workClass: "interactive", createdBy: "operator" });
  }
  const hold = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const starts: string[] = [];
  deps.reply = (_chat, text) => {
    if (text.includes("(from the queue)")) {
      starts.push(text);
      first.resolve();
      return hold.promise;
    }
  };
  const pump = queue.pump();
  try {
    await Promise.race([pump, first.promise]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ledger.listTodos({ statuses: ["queued"] })).toHaveLength(0);
    expect(starts).toHaveLength(2);
    expect(runs).toHaveLength(2);
  } finally {
    hold.resolve();
    await pump;
  }
});

test("two briefs for an idle project in the same instant: the first runs, the second waits", async () => {
  const { queue, runs } = setup();
  const { deps } = queue.launcher()!;
  const [a, b] = await Promise.all([
    queue.submit({ project: "eticket-v3", brief: "a", workClass: "interactive" }, deps, 1),
    queue.submit({ project: "eticket-v3", brief: "b", workClass: "interactive" }, deps, 1),
  ]);
  expect(a).toContain("dispatched");
  expect(b).toContain("queued as #2");
  expect(runs).toHaveLength(1);
});

test("an unknown project is refused exactly as before and creates no todo", async () => {
  const { queue, ledger } = setup();
  const out = await queue.submit({ project: "nope", brief: "x", workClass: "interactive" }, queue.launcher()!.deps, 1);
  expect(out).toContain('No project or desk named "nope"');
  expect(ledger.listTodos({})).toHaveLength(0);
});

test("a held brief to an idle project is refused as before (cooldown) and creates no todo", async () => {
  const { queue, ledger, deps } = setup();
  const cooldown = createApiCooldown({ cooldownMs: 60_000 });
  cooldown.note("rate_limit", 1_000);
  const out = await queue.submit({ project: "eticket-v3", brief: "x", workClass: "interactive" }, { ...deps, cooldown }, 1);
  expect(out).not.toContain("dispatched");
  expect(ledger.listTodos({})).toHaveLength(0);
});

test("a signed todo stays retryable on cooldown, then queues once without clearing an operator pause", async () => {
  const { root, ledger, deps, queue, registry, runs } = setup();
  const { createWebApp } = await import("../src/frontends/web");
  const { loadConfig } = await import("../src/config");
  const { openAdminStore } = await import("../src/engine/admin");
  const { createSessionStore } = await import("../src/engine/web-session");
  const { readTriggersCfg } = await import("../src/engine/triggers");
  const { createHash } = await import("node:crypto");
  const token = crypto.randomUUID();
  const triggers = readTriggersCfg({ enabled: true, list: [{
    name: "incoming", kind: "email", tokenSha256: createHash("sha256").update(token).digest("hex"),
    senders: ["ops@example.test"], action: { todo: { project: "eticket-v3" } },
  }] });
  const app = createWebApp({
    engine: { cfg: { ...loadConfig(root), triggers }, registry, ledger, meter: deps.meter, trust: deps.trust, todo: queue },
    botToken: "1:x", botUsername: "neo_bot", sessions: createSessionStore({ secret: crypto.randomUUID(), ttlSec: 100 }),
    admin: openAdminStore(":memory:"),
  });
  const post = () => app.fetch(new Request("http://fixture/hooks/incoming", {
    method: "POST", body: JSON.stringify({ from: "ops@example.test", messageId: "<signed@fixture>", subject: "Do not copy" }),
    headers: { authorization: "Bearer " + token },
  }));
  deps.cooldown = createApiCooldown({ cooldownMs: 60_000 });
  deps.cooldown.note("rate_limit", 1000);
  expect((await post()).status).toBe(503);
  expect(ledger.listEvents({ kind: "trigger_failed" })).toHaveLength(1);
  expect(ledger.listTodos({})).toHaveLength(0);
  deps.cooldown = undefined;
  const folder = join(root, "eticket-v3");
  ledger.setTodoPaused(folder, "operator pause", 1000);
  expect((await post()).status).toBe(202);
  expect((await post()).status).toBe(200);
  expect(ledger.todoPaused(folder)?.reason).toBe("operator pause");
  expect(ledger.listTodos({ folder })).toHaveLength(1);
  expect(ledger.listTodos({ folder })[0]?.brief).not.toContain("Do not copy");
  expect(ledger.listEvents({ kind: "trigger_fired" })[0]?.data?.result).toBe("accepted todo #1");
  expect(runs.length).toBe(0);
});

// --- AC3: release on completion ------------------------------------------------------------------

test("when the running todo completes, its result goes out first, then the next todo starts with one line", async () => {
  const { queue, ledger, runs, replies } = setup();
  const { deps } = queue.launcher()!;
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "fare step UI\nwith details", workClass: "interactive" }, deps, 1);
  runs[0].finish(ok());
  await settle();

  expect(runs).toHaveLength(2);
  expect(runs[1].task).toContain("fare step UI");
  expect(ledger.todoById(1)).toMatchObject({ status: "done", result: "all green" });
  expect(ledger.todoById(2)?.status).toBe("running");

  const finished = replies.findIndex((r) => r.text.includes("finished"));
  const line = replies.findIndex((r) => r.text === "eticket-v3: done #1, starting #2 [big] 'fare step UI'");
  expect(finished).toBeGreaterThanOrEqual(0);
  expect(line).toBeGreaterThan(finished); // the result reached the operator first
  expect(replies.filter((r) => r.text.startsWith("→ dispatching")).length).toBe(1); // no duplicate start line

  // the dispatcher's result says what the queue does next
  const report = ledger.pendingDispatcherReports().map((r) => r.text).join("\n");
  expect(report).toContain("[dispatch result] eticket-v3: all green");
  expect(report).toContain("next: #2");
});

test("a completion with an empty queue sends no extra queue line", async () => {
  const { queue, runs, replies } = setup();
  await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, queue.launcher()!.deps, 1);
  runs[0].finish(ok());
  await settle();
  expect(replies.some((r) => r.text.includes("done #1"))).toBe(false);
});

// P4 Task 4.4 (spec §8.6): work left uncommitted after a todo is said once and becomes an item.
test("a todo that leaves uncommitted files says so in its line and raises a high `dirty` item", async () => {
  const { queue, runs, replies, ledger, root } = setup({ uncommitted: () => ["src/a.ts", "src/b.ts", "README.md"] });
  await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, queue.launcher()!.deps, 1);
  runs[0].finish(ok());
  await settle();
  expect(replies.some((r) => r.text === "eticket-v3: done #1 — left 3 uncommitted files")).toBe(true);
  const [item] = listOpen(ledger, { now: 2_000 });
  expect(item).toMatchObject({ project: "eticket-v3", folder: join(root, "eticket-v3"), source: "git", kind: "dirty", key: join(root, "eticket-v3"), severity: "high" });
  expect(item!.detail).toContain("src/a.ts");
});

// eticket-v3 #1850 (3 Dec 2026): "left 56 uncommitted files" counted older untracked folders the run never
// touched. When the run knows its own changes (the commit finish's baseline), only those count.
test("the run's own uncommitted files decide the count, not every dirty file in the folder", async () => {
  const { queue, runs, replies, root } = setup({ git: true, uncommitted: () => Array.from({ length: 56 }, (_, i) => `old/evidence-${i}.txt`) });
  writeFileSync(join(root, "eticket-v3", "old-evidence.txt"), "from an earlier task\n"); // dirty before the run
  await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, queue.launcher()!.deps, 1);
  await settle();
  runs[0].finish(ok());
  await settle();
  expect(replies.some((r) => r.text.includes("uncommitted"))).toBe(false);
});

test("own uncommitted files are counted and listed", async () => {
  const { queue, runs, replies, ledger, root } = setup({ git: true, uncommitted: () => ["old-evidence.txt", "a2.ts"] });
  writeFileSync(join(root, "eticket-v3", "old-evidence.txt"), "from an earlier task\n");
  await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, queue.launcher()!.deps, 1);
  await settle();
  writeFileSync(join(root, "eticket-v3", "a2.ts"), "the run's own work\n");
  runs[0].finish(ok());
  await settle();
  expect(replies.some((r) => r.text === "eticket-v3: done #1 — left 1 uncommitted file")).toBe(true);
  expect(listOpen(ledger, { now: 2_000 })[0]!.detail).not.toContain("old-evidence.txt");
});

test("a clean end or an unreadable git raises nothing", async () => {
  for (const uncommitted of [() => [], () => undefined]) {
    const { queue, runs, replies, ledger } = setup({ uncommitted });
    await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, queue.launcher()!.deps, 1);
    runs[0].finish(ok());
    await settle();
    expect(replies.some((r) => r.text.includes("uncommitted"))).toBe(false);
    expect(listOpen(ledger, { now: 2_000 })).toEqual([]);
  }
});

test("failure policy continue: a failed todo is reported and the next one starts", async () => {
  const { queue, ledger, runs, replies } = setup({ onFailure: "continue" });
  const { deps } = queue.launcher()!;
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  runs[0].finish(bad());
  await settle();
  expect(ledger.todoById(1)).toMatchObject({ status: "failed", result: "boom" });
  expect(runs).toHaveLength(2);
  expect(replies.some((r) => r.text === "eticket-v3: #1 failed, starting #2 [big] 'second'")).toBe(true);
});

test("failure policy pause: a failed todo pauses the queue and the next one waits", async () => {
  const { queue, ledger, runs, replies } = setup({ onFailure: "pause" });
  const { deps } = queue.launcher()!;
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  runs[0].finish(bad());
  await settle();
  expect(runs).toHaveLength(1);
  expect(ledger.todoById(2)?.status).toBe("queued");
  expect(ledger.todoPaused(join(queue.launcher()!.deps.workRoot!, "eticket-v3"))).toBeDefined();
  expect(replies.some((r) => r.text.includes("#1 failed") && r.text.includes("queue paused") && r.text.includes("1 waiting"))).toBe(true);
  const report = ledger.pendingDispatcherReports().map((r) => r.text).join("\n");
  expect(report).toContain("queue paused");

  // resume releases it
  expect(queue.resume("eticket-v3")).toContain("resumed");
  await settle();
  expect(runs).toHaveLength(2);
  expect(ledger.todoById(2)?.status).toBe("running");
});

// --- AC4: restart -------------------------------------------------------------------------------

// ADR-0027 amends ADR-0008: a todo cut short by a restart is kept as `retry`, not failed.
test("boot recovery: a running todo is kept to retry with where it stopped; queued ones resume in order", async () => {
  const { queue, ledger, runs } = setup();
  const folder = join(queue.launcher()!.deps.workRoot!, "eticket-v3");
  const a = ledger.addTodo({ project: "eticket-v3", folder, brief: "was running", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(a.id, { status: "running", orderId: "dead", startedAt: 2 });
  ledger.addTodo({ project: "eticket-v3", folder, brief: "next one", workClass: "interactive", createdBy: "operator" }, 3);
  ledger.addTodo({ project: "eticket-v3", folder, brief: "after that", workClass: "interactive", createdBy: "operator" }, 4);

  expect(queue.recover({ now: 100, lastCommit: () => "abc123 wip (1 min ago)" })).toBe(1);
  expect(ledger.todoById(a.id)?.status).toBe("retry");
  expect(ledger.todoById(a.id)?.result).toContain("engine restart");
  expect(ledger.todoById(a.id)?.result).toContain("abc123");

  await queue.pump();
  await settle();
  expect(runs).toHaveLength(1);
  expect(runs[0].task).toContain("next one");
});

test("pump holds while the engine drains, and creates no refusal noise", async () => {
  const { queue, ledger, deps, runs } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  ledger.addTodo({ project: "eticket-v3", folder, brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  queue.setLauncher(() => ({ deps: { ...deps, lifecycle: { draining: () => true } }, replyChat: 1 }));
  await queue.pump();
  expect(runs).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");
  expect(ledger.listEvents({ kind: "dispatch_refused" })).toHaveLength(0);
});

test("a queued todo whose folder vanished fails at release and the next one starts", async () => {
  const { queue, ledger, deps, runs } = setup();
  ledger.addTodo({ project: "gone", folder: join(deps.workRoot!, "gone"), brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  await queue.pump();
  expect(ledger.todoById(1)?.status).toBe("failed");
  expect(runs).toHaveLength(0);
});

// --- busy detection -----------------------------------------------------------------------------

test("an unrelated todo waits through a warm session then starts fresh", async () => {
  const { queue, ledger, registry, deps, runs } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  const s = registry.add({ id: "op", source: "neo", folder, task: "op work", chatId: 1, createdAt: 0 }, 0);
  let active = true;
  const pushed: string[] = [];
  registry.attachControl(s.id, { followUp: (t: string) => void pushed.push(t), interrupt: async () => {}, queued: () => 0, active: () => active, closed: () => false });
  expect(projectBusy(registry, folder)).toBe(true);

  const out = await queue.submit({ project: "eticket-v3", brief: "follow on", workClass: "interactive" }, deps, 1);
  expect(out).toContain("queued as #1");
  expect(pushed).toHaveLength(0);

  active = false;
  await queue.pump();
  expect(pushed).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");
  registry.setStatus(s.id, "idle");
  await queue.pump();
  expect(ledger.todoById(1)?.status).toBe("queued"); // the old control is still attached
  expect(registry.getControl(s.id)).toBeDefined();
  registry.detachControl(s.id);
  await queue.pump();
  await waitForObservation("separate queued worker", () => runs.length === 1);
  expect(ledger.todoById(1)?.status).toBe("running");
  expect(ledger.todoById(1)?.orderId).not.toBe(s.id);
  expect(registry.list().map(s => s.name)).toEqual(["eticket-v3"]);
});

test("queue receipts identify approval and background waits even between turns", async () => {
  for (const approval of [true, false]) {
    const { queue, ledger, registry, deps, replies, runs } = setup();
    const folder = join(deps.workRoot!, "eticket-v3");
    const s = registry.add({ id: "op", source: "neo", folder, task: "op work", chatId: 1, createdAt: 0 }, 0);
    registry.setStatus(s.id, "running");
    let active = true, delivered = 0;
    registry.attachControl(s.id, {
      followUp() { delivered++; }, interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false,
      tools: {
        provider: "claude", running: () => [],
        liveBackground: () => active ? [{ toolUseId: "private-id", taskId: "private-task" }] : [],
        stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
      },
    });
    if (approval) registry.noteBlocked(s.id, { kind: "approval", label: "private-command", since: 1 });
    const out = await queue.submit({ project: "eticket-v3", brief: "build the mocks", workClass: "interactive" }, deps, 1);
    const expected = approval ? "Allow or Deny" : "background task";
    expect(out).toContain("queued as #1");
    expect(out).toContain(expected);
    expect(replies.some(r => r.text.includes(expected))).toBe(true);
    expect(out + JSON.stringify(replies)).not.toContain("private-");
    await queue.pump();
    expect(queue.list()).toContain(expected);
    expect(ledger.todoById(1)?.status).toBe("queued");
    expect(delivered).toBe(0);
    registry.noteBlocked(s.id, undefined);
    active = false;
    await queue.pump();
    expect(delivered).toBe(0);
    expect(ledger.todoById(1)?.status).toBe("queued");
    registry.setStatus(s.id, "idle");
    registry.detachControl(s.id);
    await queue.pump();
    await waitForObservation("fresh worker after session hold", () => runs.length === 1);
  }
});

test("a todo behind a big plan waits for the held worker to finish", async () => {
  const { queue, ledger, registry, deps, runs } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  const s = registry.add({ id: "op", source: "neo", folder, task: "op work", chatId: 1, createdAt: 0 }, 0);
  registry.setStatus(s.id, "running");
  let held: string | undefined = "docs/superpowers/plans/master.md";
  const pushed: string[] = [];
  registry.attachControl(s.id, { followUp: (t: string) => void pushed.push(t), interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false, held: () => held });
  expect(projectBusy(registry, folder)).toBe(true);

  const out = await queue.submit({ project: "eticket-v3", brief: "build the mocks", workClass: "interactive" }, deps, 1);
  expect(out).toContain("queued as #1");
  expect(out).toContain("held at its big plan docs/superpowers/plans/master.md"); // the operator must act, not wait
  await queue.pump();
  expect(pushed).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");

  held = undefined;
  await queue.pump();
  expect(pushed).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");
  registry.setStatus(s.id, "idle");
  registry.detachControl(s.id);
  await queue.pump();
  await waitForObservation("fresh worker after plan holder ended", () => runs.length === 1);
});

// --- AC5: control --------------------------------------------------------------------------------

test("control: cancel a queued todo, refuse to cancel a running one, move one up, pause absorbs new briefs", async () => {
  const { queue, ledger, deps, runs } = setup();
  await queue.submit({ project: "eticket-v3", brief: "run", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "a", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "b", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "c", workClass: "interactive" }, deps, 1);

  expect(queue.cancel(1)).toContain("running");
  expect(ledger.todoById(1)?.status).toBe("running");
  expect(queue.cancel(3)).toContain("cancelled #3");
  expect(ledger.todoById(3)?.status).toBe("cancelled");
  expect(queue.up(4)).toContain("position 1");
  expect(ledger.listTodos({ statuses: ["queued"] }).map((t) => t.brief)).toEqual(["c", "a"]);
  expect(queue.move(4, 2)).toContain("position 2");
  expect(ledger.listTodos({ statuses: ["queued"] }).map((t) => t.brief)).toEqual(["a", "c"]);

  // a paused queue holds even a free project
  expect(queue.pause("waselni")).toContain("paused");
  const out = await queue.submit({ project: "waselni", brief: "w", workClass: "interactive" }, deps, 1);
  expect(out).toContain("queued as");
  expect(out).toContain("paused");
  expect(runs).toHaveLength(1);
});

test("list renders running + queued per project, and a single project's recent history", async () => {
  const { queue, deps, runs } = setup();
  await queue.submit({ project: "eticket-v3", brief: "fare step UI", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "seat map", workClass: "interactive" }, deps, 1);
  const all = queue.list();
  expect(all).toContain("eticket-v3");
  expect(all).toContain("▶ #1 [big] running");
  expect(all).toContain("1. #2 [big] seat map");
  runs[0].finish(ok());
  await settle();
  const one = queue.list("eticket-v3");
  expect(one).toContain("✓ #1 [big] done");
  expect(one).toContain("▶ #2 [big] running");
  expect(queue.list("waselni")).toContain("empty");
});

test("todoTitle is the first non-empty line, bounded", () => {
  expect(todoTitle("\n  fare step UI \nmore")).toBe("fare step UI");
  expect(todoTitle("x".repeat(200)).length).toBeLessThanOrEqual(60);
});

// --- wiring: the company's tools, the /todo command, the dashboard, config ------------------------

import { neoMcpServers } from "../src/engine/dispatch";
import { handleCommand, telegramCommands } from "../src/engine/commands";
import { dashboardSnapshot } from "../src/engine/dashboard";
import { loadConfig } from "../src/config";

function tool(servers: Record<string, unknown>, name: string) {
  const neo = servers.neo as { instance: { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text?: string }> }> }> } };
  const h = neo.instance._registeredTools[name]?.handler;
  return h ? async (a: Record<string, unknown>) => (await h(a, {})).content[0]?.text ?? "" : undefined;
}

test("the company's dispatch tool goes through the queue; a todo tool lists and controls it", async () => {
  const { queue, deps, runs } = setup();
  const servers = neoMcpServers({ ...deps, todo: queue }, 1, { dispatch: true, workClass: "interactive", folder: "/tmp/agent" });
  const dispatch = tool(servers, "dispatch")!;
  const todo = tool(servers, "todo")!;
  expect(await dispatch({ project: "eticket-v3", task: "first" })).toContain("dispatched to eticket-v3");
  expect(await dispatch({ project: "eticket-v3", task: "second" })).toContain("queued as #2 for eticket-v3, position 1");
  expect(await todo({ action: "add", project: "eticket-v3", task: "third" })).toContain("queued as #3");
  expect(runs).toHaveLength(1);
  expect(await todo({ action: "list" })).toContain("1. #2 [big] second");
  expect(await todo({ action: "reorder", id: 3, position: 1 })).toContain("position 1");
  expect(await todo({ action: "cancel", id: 2 })).toContain("cancelled #2");
  expect(await todo({ action: "pause", project: "eticket-v3" })).toContain("paused");
  expect(await todo({ action: "resume", project: "eticket-v3" })).toContain("resumed");
  expect(await todo({ action: "list", project: "eticket-v3" })).toContain("#3 [big] third");
  expect(await todo({ action: "cancel" })).toContain("needs");
});

test("only the company gets the todo tool", () => {
  const { queue, deps } = setup();
  const project = neoMcpServers({ ...deps, todo: queue }, 1, { dispatch: false, folder: "/tmp/x" });
  expect(tool(project, "todo")).toBeUndefined();
});

test("/todo commands: list all, one project, cancel, up, pause, resume", async () => {
  const { queue, deps, ledger, registry } = setup();
  await queue.submit({ project: "eticket-v3", brief: "run", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "a", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "b", workClass: "interactive" }, deps, 1);
  const cmd = (t: string) => handleCommand(t, 1, { registry, ledger, trust: deps.trust, todo: queue })!.text;
  expect(cmd("/todo")).toContain("▶ #1 [big] running");
  expect(cmd("/todo eticket-v3")).toContain("2. #3 [big] b");
  expect(cmd("/todo up 3")).toContain("position 1");
  expect(cmd("/todo cancel 2")).toContain("cancelled #2");
  expect(cmd("/todo pause eticket-v3")).toContain("paused");
  expect(cmd("/todo resume eticket-v3")).toContain("resumed");
  expect(cmd("/todo up x")).toContain("Usage");
  expect(handleCommand("/todo", 1, { registry, ledger, trust: deps.trust })!.text).toContain("unavailable");
  expect(telegramCommands().some((c) => c.command === "todo")).toBe(true);
});

test("the dashboard snapshot carries the todo queues", async () => {
  const { queue, deps, ledger, registry } = setup();
  await queue.submit({ project: "eticket-v3", brief: "run", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "next", workClass: "interactive" }, deps, 1);
  const snap = dashboardSnapshot({ registry, ledger, chatId: 1, reposRoot: "/nonexistent" });
  expect(snap.todos.map((t) => [t.id, t.status, t.position])).toEqual([
    [1, "running", 0],
    [2, "queued", 1],
  ]);
  expect(snap.todos[1]).toMatchObject({ project: "eticket-v3", title: "next" });
});

test("config todoOnFailure defaults to continue, accepts pause, and fails closed to continue", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-cfg-"));
  expect(loadConfig(dir).todoOnFailure).toBe("continue");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ todoOnFailure: "pause" }));
  expect(loadConfig(dir).todoOnFailure).toBe("pause");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ todoOnFailure: "explode" }));
  expect(loadConfig(dir).todoOnFailure).toBe("continue");
});

// --- code-review pass (2026-10-04) --------------------------------------------------------------

test("a run that throws while starting keeps its todo to retry, frees the project and starts the next", async () => {
  const { queue, ledger, deps, registry } = setup();
  let calls = 0;
  const started: string[] = [];
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const q2 = createTodoQueue({
    ledger,
    registry,
    onFailure: () => "continue",
    dispatchOpts: {
      now: () => 1_000,
      start: ((order: { task: string }) => {
        calls++;
        if (calls === 1) throw new Error("worker failed to launch");
        started.push(order.task);
        return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done: new Promise(() => {}) };
      }) as never,
    },
  });
  q2.setLauncher(() => ({ deps, replyChat: 1 }));
  await q2.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await q2.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  await settle();
  expect(ledger.todoById(1)).toMatchObject({ status: "retry", failure: "launch" }); // ADR-0027: a launch failure is transient
  expect(ledger.todoById(1)?.result).toContain("worker failed to launch");
  expect(ledger.todoById(2)?.status).toBe("running");
  expect(started).toHaveLength(1);
  expect(started[0]).toContain("second");
});

test("cancel refuses a running todo whose run is still live, even in the gap after the session went idle", async () => {
  const { queue, ledger, registry, deps, runs } = setup();
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  // The run's session reads idle (dispatch marks it idle before the result goes out) but its end
  // has not reached the queue yet.
  const s = registry.findByFolder(join(deps.workRoot!, "eticket-v3"))!;
  registry.setStatus(s.id, "idle");
  expect(queue.cancel(1)).toContain("running");
  expect(ledger.todoById(1)?.status).toBe("running");
  runs[0].finish(ok());
  await settle();
  expect(ledger.todoById(1)?.status).toBe("done");
  expect(runs).toHaveLength(2); // the next one still started on settle
});

test("cancelling a stale running todo (no live run) releases the next one at once", async () => {
  const { queue, ledger, deps, runs } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  const a = ledger.addTodo({ project: "eticket-v3", folder, brief: "stale", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(a.id, { status: "running", orderId: "gone", startedAt: 2 });
  ledger.addTodo({ project: "eticket-v3", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, 3);
  expect(queue.cancel(a.id)).toContain("cancelled");
  await settle();
  expect(runs).toHaveLength(1);
  expect(runs[0].task).toContain("next");
});

test("/todo parsing: verbs ignore case, ids are plain digits (optional #), extra words are refused", async () => {
  const { queue, deps, ledger, registry } = setup();
  await queue.submit({ project: "eticket-v3", brief: "run", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "a", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "b", workClass: "interactive" }, deps, 1);
  const cmd = (t: string) => handleCommand(t, 1, { registry, ledger, trust: deps.trust, todo: queue })!.text;
  expect(cmd("/todo cancel 0x2")).toContain("Usage");
  expect(cmd("/todo cancel 2e0")).toContain("Usage");
  expect(cmd("/todo cancel 2 3")).toContain("Usage");
  expect(cmd("/todo pause eticket-v3 now")).toContain("Usage");
  expect(ledger.todoById(2)?.status).toBe("queued");
  expect(cmd("/todo UP #3")).toContain("position 1");
  expect(cmd("/todo Cancel #2 duplicate of the first")).toContain("cancelled #2");
  expect(ledger.todoById(2)?.result).toBe("cancelled: duplicate of the first"); // plan v2 R.5
});

test("/todo clear: a whole project's waiting todos, or the chosen ids; a running todo is never cleared", async () => {
  const { queue, deps, ledger, registry } = setup();
  for (const b of ["run", "a", "b", "c"]) await queue.submit({ project: "eticket-v3", brief: b, workClass: "interactive" }, deps, 1);
  const cmd = (t: string) => handleCommand(t, 1, { registry, ledger, trust: deps.trust, todo: queue })!.text;
  expect(ledger.todoById(1)?.status).toBe("running");
  expect(cmd("/todo clear")).toContain("Usage");
  expect(cmd("/todo clear 1")).toContain("Nothing to clear"); // running: left alone
  expect(cmd("/todo clear 2 9")).toContain("cleared 1: #2");
  expect(ledger.todoById(2)?.status).toBe("cancelled");
  expect(cmd("/todo clear eticket-v3")).toContain("cleared 2: #3 #4");
  expect(ledger.todoById(1)?.status).toBe("running");
  expect(cmd("/todo clear eticket-v3")).toContain("No waiting todos");
});

// ADR-0021: a todo handed off at a safe checkpoint is not finished — its continuation goes to the
// head of the project's queue and starts at once, from the handoff note.
test("a checkpoint continuation becomes the next todo at the head of the queue and starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-todo-"));
  const folder = join(root, "eticket-v3");
  mkdirSync(folder);
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q");
  writeFileSync(join(folder, "a.txt"), "1");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  const ledger = openLedger(":memory:");
  ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  const registry = createRegistry();
  const replies: string[] = [];
  const deps: DispatchDeps = {
    ledger,
    registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text),
    askApproval: async () => "deny",
    workRoot: root,
    contextPolicy: { sweetSpotPct: 0.4, checkpointPct: 0.6, emergencyPct: 0.9, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70, maxTurns: 200, maxAgeMs: 1e12, handoffTimeoutMs: 1_000, staleResumePct: 0.35, cacheTtlFallbackMs: 3_600_000, cacheTtlMinObservations: 5 },
  };
  const runs: Array<{ task: string; finish: (r: RunResult) => void }> = [];
  const start = (order: { task: string }, h: RunHandlers) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push({ task: order.task, finish });
    if (runs.length === 1) {
      // the first run reaches a safe checkpoint in the heavy band and writes its note
      h.onUsage?.("claude-opus-5-5", { input_tokens: 700_000 });
      h.onToolUse?.("c1", "Bash", { command: "git commit -m 'phase 2'" });
      h.onToolResult?.("c1", false);
    }
    return { followUp: () => {}, queued: () => 0, active: () => false, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, now: () => 1_000, signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 0 }) } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  await queue.submit({ project: "eticket-v3", brief: "build all phases", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "later work", workClass: "interactive" }, deps, 1);
  await settle();
  // A project note made into todo #1 (ADR-0043): its link must follow the continuation.
  const item = ledger.insertAttention({ project: "eticket-v3", folder, source: "note", kind: "note_finding", key: "p:D16", title: "t", severity: "normal", fromProject: "p" }, 1);
  ledger.updateAttention(item, { todoId: 1 });
  writeFileSync(neoNotePath(folder), "## Goal\nall phases\n## Next steps\n1. phase 3\n");
  runs[0].finish({ ok: true, sessionId: "s1", summary: "note written", costUsd: 0 });
  await waitForObservation("checkpoint continuation launch", () => runs.length >= 2);
  const all = ledger.listTodos({ folder });
  const [first, cont, later] = [all.find((t) => t.brief === "build all phases")!, all.find((t) => t.brief === continuationBrief("build all phases"))!, all.find((t) => t.brief === "later work")!];
  expect(first.status).toBe("done");
  expect(first.result).toContain(`#${cont.id}`);
  expect(cont.status).toBe("running"); // released at once, ahead of "later work"
  expect(later.status).toBe("queued");
  expect(runs).toHaveLength(2);
  expect(runs[1].task).toContain("phase 3"); // the continuation starts from the note, inline
  expect(replies.some((r) => r.includes(`continuing as #${cont.id}`))).toBe(true);
  expect(ledger.attentionById(item)!.todoId).toBe(cont.id); // ADR-0043: the note follows the work
});

// --- ADR-0037: a commit finish holds every worktree of its repository --------------------------

test("AC5: a todo for a sibling worktree waits while a commit finish runs, and starts when it ends", async () => {
  const { spawnSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { createCommitFinish, DEFAULT_COMMIT_FINISH_CFG } = await import("../src/engine/commit-finish");
  const s = setup();
  const sh = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const main = join(s.root, "proj");
  mkdirSync(main);
  sh(main, "init", "-q", "-b", "main");
  sh(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  sh(main, "worktree", "add", "-q", join(s.root, "proj-wt"), "-b", "side");
  const cf = createCommitFinish(main, DEFAULT_COMMIT_FINISH_CFG);
  writeFileSync(join(main, "b.ts"), "built\n");
  expect(cf.atSettle()).toBeDefined(); // the main worktree's run is finishing its commit

  const out = await s.queue.submit({ project: "proj-wt", brief: "next job", workClass: "interactive" }, s.deps, 1);
  expect(out).toContain("queued as #");
  expect(s.runs).toHaveLength(0);
  await s.queue.pump(); // the tick does not start it either
  expect(s.runs).toHaveLength(0);
  expect(s.queue.list("proj-wt")).toContain("1. #");

  cf.end();
  await waitForObservation("sibling worktree launch after commit", () => s.runs.length > 0);
  expect(s.runs).toHaveLength(1); // released as soon as the commit finish ended
  expect(s.runs[0]!.task).toContain("next job");
});

// ADR-0043: onDone fires once for a todo that ended done (a note made into it resolves); never for a
// failed end; a throwing hook never breaks the queue.
test("onDone fires for a done todo only, and a throwing hook does not stop the next release", async () => {
  const seen: Array<[number, string]> = [];
  const { queue, runs, ledger } = setup({ onDone: (t) => { seen.push([t.id, t.status]); throw new Error("hook boom"); } });
  const { deps } = queue.launcher()!;
  await queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, deps, 1);
  runs[0].finish(ok());
  await settle();
  expect(seen).toEqual([[1, "done"]]);
  expect(ledger.todoById(2)?.status).toBe("running");
  runs[1].finish(bad());
  await settle();
  expect(seen).toEqual([[1, "done"]]);
});

// --- limit wait display (ADR-0047) ---------------------------------------------------------------

test("list: a running todo waiting for a limit reset says so, with its resume time, and stays running", () => {
  const { ledger, queue, root } = setup();
  const folder = join(root, "eticket-v3");
  const a = ledger.addTodo({ project: "eticket-v3", folder, brief: "fix the fare cache", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(a.id, { status: "running", orderId: "o-wait", startedAt: 0 });
  const b = ledger.addTodo({ project: "waselni", folder: join(root, "waselni"), brief: "ship the build", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(b.id, { status: "running", orderId: "o-work", startedAt: 0 });
  // clock is 1_000; the re-send is due at 500 + 10m = 600_500 → 00:10 UTC.
  ledger.recordEvent("api_retry", { orderId: "o-wait", at: 500, data: { kind: "rate_limit", delayMs: 600_000 } });
  const text = queue.list();
  expect(text).toContain(`⏳ #${a.id} [big] held: limit wait · resumes 00:10 UTC · /todo retry ${a.id} resumes now — fix the fare cache`);
  expect(text).toContain(`▶ #${b.id} [big] running 0m — ship the build`);
  expect(ledger.todoById(a.id)?.status).toBe("running");
});

test("list: a limit wait that resumes on another day names the date too (a weekly limit)", () => {
  const { ledger, queue, root } = setup();
  const a = ledger.addTodo({ project: "eticket-v3", folder: join(root, "eticket-v3"), brief: "weekly wait", workClass: "interactive", createdBy: "operator" }, 0);
  ledger.updateTodo(a.id, { status: "running", orderId: "o-week", startedAt: 0 });
  ledger.recordEvent("api_retry", { orderId: "o-week", at: 0, data: { kind: "rate_limit", delayMs: 2 * 86_400_000 + 3_600_000 } });
  expect(queue.list()).toContain(`⏳ #${a.id} [big] held: limit wait · resumes 1970-01-03 01:00 UTC · /todo retry ${a.id} resumes now — weekly wait`);
});

// ADR-0060: `todo retry` on a running todo that is held in an API wait ends the wait now — the brief is
// re-sent once into the same run, never a second run. A running todo that is really working is refused.
test("retry on a running todo in a limit wait resumes it now, once; on a working todo it is refused", () => {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const apiWaits = createApiWaits({ ledger });
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", apiWaits });
  const held = ledger.addTodo({ project: "waselni", folder: "/w", brief: "finish the trips screen", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(held.id, { status: "running", orderId: "o-held", startedAt: 1 });
  const working = ledger.addTodo({ project: "gold", folder: "/g", brief: "build the cart", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(working.id, { status: "running", orderId: "o-work", startedAt: 1 });
  const sent: string[] = [];
  apiWaits.hold({ orderId: "o-held", kind: "rate_limit", provider: "claude", until: Date.now() + 3_600_000 }, new Promise(() => {}), () => sent.push("o-held"));

  // cancel on a held todo points at retry (the run is live: it is never cleared as stale)
  const c = queue.cancel(held.id);
  expect(c).toContain(`todo retry ${held.id}`);
  expect(ledger.todoById(held.id)!.status).toBe("running");

  const out = queue.retry(held.id, { by: "operator" });
  expect(out).toContain(`#${held.id}`);
  expect(out.toLowerCase()).toContain("resumed");
  expect(sent).toEqual(["o-held"]);
  expect(ledger.todoById(held.id)!.status).toBe("running"); // the same run goes on — no new run
  expect(queue.retry(held.id, { by: "operator" }).toLowerCase()).toContain("working"); // the wait is gone: a second retry is refused
  expect(sent).toEqual(["o-held"]);

  const refused = queue.retry(working.id, { by: "operator" });
  expect(refused.toLowerCase()).toContain("working");
  expect(refused).not.toContain("/kill");
  expect(ledger.listEvents({ kind: "todo_retried" }).map((e) => e.data?.from)).toEqual(["held"]);
});

// ADR-0065 review: a failed todo is a "needs you" item; the operator may give up on it (cancel), not only retry.
test("cancel gives up on a failed todo; a done one stays done", () => {
  const { ledger, queue, root } = setup();
  const t = ledger.addTodo({ project: "eticket-v3", folder: join(root, "eticket-v3"), brief: "b", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(t.id, { status: "failed", endedAt: 2 });
  expect(queue.cancel(t.id)).toContain(`cancelled #${t.id}`);
  expect(ledger.todoById(t.id)?.status).toBe("cancelled");
  const d = ledger.addTodo({ project: "eticket-v3", folder: join(root, "eticket-v3"), brief: "b", workClass: "interactive", createdBy: "operator" }, 3);
  ledger.updateTodo(d.id, { status: "done", endedAt: 4 });
  expect(queue.cancel(d.id)).toContain("already done");
});

// ── WCCA W2 T24 (ADR-0086): a todo linked to an incident ──────────────────────────────────────────
function incidentIn(ledger: ReturnType<typeof setup>["ledger"], root: string, fp = "fp1") {
  return ledger.upsertIncidentFromSource(
    { fingerprint: fp, title: "Boom", count: 3, firstSeen: 1, lastSeen: 2, project: "eticket-v3", folder: join(root, "eticket-v3"), source: "command", env: "dev" } as never,
    1,
  ).row;
}

test("T24: submit stores incidentId on a todo that runs now and on one that queues", async () => {
  const { ledger, queue, deps, root } = setup();
  const a = incidentIn(ledger, root, "a");
  const b = incidentIn(ledger, root, "b");
  await queue.submit({ project: "eticket-v3", brief: "fix a", workClass: "background", workKind: "bug", incidentId: a.id }, deps, 1);
  await queue.submit({ project: "eticket-v3", brief: "fix b", workClass: "background", workKind: "bug", incidentId: b.id }, deps, 1);
  expect(ledger.todosForIncident(a.id).map((t) => t.status)).toEqual(["running"]);
  expect(ledger.todosForIncident(b.id).map((t) => t.status)).toEqual(["queued"]);
  expect(ledger.todosForIncident(b.id)[0]!.incidentId).toBe(b.id);
});

test("T24: a fingerprint with an open todo is skipped, a waiting one counts, a finished one does not", async () => {
  const { ledger, queue, deps, root } = setup();
  const a = incidentIn(ledger, root);
  const p = { project: "eticket-v3", brief: "fix", workClass: "background" as const, workKind: "bug" as const, incidentId: a.id };
  await queue.submit(p, deps, 1);
  const first = ledger.todosForIncident(a.id)[0]!;
  const again = await queue.submit(p, deps, 1);
  expect(again).toContain(`#${first.id}`);
  expect(ledger.todosForIncident(a.id)).toHaveLength(1);
  ledger.updateTodo(first.id, { status: "waiting" });
  await queue.submit(p, deps, 1);
  expect(ledger.todosForIncident(a.id)).toHaveLength(1);
  ledger.updateTodo(first.id, { status: "failed", endedAt: 5 });
  await queue.submit(p, deps, 1);
  expect(ledger.todosForIncident(a.id)).toHaveLength(2);
});

test("a background todo waits while the operator's session is open", async () => {
  const { queue, ledger, registry, deps } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  const s = registry.add({ id: "op", source: "neo", folder, task: "op work", chatId: 1, createdAt: 0 }, 0);
  const pushed: string[] = [];
  registry.attachControl(s.id, { followUp: (t: string) => void pushed.push(t), interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false });

  const out = await queue.submit({ project: "eticket-v3", brief: "bug from prod errors", workClass: "background" }, deps, 1);
  expect(pushed).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");
  expect(out).toContain("queued");
  await queue.pump();
  expect(pushed).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("queued");
});

test("an explicit interactive follow-up still enters the operator's open session", async () => {
  const { registry, deps } = setup();
  const folder = join(deps.workRoot!, "eticket-v3");
  const s = registry.add({ id: "op", source: "neo", folder, task: "op work", chatId: 1, createdAt: 0 }, 0);
  const pushed: string[] = [];
  registry.attachControl(s.id, { followUp: (t: string) => void pushed.push(t), interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false });
  await dispatchToProject("eticket-v3", "operator ask", deps, 1, { root:deps.workRoot, workClass:"interactive" });
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toContain("operator ask");
});

test("required worker transition leaves the identical queued todo unstarted", async () => {
  const { root, ledger, registry, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const old = registry.add({ id: "old", source: "neo", folder, task: "old", chatId: SUB_CHAT, createdAt: 0 }, 0);
  registry.setSdkSessionId(old.id, "old-big", "subscription");
  registry.setStatus(old.id, "idle");
  ledger.setMeta("worker-context-launch:old-big", { provider: "subscription", claudeBilling:"subscription", model: "claude-opus-4-6", effort: "high", orderSize: "big", contextTokens: 1000000 }, 0);
  const todo = ledger.addTodo({ project: "eticket-v3", folder, brief: "small", workClass: "interactive", createdBy: "operator", size: "quick" }, 10);
  ledger.recordOrder(old.order);
  ledger.setOrderStart(old.id, {todoId:todo.id});
  ledger.recordSession(old.id, "old-big", "subscription");
  await queue._launchForTest(todo.id, { deps, replyChat: 1 });
  expect(ledger.todoById(todo.id)).toEqual(todo);
  expect(runs).toHaveLength(0);
  expect(registry.get(old.id)?.sdkSessionId).toBe("old-big");
});

// 3 Dec 2026: a waiting /reload holds new todos (nothing new starts, nothing is cut); they start after it.
test("a pending reload holds a queued todo as 'engine reloading' until it clears", async () => {
  const { queue, runs, deps } = setup();
  const pending = { on: true };
  deps.lifecycle = { draining: () => false, reloadPending: () => pending.on };
  await queue.submit({ project: "eticket-v3", brief: "only", workClass: "interactive" }, deps, 1);
  await settle();
  expect(runs).toHaveLength(0);
  pending.on = false;
  await queue.pump();
  await settle();
  expect(runs).toHaveLength(1);
});

// --- a requested stop (ADR-0167) ---------------------------------------------------------------

const operatorStop = { by: { kind: "operator" as const, surface: "web" as const }, code: "operator_stop" as const };

async function stopRunning(s: ReturnType<typeof setup>): Promise<void> {
  s.deps.dispatchGraceMs = 1; // the fake run never settles
  const session = s.registry.list().find((x) => x.status === "running")!;
  await requestStop({ ledger: s.ledger, registry: s.registry, now: () => 2_000 }, session.id, operatorStop);
}

test("an operator stop ends the todo stopped_by_operator, never retries or pauses, and starts the next one", async () => {
  const s = setup({ onFailure: "pause" });
  await s.queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, s.deps, 1);
  await s.queue.submit({ project: "eticket-v3", brief: "second", workClass: "interactive" }, s.deps, 1);
  await stopRunning(s); // the fake run never settles: dispatch keeps the stop itself
  await waitForObservation("the stop and the next start", () => s.ledger.todoById(1)?.status === "failed" && s.ledger.todoById(2)?.status === "running");
  expect(s.ledger.todoById(1)).toMatchObject({ status: "failed", failure: "stopped_by_operator", attempts: 0 });
  expect(s.ledger.todoById(1)!.retryAt).toBeUndefined();
  expect(s.ledger.todoPaused(join(s.root, "eticket-v3"))).toBeUndefined();
  expect(s.ledger.getOutcome(s.ledger.todoById(1)!.orderId!)?.status).toBe("stopped");
  const text = s.replies.map((r) => r.text).join("\n");
  expect(text).toContain("stopped by you from the console at");
  expect(text).toContain("/todo retry 1 runs it again");
  expect(text).not.toContain("failed");
  expect(s.replies.filter((r) => r.priority === "alert")).toEqual([]);
});

test("the company may retry an operator-stopped todo only after a later operator message", async () => {
  const s = setup();
  await s.queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, s.deps, 1);
  await stopRunning(s);
  await waitForObservation("the stopped todo", () => s.ledger.todoById(1)?.status === "failed");
  expect(s.queue.retry(1, { by: "company" })).toContain("stopped");
  expect(s.queue.retry(1, { by: "company", operatorMessageAt: 2_000 })).toContain("stopped");
  expect(s.ledger.todoById(1)).toMatchObject({ status: "failed", failure: "stopped_by_operator" });
  expect(s.queue.retry(1, { by: "company", operatorMessageAt: 2_001 })).toContain("↻");
  expect(s.ledger.todoById(1)!.failure).toBeUndefined();
});

test("the operator's own retry of a stopped todo is allowed and clears the failure", async () => {
  const s = setup();
  await s.queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, s.deps, 1);
  await stopRunning(s);
  await waitForObservation("the stopped todo", () => s.ledger.todoById(1)?.status === "failed");
  expect(s.queue.retry(1, { by: "operator" })).toContain("#1");
  expect(s.ledger.todoById(1)!.failure).toBeUndefined();
});

// The hung holder rule stops a run from outside the dispatch (ADR-0167, AC6): it ends as a stall.
async function stallStop(s: ReturnType<typeof setup>): Promise<void> {
  s.deps.dispatchGraceMs = 1;
  const session = s.registry.list().find((x) => x.status === "running")!;
  await requestStop({ ledger: s.ledger, registry: s.registry, now: () => 2_000 }, session.id, { by: { kind: "engine", reason: "its command was stopped and it stayed silent" }, code: "stall" });
}

test("an engine stall stop of a run that never settles ends the todo as a stall, to be retried", async () => {
  const s = setup();
  await s.queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, s.deps, 1);
  await stallStop(s);
  await waitForObservation("the stalled todo", () => s.ledger.todoById(1)?.status === "retry");
  expect(s.ledger.todoById(1)).toMatchObject({ status: "retry", failure: "stall", attempts: 1 });
});

test("an engine stall stop of a run that ends badly is a stall; one that ends well stays done", async () => {
  for (const [ok, status] of [[false, "retry"], [true, "done"]] as const) {
    const s = setup();
    await s.queue.submit({ project: "eticket-v3", brief: "first", workClass: "interactive" }, s.deps, 1);
    const session = s.registry.list().find((x) => x.status === "running")!;
    // The interrupt waits for the run to end, so the run ends before the request is awaited.
    const stopping = requestStop({ ledger: s.ledger, registry: s.registry, now: () => 2_000 }, session.id, { by: { kind: "engine", reason: "silent" }, code: "stall" });
    s.runs[0]!.finish({ ok, sessionId: "sdk-1", summary: ok ? "all done" : "interrupted", costUsd: 0 });
    await stopping;
    await waitForObservation("the ended todo", () => s.ledger.todoById(1)?.status === status);
    expect(s.ledger.todoById(1)!.failure ?? "none").toBe(ok ? "none" : "stall");
  }
});

test("/todo answers the operator: it asks the queue for the operator's wording, command text included", () => {
  const calls: unknown[][] = [];
  const todo = { list: (...a: unknown[]) => (calls.push(a), "ok") } as never;
  const deps = { registry: createRegistry(), ledger: openLedger(":memory:"), todo } as never;
  handleCommand("/todo", 1, deps);
  handleCommand("/todo eticket-v3", 1, deps);
  expect(calls).toEqual([[undefined, "operator"], ["eticket-v3", "operator"]]);
});

test("a queued adopted plan cannot launch after its approved bytes change", async () => {
  const { root, ledger, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const path = "plan.md";
  const content = "# Insurance plan\n- [ ] Verify";
  const initial = registerPlan(ledger, { project: "eticket-v3", folder, path, content }).plan;
  const todo = ledger.addTodo({ project: initial.project, folder, brief: "build reviewed plan",
    workClass: "interactive", createdBy: "operator", planId: initial.id, execution: "exclusive" });
  const plan = ledger.upsertPlan({ ...initial, status: "executing", source: "adopted",
    exactSha256: exactPlanHash(content), version: 3, todoId: todo.id });
  recordPlanReview(ledger, plan, content);
  ledger.setMeta(`plan-build:${todo.id}`, { planId: plan.id, project: plan.project, folder, path,
    sha256: plan.exactSha256, version: 3, todoId: todo.id }, 1);
  writeFileSync(join(folder, path), content.replace("[ ]", "[x]"));
  await queue._launchForTest(todo.id, { deps, replyChat: 1 });
  expect(ledger.todoById(todo.id)).toMatchObject({ status: "cancelled", result: expect.stringContaining("version changed") });
  expect(runs).toHaveLength(0);
});

test("a recovered ordinary plan todo requires its own current approval", async () => {
  const { root, ledger, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const path = "plan.md";
  const content = "# Review required\n- [ ] Verify";
  const unapproved = registerPlan(ledger, { project: "eticket-v3", folder, path, content }).plan;
  writeFileSync(join(folder, path), content);
  const add = () => ledger.addTodo({ project: unapproved.project, folder, brief: "build reviewed plan",
    workClass: "interactive", createdBy: "operator", planId: unapproved.id, execution: "exclusive" });
  const legacy = add();
  await queue._launchForTest(legacy.id, { deps, replyChat: 1 });
  expect(ledger.todoById(legacy.id)?.status).toBe("cancelled");
  expect(runs).toHaveLength(0);

  const actual = add();
  const duplicate = add();
  const plan = ledger.upsertPlan({ ...unapproved, status: "executing", source: "adopted",
    exactSha256: exactPlanHash(content), version: 3, todoId: actual.id });
  recordPlanReview(ledger, plan, content);
  const receipt = { planId: plan.id, project: plan.project, folder, path, sha256: plan.exactSha256, version: 3, todoId: actual.id };
  ledger.setMeta(`plan-build:${actual.id}`, receipt, 1);
  ledger.setMeta(`plan-build:${duplicate.id}`, receipt, 1);
  await queue._launchForTest(duplicate.id, { deps, replyChat: 1 });
  expect(ledger.todoById(duplicate.id)?.status).toBe("cancelled");
  expect(runs).toHaveLength(0);
  expect(ledger.planById(plan.id)).toMatchObject({ status: "executing", todoId: actual.id });
  // An order binding survives a crash before the queued todo can be marked started.
  ledger.recordOrder({ id: "previous-build", source: "neo", folder, chatId: 1, task: actual.brief, createdAt: 1 });
  ledger.setOrderStart("previous-build", { todoId: actual.id });
  await queue._launchForTest(actual.id, { deps, replyChat: 1 });
  expect(ledger.todoById(actual.id)?.status).toBe("cancelled");
  expect(runs).toHaveLength(0);
});

test("one current ordinary plan approval admits one exclusive todo and cancellation requires a new review", async () => {
  const { root, ledger, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const path = "plan.md";
  const body = "# Review required\n- [ ] Verify";
  writeFileSync(join(folder, path), body);
  const original = registerPlan(ledger, { project: "eticket-v3", folder, path, content: body }).plan;
  const plan = ledger.upsertPlan({ ...original, status: "sent", source: "neo", exactSha256: exactPlanHash(body), version: 2 });
  recordPlanReview(ledger, plan, body);
  const approval = { planId: plan.id, project: plan.project, folder, path, sha256: exactPlanHash(body), version: 2 };
  const request = { project: folder, planId: plan.id, execution: "exclusive" as const, workClass: "interactive" as const,
    brief: DEFAULT_PLANS_CFG.executeBrief.replaceAll("{path}", path) };
  expect(await queue.submit(request, deps, 1)).toContain("requires its current reviewed");
  expect(await queue.submit({ ...request, planApproval: { ...approval, version: 1 } }, deps, 1)).toContain("requires its current reviewed");
  expect(ledger.listTodos({ folder })).toHaveLength(0);
  queue.pause(plan.project);
  expect(await queue.submit({ ...request, planApproval: approval }, deps, 1)).toContain("queued as #1");
  expect(await queue.submit({ ...request, planApproval: approval }, deps, 1)).toContain("requires its current reviewed");
  expect(ledger.planById(plan.id)).toMatchObject({ status: "executing", todoId: 1 });
  expect(ledger.getMeta("plan-build:1")?.value).toEqual({ ...approval, todoId: 1 });
  expect(runs).toHaveLength(0);
  expect(queue.cancel(1)).toContain("cancelled #1");
  expect(ledger.planById(plan.id)).toMatchObject({ status: "draft", source: "external", version: 3 });
  expect(await queue.submit({ ...request, planApproval: approval }, deps, 1)).toContain("requires its current reviewed");
});

test("a missing approval cannot leave its own cancelled todo marked as a building plan", async () => {
  const { root, ledger, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const path = "plan.md";
  const body = "# Review required\n- [ ] Verify";
  writeFileSync(join(folder, path), body);
  const original = registerPlan(ledger, { project: "eticket-v3", folder, path, content: body }).plan;
  const todo = ledger.addTodo({ project: original.project, folder, brief: "build reviewed plan",
    workClass: "interactive", createdBy: "operator", planId: original.id, execution: "exclusive" });
  const plan = ledger.upsertPlan({ ...original, status: "executing", source: "neo", exactSha256: exactPlanHash(body),
    version: 2, todoId: todo.id });
  recordPlanReview(ledger, plan, body);
  await queue._launchForTest(todo.id, { deps, replyChat: 1 });
  expect(ledger.todoById(todo.id)?.status).toBe("cancelled");
  expect(ledger.planById(plan.id)).toMatchObject({ status: "draft", source: "external", version: 3 });
  expect(ledger.planById(plan.id)?.todoId).toBeUndefined();
  expect(ledger.getMeta(`plan-history:${plan.id}:2:${plan.exactSha256}`)?.value).toMatchObject({ todoId: todo.id });
  expect(runs).toHaveLength(0);
});

for (const removed of [false, true]) test(`ordinary approval ${removed ? "receipt" : "bytes"} is checked after detached launch preparation`, async () => {
  const { root, ledger, deps, queue, runs } = setup();
  const folder = join(root, "eticket-v3");
  const path = "plan.md";
  const body = "# Review required\n- [ ] Verify";
  const file = join(folder, path);
  writeFileSync(file, body);
  const original = registerPlan(ledger, { project: "eticket-v3", folder, path, content: body }).plan;
  const plan = ledger.upsertPlan({ ...original, status: "sent", source: "neo", exactSha256: exactPlanHash(body), version: 2 });
  recordPlanReview(ledger, plan, body);
  deps.codebaseMemory = { ensureIndexed: async () => {
    if (removed) ledger.deleteMeta("plan-build:1");
    else writeFileSync(file, body.replace("[ ]", "[x]"));
    return {};
  } } as never;
  await queue.submit({ project: folder, planId: plan.id, execution: "exclusive", workClass: "interactive",
    brief: DEFAULT_PLANS_CFG.executeBrief.replaceAll("{path}", path),
    planApproval: { planId: plan.id, project: plan.project, folder, path, sha256: exactPlanHash(body), version: 2 } }, deps, 1);
  await waitForObservation("stale plan cancelled before SDK startup", () => ledger.todoById(1)?.status === "cancelled" || runs.length > 0);
  expect(runs).toHaveLength(0);
  expect(ledger.todoById(1)?.status).toBe("cancelled");
  expect(ledger.planById(plan.id)).toMatchObject({ status: "draft", source: "external", version: 3 });
});
