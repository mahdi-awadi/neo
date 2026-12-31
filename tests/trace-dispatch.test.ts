// Task 1.5 (spec §4.2, §3.3, §3.4, §5): dispatches, todos, decisions, files and tool actions carry
// the cause of the turn that made them — the company's CURRENT turn, read at tool-call time.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { dispatchDepsFrom, handleMessage, type PipelineDeps } from "../src/engine/pipeline";
import { openLedger, type Cause } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { createTodoQueue } from "../src/engine/todo-queue";
import { buildCanUseTool, type RunDeps, type RunHandlers, type RunResult, type SessionRun } from "../src/engine/session-runner";
import { startLoop, startScheduledLoop, type LoopDef } from "../src/engine/loops";
import { loadConfig } from "../src/config";
import { runCompanyBrief } from "../src/engine/ingress";
import { recoverInterruptedDispatches, type DispatcherLink } from "../src/engine/dispatch-report";
import type { Order } from "../src/types";
import { engineMarker, registerEngineHandler } from "../src/engine/engine-decisions";

const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

/** Poll until `ok()` holds, with a bounded deadline (no fixed sleep that load can outrun). */
async function until(ok: () => boolean, beat: () => void = () => {}, deadlineMs = 3_000): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (!ok()) {
    if (Date.now() > end) throw new Error("condition not met before the deadline");
    beat();
    await settle(5);
  }
}
const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

/** Fake worker runs: each keeps its handlers and run deps, and ends when the test says so. */
function fakeRuns() {
  const runs: Array<{ order: Order; h: RunHandlers; runDeps: RunDeps; finish: (r: RunResult) => void; followUps: string[] }> = [];
  const start = (order: Order, h: RunHandlers, runDeps: RunDeps = {}): SessionRun => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    const followUps: string[] = [];
    runs.push({ order, h, runDeps, finish, followUps });
    return { followUp: (t) => void followUps.push(t), queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  return { runs, start };
}

function setup(opts: { progressMs?: number } = {}) {
  const dir = mkdtempSync(join(base, "neo-trace-disp-"));
  const root = join(dir, "work");
  mkdirSync(join(root, "eticket-v3"), { recursive: true });
  mkdirSync(join(root, "agent"), { recursive: true });
  const path = join(dir, "ledger.db");
  const ledger = openLedger(path);
  const registry = createRegistry();
  const cfg = loadConfig(dir);
  cfg.trustNewProjects = false;
  cfg.workRoot = root;
  cfg.companyFolder = join(root, "agent");
  const trace = createTrace({ ledger, registry, companyFolder: cfg.companyFolder });
  if (opts.progressMs !== undefined) cfg.dispatchProgressMs = opts.progressMs;
  const sent: Array<{ text: string; priority?: string }> = [];
  const files: string[] = [];
  const posts: Array<{ id: string; project?: string; folder?: string; ref?: string }> = [];
  const { runs, start } = fakeRuns();
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, root, signals: () => ({ occupancy: 0.1, contextTokens: 50_000, turns: 1, ageMs: 0, idleMs: 0 }) } }); // measured small context: the transition gate holds unmeasured resumes
  const pipeline: PipelineDeps = {
    cfg,
    ledger,
    registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text, _p, priority) => void sent.push({ text, priority }),
    askApproval: async () => "deny",
    postDecision: async (rec) => {
      posts.push(rec);
      return { chatId: 99, messageId: 1 };
    },
    sendFile: (_c, p) => void files.push(p),
    todo: queue,
    trace,
    start: start as never,
  };
  const deps: DispatchDeps = dispatchDepsFrom(pipeline, 7);
  queue.setLauncher(() => ({ deps, replyChat: 7 }));
  const db = () => new Database(path, { readonly: true });
  const inbound = (text: string): Cause => trace.inbound({ chatId: 7, text, surface: "telegram" });
  return { dir, root, ledger, registry, trace, cfg, pipeline, deps, queue, runs, sent, files, posts, db, inbound };
}

type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text?: string }> }>;
function tool(servers: Record<string, unknown> | undefined, name: string): (a: Record<string, unknown>) => Promise<string> {
  const neo = servers!.neo as { instance: { _registeredTools: Record<string, { handler: Handler }> } };
  const h = neo.instance._registeredTools[name]!.handler;
  return async (a) => (await h(a, {})).content[0]?.text ?? "";
}

const orderRow = (s: ReturnType<typeof setup>, id: string) =>
  s.db().query(`SELECT cause_msg_id, thread_id, parent_order_id FROM orders WHERE id = ?`).get(id) as {
    cause_msg_id: number | null; thread_id: number | null; parent_order_id: string | null;
  };

test("a dispatch made in a later company turn carries that turn's cause, not the first order's", async () => {
  const s = setup();
  // The company: idle at rest, resumed by the operator's first message (c1).
  const company = s.registry.add({ id: "co-0", source: "neo", folder: join(s.root, "agent"), task: "company", chatId: 7, createdAt: 0 });
  s.registry.setDefault(company.id);
  s.registry.setStatus(company.id, "idle");
  const c1 = s.inbound("look at the fares");
  await handleMessage("look at the fares", 7, s.pipeline, "neo", c1);
  const companyRun = s.runs[0]!;
  const companyOrder = s.ledger.listRecent().find((o) => o.folder === join(s.root, "agent"))!;
  companyRun.h.onTurnEnd?.(); // c1's turn is over
  // A second operator message (a new thread) is delivered into the live company: c2's turn.
  const c2 = s.inbound("now fix the seat map");
  await handleMessage("now fix the seat map", 7, s.pipeline, "neo", c2);
  expect(c2.threadId).not.toBe(c1.threadId);

  const out = await tool(companyRun.runDeps.mcpServers, "dispatch")({ project: "eticket-v3", task: "fix the seat map" });
  expect(out).toContain("dispatched to eticket-v3");
  const sub = s.runs[1]!.order;
  expect(orderRow(s, sub.id)).toEqual({ cause_msg_id: c2.msgId, thread_id: c2.threadId, parent_order_id: companyOrder.id });
  // The resumed company order is the one c1 started.
  expect(orderRow(s, companyOrder.id).cause_msg_id).toBe(c1.msgId);
});

test("the todo, dispatch_start/dispatch_end events, progress digest and final result share the cause", async () => {
  const s = setup({ progressMs: 8 });
  const c = s.inbound("ship the seat map");
  // The company link: what the dispatcher (the company) is handed, and under which cause.
  const toCompany: Array<{ text: string; cause?: Cause }> = [];
  const dispatcher: DispatcherLink = { deliver: (text, o) => (toCompany.push({ text, cause: o.cause }), true) };
  const servers = neoMcpServers({ ...s.deps, dispatcher }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "ship the seat map" });
  const run = s.runs[0]!;
  const todo = s.ledger.listTodos({})[0]!;
  expect(todo.cause).toEqual(c);
  expect(s.ledger.threadById(c.threadId)?.state).toBe("open"); // work is running in this thread

  // Activity keeps coming until a digest tick has fired (bounded poll, not a timed sleep).
  await until(() => toCompany.some((m) => m.text.startsWith("[dispatch progress]")), () => run.h.onMessage("working on it"));
  run.finish({ ok: true, sessionId: "s1", summary: "seat map shipped", costUsd: 0 });
  await settle();

  const db = s.db();
  const events = db.query(`SELECT kind, msg_id FROM events WHERE order_id = ? AND kind IN ('dispatch_start', 'dispatch_end')`).all(run.order.id) as Array<{ kind: string; msg_id: number | null }>;
  expect(events.map((e) => e.kind).sort()).toEqual(["dispatch_end", "dispatch_start"]);
  expect(events.every((e) => e.msg_id === c.msgId)).toBe(true);
  const inbox = db.query(`SELECT text, cause_msg_id, thread_id FROM dispatcher_inbox`).all() as Array<{ text: string; cause_msg_id: number; thread_id: number }>;
  expect(inbox).toHaveLength(1);
  expect(inbox[0]).toMatchObject({ cause_msg_id: c.msgId, thread_id: c.threadId });
  // The company sees which thread the result belongs to.
  expect(inbox[0]!.text.startsWith(`[dispatch result · ${s.trace.ref(c.threadId)}] eticket-v3:`)).toBe(true);

  const lines = s.ledger.messagesInThread(c.threadId, { limit: 100 }).reverse();
  const digest = lines.find((m) => m.content.startsWith("[dispatch progress]"));
  const result = lines.find((m) => m.content.includes("finished: seat map shipped"));
  expect(digest).toMatchObject({ kind: "digest", causeId: c.msgId });
  expect(result).toMatchObject({ kind: "result", causeId: c.msgId });
  // The channel copies of the result and of the digest carry the thread ref (spec §4.3).
  expect(s.sent.find((l) => l.text.includes("finished"))!.text).toContain(s.trace.ref(c.threadId));
  expect(s.sent.find((l) => l.text.startsWith("[dispatch progress]"))!.text).toContain(s.trace.ref(c.threadId));
  // A streamed worker line carries no ref.
  expect(s.sent.find((l) => l.text === "working on it")).toBeDefined();
  // The company gets the digest AND the result under the dispatch's cause, never its own last one.
  const digests = toCompany.filter((m) => m.text.startsWith("[dispatch progress]"));
  expect(digests.length).toBeGreaterThan(0);
  expect(digests.every((m) => m.cause?.msgId === c.msgId)).toBe(true);
  expect(toCompany.find((m) => m.text.startsWith("[dispatch result"))?.cause).toEqual(c);
  // The run ended ok, and its todo is done: the thread is done.
  expect(s.ledger.todoById(todo.id)?.status).toBe("done");
  expect(s.ledger.threadById(c.threadId)?.state).toBe("done");
});

test("a decision raised by ask_operator inside a dispatched run is in the root thread and the thread reads 'waiting'", async () => {
  const s = setup();
  const c = s.inbound("pick a db for the fares");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "pick a db" });
  const sub = s.runs[0]!;
  await tool(sub.runDeps.mcpServers, "ask_operator")({
    title: "Postgres or Mongo?",
    context: "The fares store needs a database; both fit.",
    options: [
      { label: "Postgres", explanation: "The database we already run; no new setup." },
      { label: "Mongo", explanation: "A new kind of database we would have to set up and look after." },
    ],
    recommended: { option: "Postgres", reason: "We already run it." },
  });
  const open = s.ledger.listOpenDecisions();
  expect(open).toHaveLength(1);
  expect(open[0]!.cause).toEqual(c);
  expect(s.ledger.threadById(c.threadId)?.state).toBe("waiting");
});

test("send_file records a 'file' message in the thread", async () => {
  const s = setup();
  const c = s.inbound("send me the report");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "send the report" });
  const sub = s.runs[0]!;
  writeFileSync(join(s.root, "eticket-v3", "report.pdf"), "%PDF bytes");
  expect(await tool(sub.runDeps.mcpServers, "send_file")({ path: "report.pdf", caption: "the fares report" })).toContain("sent");
  expect(s.files).toHaveLength(1);
  const file = s.ledger.messagesInThread(c.threadId, { limit: 100 }).find((m) => m.kind === "file");
  expect(file).toMatchObject({ content: "the fares report", causeId: c.msgId, role: "assistant" });
  expect(file!.content).not.toContain("%PDF");
  // No caption: the file name, never the bytes.
  await tool(sub.runDeps.mcpServers, "send_file")({ path: "report.pdf" });
  expect(s.ledger.messagesInThread(c.threadId, { limit: 100 }).filter((m) => m.kind === "file").map((m) => m.content)).toContain("report.pdf");
});

test("a governor escalation records a tool action with verdict 'escalate'", async () => {
  // The runner reports each decided call once, with the activity label — never the raw input.
  const verdicts: Array<[string, string, string]> = [];
  const canUse = buildCanUseTool(
    { onMessage: () => {}, onEscalation: async () => "deny", onToolVerdict: (t, l, v) => void verdicts.push([t, l, v]) },
    "/home/acme",
    "neo",
  );
  await canUse("WebFetch", { url: "https://example.com/x", prompt: "a very long prompt body" });
  await canUse("Read", { file_path: "/home/acme/a.ts" });
  expect(verdicts).toEqual([
    ["WebFetch", "WebFetch: https://example.com/x", "escalate"],
    ["Read", "Read: a.ts", "allow"],
  ]);
  const trusted = buildCanUseTool(
    { onMessage: () => {}, onEscalation: async () => "deny", autoApprove: () => true, onToolVerdict: (t, l, v) => void verdicts.push([t, l, v]) },
    "/home/acme",
    "neo",
  );
  await trusted("WebFetch", { url: "https://example.com/y" });
  expect(verdicts.at(-1)).toEqual(["WebFetch", "WebFetch: https://example.com/y", "auto"]);

  // A dispatched run writes it under the order and the cause.
  const s = setup();
  const c = s.inbound("check the docs site");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "check it" });
  const sub = s.runs[0]!;
  sub.h.onToolVerdict?.("WebFetch", "WebFetch: https://example.com/x", "escalate");
  const rows = s.db().query(`SELECT order_id, msg_id, thread_id, tool, label, verdict FROM tool_actions`).all();
  expect(rows).toEqual([{ order_id: sub.order.id, msg_id: c.msgId, thread_id: c.threadId, tool: "WebFetch", label: "WebFetch: https://example.com/x", verdict: "escalate" }]);
  expect(s.trace.tree(c.msgId).toolActions).toBe(1);
});

test("a session the operator opened records its tool actions under its turn's cause", async () => {
  const s = setup();
  const dir = join(s.root, "eticket-v3");
  const text = `/open ${dir} audit the fares`;
  const c = s.inbound(text);
  await handleMessage(text, 7, s.pipeline, "neo", c);
  const run = s.runs[0]!;
  run.h.onToolVerdict?.("Bash", "Bash: git push", "deny");
  const rows = s.db().query(`SELECT order_id, msg_id, verdict FROM tool_actions`).all();
  expect(rows).toEqual([{ order_id: run.order.id, msg_id: c.msgId, verdict: "deny" }]);
  // Its own send_file is filed under the same cause.
  writeFileSync(join(dir, "notes.md"), "x");
  await tool(run.runDeps.mcpServers, "send_file")({ path: "notes.md" });
  expect(s.ledger.messagesInThread(c.threadId, { limit: 100 }).some((m) => m.kind === "file" && m.content === "notes.md")).toBe(true);
});

test("a loop fire roots its own thread with origin 'loop'", async () => {
  const s = setup();
  const folder = join(s.root, "agent");
  const loop: LoopDef = {
    name: "nightly-docs", usage: "/loop nightly-docs", summary: "docs", folder, prompt: "sync docs",
    goal: { kind: "command", command: ["true"] }, trigger: { kind: "manual" }, bounds: { maxIterations: 1 },
  };
  let checks = 0;
  const check = async () => ({ met: checks++ > 0, detail: checks > 1 ? "docs in sync" : "docs stale" });
  const run = (async (_o: Order, h: RunHandlers) => {
    h.onMessage("updated README");
    return { ok: true, sessionId: "s1", summary: "ok", costUsd: 0 };
  }) as never;
  await startScheduledLoop(loop, { reply: () => {}, chatId: 7, run, check, trace: s.trace });
  const threads = s.db().query(`SELECT id, origin, title, project, folder FROM threads WHERE origin = 'loop'`).all() as Array<{ id: number; origin: string; title: string; project: string; folder: string }>;
  expect(threads).toHaveLength(1);
  expect(threads[0]).toMatchObject({ origin: "loop", title: "loop nightly-docs", project: "agent", folder });
  // The worker's line is filed in the loop's own thread.
  expect(s.ledger.messagesInThread(threads[0]!.id, { limit: 50 }).some((m) => m.content === "updated README")).toBe(true);

  // A manual /loop fire roots its own thread too, and its outcome line lands in it.
  checks = 0;
  await startLoop(loop, 7, { reply: () => {}, run, check, trace: s.trace });
  const all = s.db().query(`SELECT id FROM threads WHERE origin = 'loop' ORDER BY id`).all() as Array<{ id: number }>;
  expect(all).toHaveLength(2);
  const lines = s.ledger.messagesInThread(all[1]!.id, { limit: 50 });
  expect(lines.some((m) => m.kind === "result" && m.content.includes("goal met"))).toBe(true);

  // No trace: nothing is rooted, and the loop still runs.
  checks = 0;
  const out = await startScheduledLoop(loop, { reply: () => {}, chatId: 7, run, check });
  expect(out.met).toBe(true);
  expect(s.db().query(`SELECT count(*) AS n FROM threads WHERE origin = 'loop'`).get()).toEqual({ n: 2 });
});

test("an untainted ingress brief is rooted with a neutral title and its cause travels down; a tainted one is not", async () => {
  const s = setup();
  const company = s.registry.add({ id: "co-0", source: "neo", folder: join(s.root, "agent"), task: "company", chatId: 7, createdAt: 0 });
  s.registry.setDefault(company.id);
  s.registry.setStatus(company.id, "idle");
  const seen: Array<{ order: Order; runDeps: RunDeps }> = [];
  let dispatched = "";
  const run = (async (order: Order, _h: RunHandlers, runDeps: RunDeps = {}) => {
    seen.push({ order, runDeps });
    // The company dispatches from inside the brief (untainted runs have the tools).
    if (runDeps.mcpServers) dispatched = await tool(runDeps.mcpServers, "dispatch")({ project: "eticket-v3", task: "look up order 7" });
    return { ok: true, sessionId: "", summary: "answered", costUsd: 0 };
  }) as never;
  const customerText = "Customer Ahmed asks: where is my order #7?";
  await runCompanyBrief(customerText, { ...s.deps, cfg: s.cfg, customerSandboxCheck: () => undefined, run });
  expect(dispatched).toContain("started as a customer session (read-only) of"); // ADR-0093: a customer brief runs in its own fenced session

  const threads = s.db().query(`SELECT id, origin, title FROM threads WHERE origin = 'ingress'`).all() as Array<{ id: number; origin: string; title: string }>;
  expect(threads).toHaveLength(1);
  expect(threads[0]!.title).toBe("ingress brief"); // never the customer's text
  const root = threads[0]!.id;
  const rows = s.db().query(`SELECT id, cause_msg_id, thread_id, parent_order_id FROM orders`).all() as Array<{ id: string; cause_msg_id: number | null; thread_id: number | null; parent_order_id: string | null }>;
  const brief = rows.find((r) => r.id === seen[0]!.order.id)!;
  const sub = rows.find((r) => r.id === s.runs[0]!.order.id)!;
  expect(brief).toMatchObject({ cause_msg_id: root, thread_id: root });
  expect(sub).toMatchObject({ cause_msg_id: root, thread_id: root, parent_order_id: brief.id });
  s.runs[0]!.finish({ ok: true, sessionId: "s1", summary: "order 7 ships tomorrow", costUsd: 0 });
  await settle();
  const inbox = s.db().query(`SELECT cause_msg_id, thread_id FROM dispatcher_inbox`).all();
  expect(inbox).toEqual([]); // ADR-0093 CF.12: a customer run sends no dispatcher report
  const start = s.db().query(`SELECT msg_id FROM events WHERE kind = 'dispatch_start'`).get();
  expect(start).toEqual({ msg_id: root });
  // No thread title or line anywhere carries the customer's text.
  expect(s.db().query(`SELECT count(*) AS n FROM threads WHERE title LIKE '%Ahmed%'`).get()).toEqual({ n: 0 });

  // Tainted: an isolated one-shot — no root, no cause.
  await runCompanyBrief("draft a reply to: " + customerText, { ...s.deps, cfg: s.cfg, run }, { tainted: true });
  expect(s.db().query(`SELECT count(*) AS n FROM threads WHERE origin = 'ingress'`).get()).toEqual({ n: 1 });
  expect(orderRow(s, seen[1]!.order.id)).toEqual({ cause_msg_id: null, thread_id: null, parent_order_id: null });
});

test("boot recovery files an interrupted dispatch's end and result under its order's cause", () => {
  const s = setup();
  const c = s.inbound("deploy the fares");
  s.ledger.recordOrder({ id: "o-cut", source: "neo", folder: join(s.root, "eticket-v3"), task: "t", chatId: -2, createdAt: 1 }, { cause: c });
  s.ledger.recordEvent("dispatch_start", { orderId: "o-cut", folder: join(s.root, "eticket-v3"), data: { project: "eticket-v3" }, at: 1_000, cause: c });
  s.ledger.recordOrder({ id: "o-old", source: "neo", folder: join(s.root, "eticket-v3"), task: "t", chatId: -2, createdAt: 1 });
  s.ledger.recordEvent("dispatch_start", { orderId: "o-old", folder: join(s.root, "eticket-v3"), data: { project: "eticket-v3" }, at: 1_001 });
  expect(recoverInterruptedDispatches(s.ledger, { now: 2_000, windowMs: 60_000, lastCommit: () => undefined })).toBe(2);
  const ends = s.db().query(`SELECT order_id, msg_id FROM events WHERE kind = 'dispatch_end' ORDER BY order_id`).all();
  expect(ends).toEqual([{ order_id: "o-cut", msg_id: c.msgId }, { order_id: "o-old", msg_id: null }]);
  const inbox = s.db().query(`SELECT cause_msg_id, thread_id FROM dispatcher_inbox ORDER BY id`).all();
  expect(inbox).toEqual([{ cause_msg_id: c.msgId, thread_id: c.threadId }, { cause_msg_id: null, thread_id: null }]);
});

test("a todo that never runs (cancelled, or its folder gone at release) drops its parent link", async () => {
  const s = setup();
  const c = s.inbound("two briefs");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  const dispatch = tool(servers, "dispatch");
  await dispatch({ project: "eticket-v3", task: "first" }); // runs
  await dispatch({ project: "eticket-v3", task: "second" }); // queued (#2)
  await dispatch({ project: "eticket-v3", task: "third" }); // queued (#3)
  expect(s.queue._pendingParents()).toBe(2);
  s.queue.cancel(2);
  expect(s.queue._pendingParents()).toBe(1);
  // #3's folder vanishes before it is released: it fails at release, and its parent goes too.
  const { rmSync } = await import("node:fs");
  rmSync(join(s.root, "eticket-v3"), { recursive: true });
  s.runs[0]!.finish({ ok: true, sessionId: "s1", summary: "done", costUsd: 0 });
  await settle();
  expect(s.ledger.todoById(3)?.status).toBe("failed");
  expect(s.queue._pendingParents()).toBe(0);
});

// ── P1 final-review fixes (I1–I4) ────────────────────────────────────────────────────────────

test("todo lines are filed in the todo's thread: the queued ack carries its message ref; done/starting lines carry the thread ref", async () => {
  const s = setup();
  const root = s.inbound("ship the fares work");
  // A later message in the same thread: its ref (the message) differs from the thread's.
  const c = s.trace.inbound({ chatId: 7, text: "three briefs", surface: "web", threadId: root.threadId });
  expect(c.msgId).not.toBe(c.threadId);
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  const dispatch = tool(servers, "dispatch");
  await dispatch({ project: "eticket-v3", task: "first" }); // runs (#1)
  await dispatch({ project: "eticket-v3", task: "second" }); // queued (#2)
  await dispatch({ project: "eticket-v3", task: "third" }); // queued (#3)
  const line = (start: string) => s.ledger.messagesInThread(c.threadId, { limit: 200 }).find((m) => m.content.startsWith(start));
  const sentLine = (start: string) => s.sent.find((l) => l.text.startsWith(start))?.text;

  expect(line("→ queued #2")).toMatchObject({ kind: "ack", causeId: c.msgId, threadId: c.threadId });
  expect(sentLine("→ queued #2")).toContain(s.trace.ref(c.msgId));

  // #1 ends: "done #1, starting #2" — a todo line, filed under the todo's cause, with the thread ref.
  s.runs[0]!.finish({ ok: true, sessionId: "s1", summary: "first done", costUsd: 0 });
  await settle();
  expect(line("eticket-v3: done #1, starting #2")).toMatchObject({ kind: "result", causeId: c.msgId, threadId: c.threadId });
  expect(sentLine("eticket-v3: done #1, starting #2")).toContain(s.trace.ref(c.threadId));

  // #2 ends while the queue is paused; resume releases #3 through the launcher ("from the queue").
  s.queue.pause("eticket-v3");
  s.runs[1]!.finish({ ok: true, sessionId: "s1", summary: "second done", costUsd: 0 });
  await settle();
  expect(line("eticket-v3: done #2 — queue paused")).toMatchObject({ kind: "result", causeId: c.msgId });
  s.queue.resume("eticket-v3");
  await until(() => !!sentLine("eticket-v3: starting #3"));
  expect(line("eticket-v3: starting #3")).toMatchObject({ kind: "result", causeId: c.msgId, threadId: c.threadId });
  expect(sentLine("eticket-v3: starting #3")).toContain(s.trace.ref(c.threadId));
});

test("a raised decision is a 'decision' line in its thread; the posted card gets the thread ref and is bound to the line", async () => {
  const s = setup();
  const c = s.inbound("pick a db for the fares");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "pick a db" });
  await tool(s.runs[0]!.runDeps.mcpServers, "ask_operator")({
    title: "Postgres or Mongo?",
    context: "The fares store needs a database.",
    options: [
      { label: "Postgres", explanation: "The database we already run." },
      { label: "Mongo", explanation: "A new database to set up." },
    ],
    recommended: { option: "Postgres", reason: "We already run it." },
  });
  expect(s.posts).toHaveLength(1);
  expect(s.posts[0]!.ref).toBe(s.trace.ref(c.threadId));
  const decision = s.ledger.messagesInThread(c.threadId, { limit: 100 }).find((m) => m.kind === "decision");
  expect(decision).toMatchObject({ causeId: c.msgId, threadId: c.threadId });
  expect(decision!.content).toContain("Postgres or Mongo?");
  // ADR-0049: the thread line carries the whole card, so the web feed is self-explanatory too.
  expect(decision!.content).toContain("The fares store needs a database.");
  expect(decision!.content).toContain("1. Postgres ⭐ — The database we already run.");
  expect(decision!.content).toContain("⭐ Recommended: 1. Postgres — We already run it.");
  // The card the channel posted is bound to the line: a reply to it joins the thread.
  const reply = s.trace.inbound({ chatId: 99, text: "Postgres", surface: "telegram", channelMsgId: 2, replyTo: { chatId: 99, channelMsgId: 1 } });
  expect(reply.threadId).toBe(c.threadId);
  expect(s.ledger.messageById(reply.msgId)?.causeId).toBe(decision!.id);
});

test("a decision raised with no cause (or no trace) posts no ref and writes no line", async () => {
  const s = setup();
  const before = s.ledger.conversation(7).length;
  const { raiseOperatorDecision } = await import("../src/engine/dispatch");
  await raiseOperatorDecision({ ledger: s.ledger, postDecision: s.pipeline.postDecision, trace: s.trace }, { chatId: 7, question: "which?" });
  expect(s.posts[0]!.ref).toBeUndefined();
  expect(s.ledger.conversation(7).length).toBe(before);
});

test("a manual loop's outcome line on the channel carries its loop thread's ref", async () => {
  const s = setup();
  const loop: LoopDef = {
    name: "nightly-docs", usage: "/loop nightly-docs", summary: "docs", folder: join(s.root, "agent"), prompt: "sync docs",
    goal: { kind: "command", command: ["true"] }, trigger: { kind: "manual" }, bounds: { maxIterations: 1 },
  };
  let checks = 0;
  const check = async () => ({ met: checks++ > 0, detail: "docs in sync" });
  const run = (async () => ({ ok: true, sessionId: "s1", summary: "ok", costUsd: 0 })) as never;
  const said: string[] = [];
  await startLoop(loop, 7, { reply: (_c, t) => void said.push(t), run, check, trace: s.trace });
  const thread = (s.db().query(`SELECT id FROM threads WHERE origin = 'loop'`).get() as { id: number }).id;
  const outcome = said.find((t) => t.includes("goal met"))!;
  expect(outcome).toEndWith(` · \`${s.trace.ref(thread)}\``);
  // Streamed/start lines carry none.
  expect(said.find((t) => t.includes("starting on"))).not.toContain(s.trace.ref(thread));
  // showRefs off: no ref.
  said.length = 0;
  checks = 0;
  const cfg = { ...s.cfg, trace: { showRefs: "off" as const } };
  await startLoop(loop, 7, { reply: (_c, t) => void said.push(t), run, check, trace: s.trace, cfg });
  expect(said.some((t) => t.includes(" · `m"))).toBe(false);
});

test("a thread the company dispatched from learns the project it dispatched to; the company's own lines teach nothing", async () => {
  const s = setup();
  const company = s.registry.add({ id: "co-0", source: "neo", folder: join(s.root, "agent"), task: "company", chatId: 7, createdAt: 0 });
  s.registry.setDefault(company.id);
  s.registry.setStatus(company.id, "idle");
  const c = s.inbound("fix the seat map");
  await handleMessage("fix the seat map", 7, s.pipeline, "neo", c);
  const companyRun = s.runs[0]!;
  companyRun.h.onMessage("looking into it");
  expect(s.ledger.threadById(c.threadId)?.project).toBeUndefined();
  await tool(companyRun.runDeps.mcpServers, "dispatch")({ project: "eticket-v3", task: "fix the seat map" });
  expect(s.ledger.threadById(c.threadId)).toMatchObject({ project: "eticket-v3", folder: join(s.root, "eticket-v3") });
});

// --- ADR-0053: new work lands on the thread of its work --------------------------------------------
const ASK = {
  title: "Postgres or Mongo?",
  context: "The fares store needs a database; both fit.",
  options: [
    { label: "Postgres", explanation: "The database we already run; no new setup." },
    { label: "Mongo", explanation: "A new kind of database we would have to set up and look after." },
  ],
  recommended: { option: "Postgres", reason: "We already run it." },
};

test("A1: with no live input, the dispatcher's new work never borrows an ended turn's thread — it roots its own", async () => {
  const s = setup();
  const ended = s.inbound("an older, unrelated request");
  // `cause` still answers with the ended turn (lines keep that fallback); `workCause` has nothing live.
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", projectName: "agent", cause: () => ended, workCause: () => undefined });
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "Fix the CityNet booking defect" });
  const todo = s.ledger.listTodos({ limit: 5 })[0]!;
  expect(todo.cause!.threadId).not.toBe(ended.threadId);
  expect(s.ledger.threadById(todo.cause!.threadId)).toMatchObject({ origin: "dispatcher", title: "Fix the CityNet booking defect" });
  await tool(servers, "ask_operator")(ASK);
  const d = s.ledger.listOpenDecisions()[0]!;
  expect(d.cause!.threadId).not.toBe(ended.threadId);
  expect(s.ledger.threadById(d.cause!.threadId)?.origin).toBe("dispatcher");
});

test("A2: `thread` files the dispatcher's dispatch, todo and decision under the thread it names; an unknown ref changes nothing", async () => {
  const s = setup();
  const now = s.inbound("contantme: business cards");
  const other = s.inbound("eticket: fix CityNet");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", projectName: "agent", cause: () => now, workCause: () => now });
  const ref = s.trace.ref(other.threadId);
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "Fix CityNet", thread: ref });
  expect(s.ledger.listTodos({ limit: 5 })[0]!.cause!.threadId).toBe(other.threadId);
  await tool(servers, "ask_operator")({ ...ASK, thread: ref });
  expect(s.ledger.listOpenDecisions()[0]!.cause!.threadId).toBe(other.threadId);
  expect(await tool(servers, "todo")({ action: "add", project: "eticket-v3", task: "and the logos", thread: ref })).toContain("queued");
  expect(s.ledger.listTodos({ limit: 5 }).every((t) => t.cause!.threadId === other.threadId)).toBe(true);
  // Unknown ref: an error, nothing created.
  const before = s.ledger.listTodos({ limit: 50 }).length;
  expect(await tool(servers, "dispatch")({ project: "eticket-v3", task: "x", thread: "mzzzzzz" })).toContain("unknown thread");
  expect(await tool(servers, "ask_operator")({ ...ASK, thread: "nope" })).toContain("unknown thread");
  expect(s.ledger.listTodos({ limit: 50 })).toHaveLength(before);
  expect(s.ledger.listOpenDecisions()).toHaveLength(1);
  // Without `thread`, the live turn's cause still applies.
  await tool(servers, "dispatch")({ project: "eticket-v3", task: "plain" });
  expect(s.ledger.listTodos({ limit: 50 }).find((t) => t.brief === "plain")!.cause!.threadId).toBe(now.threadId);
});

test("A2: a project worker's tools take no `thread` — only the dispatcher files across threads", () => {
  const s = setup();
  const c = s.inbound("x");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: false, workClass: "interactive", folder: join(s.root, "eticket-v3"), orderId: "o-1", cause: () => c });
  const neo = servers.neo as { instance: { _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }> } };
  expect(Object.keys(neo.instance._registeredTools.ask_operator!.inputSchema?.shape ?? {})).not.toContain("thread");
  expect(neo.instance._registeredTools.plan).toBeUndefined();
});

test("C5: the dispatcher records the operator's chat approval of a plan through `plan` — only while an operator message is live", async () => {
  const { exactPlanHash, recordPlanReview, reviewHash } = await import("../src/engine/plans");
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  mkdirSync(join(folder, "docs/superpowers/plans"), { recursive: true });
  const content = "# Fix all\n- [ ] one\n- [ ] two\n";
  writeFileSync(join(folder, "docs/superpowers/plans/fix.md"), content);
  const c = s.inbound("approve plan #1 v1");
  const decision = s.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/superpowers/plans/fix.md — Fix all", folder, cause: c });
  const plan = s.ledger.upsertPlan({ project: "eticket-v3", folder, path: "docs/superpowers/plans/fix.md", title: "Fix all",
    sha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "neo", version: 1,
    stepsTotal: 2, stepsDone: 0, status: "sent", gate: "approval", decisionId: decision, threadId: c.threadId });
  recordPlanReview(s.ledger, plan, content);
  // The plan writer's continuation is parked on the card (ADR-0029).
  const parked = s.ledger.addTodo({ project: "eticket-v3", folder, brief: "continue", workClass: "interactive", createdBy: "operator", cause: c }, 1);
  s.ledger.updateTodo(parked.id, { status: "waiting", waitingOn: decision });
  // An engine line is not the operator: refused, nothing moves.
  const engine = s.trace.root({ origin: "loop", title: "nightly" });
  const fromEngine = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => engine, workCause: () => engine });
  expect(await tool(fromEngine, "plan")({ id: plan.id, action: "approve", version: 1 })).toContain("only on the operator's own message");
  expect(s.ledger.planById(plan.id)?.status).toBe("sent");
  for (const text of ["approve the fix-all plan", "approve plan #1 v2", "approve plan #2 v1", 'Do not write "approve plan #1 v1" yet']) {
    const unrelated = s.inbound(text);
    const turns = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"),
      orderId: "co-1", cause: () => unrelated, workCause: () => unrelated });
    expect(await tool(turns, "plan")({ id: plan.id, action: "approve", version: 1 })).toContain("exact plan action and version");
    expect(s.ledger.planById(plan.id)?.status).toBe("sent");
    expect(s.ledger.todoForPlan(plan.id)).toBeUndefined();
  }
  // The operator's message is live: Approve goes through Execute; the card closes with the reason.
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  const out = await tool(servers, "plan")({ id: plan.id, action: "approve", version: 1 });
  expect(out).toContain("as todo #");
  expect(s.ledger.planById(plan.id)?.status).toBe("executing");
  expect(s.ledger.decisionById(decision)?.status).not.toBe("open");
  expect(s.ledger.decisionById(decision)?.answeredVia).toBe("company"); // ADR-0102: the card says who closed it
  // Execute builds it as its own todo: the parked continuation is released with the reason, never left waiting.
  expect(s.ledger.todoById(parked.id)).toMatchObject({ status: "cancelled", result: expect.stringContaining("plan executing as #") });
  expect(s.ledger.listEvents({ kind: "plan_chat_action" })[0]?.data).toMatchObject({ planId: plan.id, action: "approve", via: s.trace.ref(c.msgId) });
});

test("ADR-0054 B1: the dispatcher records the operator's chat answer through `decision` — only on a live operator message", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const c = s.inbound("yes, start the three defects");
  const d = s.ledger.openDecision({ kind: "decision", question: "Start the three follow-up defects?", folder, orderId: "o-asker", cause: c });
  const parked = s.ledger.addTodo({ project: "eticket-v3", folder, brief: "continue", workClass: "interactive", createdBy: "operator", cause: c }, 1);
  s.ledger.updateTodo(parked.id, { status: "waiting", waitingOn: d });
  const id8 = d.slice(0, 8);
  // An engine line is not the operator: refused, the decision stays open.
  const engine = s.trace.root({ origin: "loop", title: "nightly" });
  const fromEngine = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => engine, workCause: () => engine });
  expect(await tool(fromEngine, "decision")({ id: id8, action: "answer", answer: "yes" })).toContain("only on the operator's own message");
  expect(s.ledger.decisionById(d)?.status).toBe("open");
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  // An unknown id is an error; nothing changes.
  expect(await tool(servers, "decision")({ id: "ffffffff", action: "answer", answer: "yes" })).toContain("no open decision");
  // The operator's live message: the answer is recorded as theirs, and the parked todo resumes.
  const out = await tool(servers, "decision")({ id: id8, action: "answer", answer: "yes, start them" });
  expect(out).toContain(`#${id8}`);
  expect(s.ledger.decisionById(d)).toMatchObject({ status: "answered", answer: "yes, start them" });
  expect(s.ledger.todoById(parked.id)?.status).not.toBe("waiting");
  expect(s.ledger.listEvents({ kind: "decision_chat_answer" })[0]?.data).toMatchObject({ id: d, via: s.trace.ref(c.msgId) });
  // Answered once: a second answer is refused.
  expect(await tool(servers, "decision")({ id: id8, action: "answer", answer: "no" })).toContain("no open decision");
  // Review #1: recording an answer never steers the operator's NEXT message into the project.
  expect(s.registry.getFocus(7)).toBeUndefined();
});

test("ADR-0102: `decision` loses to a card answered first - it names where, records nothing and resumes nothing", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const c = s.inbound("yes");
  const d = s.ledger.openDecision({ kind: "decision", question: "Start the defects?", folder, orderId: "o-asker", cause: c });
  const parked = s.ledger.addTodo({ project: "eticket-v3", folder, brief: "continue", workClass: "interactive", createdBy: "operator", cause: c }, 1);
  s.ledger.updateTodo(parked.id, { status: "waiting", waitingOn: d });
  // The console answered first.
  expect(s.ledger.claimDecision(d, "no, wait", { via: "web", operatorId: 7 }).won).toBe(true);
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  const out = await tool(servers, "decision")({ id: d.slice(0, 8), action: "answer", answer: "yes" });
  expect(out).toContain("already answered on the console");
  expect(out).toContain("no, wait");
  expect(s.ledger.decisionById(d)).toMatchObject({ answer: "no, wait", answeredVia: "web" });
  expect(s.ledger.listEvents({ kind: "decision_chat_answer" })).toEqual([]);
  // An answer that does stand is the company's, and the ledger says so.
  const d2 = s.ledger.openDecision({ kind: "decision", question: "Second?", folder, orderId: "o-asker", cause: c });
  await tool(servers, "decision")({ id: d2.slice(0, 8), action: "answer", answer: "ok" });
  expect(s.ledger.decisionById(d2)).toMatchObject({ status: "answered", answeredVia: "company" });
});

// Security: the tool runs for a worker too, so an engine card (changeset, deps, ...) must never be answered through it.
// Only the operator's own tap or typed answer (Telegram, console) approves one. (Was: the tool ran the engine handler.)
test("security: `decision` refuses an engine card - it stays open, the handler never runs, no answer is recorded", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const c = s.inbound("update them all");
  const seen: Array<{ ref: string; answer: unknown }> = [];
  registerEngineHandler("chatkind", async (ref, answer) => { seen.push({ ref, answer }); return ""; });
  const d = s.ledger.openDecision({ kind: "decision", question: "Dependency updates?", folder, orderId: engineMarker("chatkind", "main"), cause: c });
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  const out = await tool(servers, "decision")({ id: d.slice(0, 8), action: "answer", answer: "update them all" });
  expect(out).toContain(`Not done — #${d.slice(0, 8)} is an engine card: ask the operator to tap its button.`);
  await new Promise((r) => setTimeout(r, 20));
  expect(s.ledger.decisionById(d)?.status).toBe("open");
  expect(seen).toEqual([]);
  expect(s.ledger.listEvents({ kind: "decision_chat_answer" })).toEqual([]);
});

test("ADR-0054 review: `decision` refuses a governor escalation and an alert — their answers are not chat text", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const c = s.inbound("allow it");
  const esc = s.ledger.openDecision({ kind: "decision", question: "Allow git push?", folder, cause: c }); // no order: the governor's
  const alert = s.ledger.openDecision({ kind: "alert", question: "CI failed", folder, orderId: "o-1", cause: c });
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  expect(await tool(servers, "decision")({ id: esc.slice(0, 8), action: "answer", answer: "allow" })).toContain("tap Allow or Deny");
  expect(await tool(servers, "decision")({ id: alert.slice(0, 8), action: "answer", answer: "ok" })).toContain("tap Allow or Deny");
  expect(s.ledger.decisionById(esc)?.status).toBe("open");
  expect(s.ledger.decisionById(alert)?.status).toBe("open");
});

test("ADR-0054 B1: `decision` never answers a plan card — that is `plan`'s job", async () => {
  const s = setup();
  const folder = join(s.root, "eticket-v3");
  const c = s.inbound("approve it");
  const d = s.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/superpowers/plans/x.md — X", folder, orderId: "o-1", cause: c });
  s.ledger.upsertPlan({ project: "eticket-v3", folder, path: "docs/superpowers/plans/x.md", title: "X", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: d, threadId: c.threadId } as never);
  const servers = neoMcpServers({ ...s.deps }, 7, { dispatch: true, workClass: "interactive", folder: join(s.root, "agent"), orderId: "co-1", cause: () => c, workCause: () => c });
  expect(await tool(servers, "decision")({ id: d.slice(0, 8), action: "answer", answer: "approve" })).toContain("use `plan`");
  expect(s.ledger.decisionById(d)?.status).toBe("open");
  // Review #5: an EXPIRED plan card (its plan row gone) is still a plan card.
  const lone = s.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/superpowers/plans/gone.md — Gone", folder, orderId: "o-1", cause: c });
  s.ledger.expireDecision(lone, "expired: test", Date.now());
  expect(await tool(servers, "decision")({ id: lone.slice(0, 8), action: "answer", answer: "approve" })).toContain("use `plan`");
});

test("A1 through the pipeline: once the company's turn ended, its next dispatch is not filed under that ended turn", async () => {
  const s = setup();
  const company = s.registry.add({ id: "co-0", source: "neo", folder: join(s.root, "agent"), task: "company", chatId: 7, createdAt: 0 });
  s.registry.setDefault(company.id);
  s.registry.setStatus(company.id, "idle");
  const c1 = s.inbound("contantme: business cards");
  await handleMessage("contantme: business cards", 7, s.pipeline, "neo", c1);
  const companyRun = s.runs[0]!;
  companyRun.h.onTurnEnd?.(); // c1's turn is over; nothing is live (e.g. a continuation after a handoff)
  await tool(companyRun.runDeps.mcpServers, "dispatch")({ project: "eticket-v3", task: "Fix the CityNet defects from the e2e" });
  const todo = s.ledger.listTodos({ limit: 5 }).find((t) => t.brief.startsWith("Fix the CityNet"))!;
  expect(todo.cause!.threadId).not.toBe(c1.threadId);
  expect(s.ledger.threadById(todo.cause!.threadId)?.origin).toBe("dispatcher");
});
