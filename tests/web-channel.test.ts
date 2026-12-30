import { stopTarget } from "../src/engine/run-stop";
import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createEscalationDesk } from "../src/engine/escalation";
import { createWebChannel, type WebEvent } from "../src/engine/web-channel";
import { createSpendBook } from "../src/engine/spend-book";
import { createOperatorBus, type BusLine, type OperatorSink } from "../src/engine/operator-bus";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { NeoConfig } from "../src/config";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";
import type { RunHandlers, RunResult, SessionRun } from "../src/engine/session-runner";
import type { Order } from "../src/types";
import { DEFAULT_GOVERNOR_CFG } from "../src/engine/governor";
import { createTrace } from "../src/engine/trace";
import { reconcile, listOpen } from "../src/engine/attention";
import { withAttachments } from "../src/engine/files";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";

function cfg(): NeoConfig {
  return {
    telegramToken: "",
    telegramAllowFrom: [],
    geminiApiKey: "",
    botUsername: "",
    webHost: "127.0.0.1",
    webPort: 3003,
    webBindRetryMs: 15_000,
    publicUrl: "",
    companyFolder: "/tmp/agent",
    gatewaySendUrl: "",
    providers: { ownWork: "subscription", customerWork: "gemini" },
    subscriptionInteractiveReservePct: 0.2,
    workRoot: "/home",
    budgetWindowUsd: 100,
    budgetWindowMs: 3_600_000,
    agentIngressSecret: "",
    idleCloseMs: 24 * 60 * 60 * 1000,
    stitchApiKey: "",
    codebaseMemoryBin: "",
    codebaseMemoryIndexTimeoutMs: 300_000,
    meetingLink: "",
    businessName: "",
    loopSchedulerEnabled: true,
    dispatchStallMs: 0,
    workerShell: DEFAULT_WORKER_SHELL,
    dispatchGraceMs: 75_000,
    dispatchProgressMs: 600_000,
    dispatchRecoverWindowMs: 86_400_000,
    todoOnFailure: "continue",
    todoRetryBackoffMs: [],
    todoWaitAlertMs: 0,
    handoffNotesDir: "data/handoffs",
    apiRetryLadderMs: [30_000, 120_000, 480_000],
    apiRetryJitterFrac: 0.2,
    apiCooldownMs: 60_000,
    routeKeep: 20_000,
    eventsKeep: 50_000,
    decisionsKeep: 5_000,
    toolActionsKeep: 100_000,
    secretaryCron: "0 8-22/2 * * *",
    secretaryStaleHours: 24,
    codebaseMemoryListTimeoutMs: 15_000,
    inboxListDefault: 100,
    webFeedWindow: 500,
    messageRoutesCacheCap: 2_000,
    stuckAfterMs: 600_000,
    longTurnAlertMs: 1_200_000,
    alertRepeatMs: 900_000,
    drainWindowMs: 90_000,
    trustNewProjects: false,
    contextPolicy: { sweetSpotPct: 0.65, checkpointPct: 0.8, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70, emergencyPct: 0.85, maxTurns: 200, maxAgeMs: 604_800_000, handoffTimeoutMs: 180_000, staleResumePct: 0.35, cacheTtlFallbackMs: 3_600_000, cacheTtlMinObservations: 5 },
    models: DEFAULT_MODELS,
    updates: DEFAULT_UPDATES,
    faults: DEFAULT_FAULTS,
    health: DEFAULT_HEALTH,
    sqliteBusyTimeoutMs: 5_000,
    workers: { company: { effort: "low" }, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: { effort: "low" }, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 },
    workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
    workerEnv: {},
    telegramToolSteps: false,
    telegramFloodMaxWaitMs: 30_000,
  };
}
const scratch = () => mkdtempSync(join(tmpdir(), "neo-web-"));

function fakeStart(onStart?: (h: RunHandlers) => void) {
  let resolveDone!: (r: RunResult) => void;
  const done = new Promise<RunResult>((r) => (resolveDone = r));
  const start = (_o: Order, h: RunHandlers): SessionRun => {
    onStart?.(h);
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done };
  };
  return { start, finish: (r: RunResult) => resolveDone(r) };
}

function engine(start: ReturnType<typeof fakeStart>["start"]) {
  return {
    cfg: cfg(),
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    start,
  };
}

test("the daemon state path skips the synchronous spend scan while a direct state still uses it", () => {
  const eng = engine(fakeStart(() => {}).start);
  const spendBook = createSpendBook({ ledger: eng.ledger, limits: () => [], now: () => 1000 });
  let windows = 0;
  const read = spendBook.inLimitWindow;
  spendBook.inLimitWindow = (...args) => { windows++; return read(...args); };
  const ch = createWebChannel({ engine: eng, chatId: 42, efficiency: { spendBook } });
  expect(ch.state({ separateSpend: true, now: 1000 }).spend).toBeUndefined();
  expect(windows).toBe(0);
  expect(ch.state({ now: 1000 }).spend?.observed?.until).toBe(1000);
  expect(windows).toBe(1);
});

test("send drives the pipeline and emits worker messages as events", async () => {
  const dir = scratch();
  const f = fakeStart((h) => h.onMessage("hi from worker"));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} do it`);

  const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
  expect(texts).toContain("hi from worker");
});

test("worker messages are tagged with the project they came from", async () => {
  const dir = scratch();
  const f = fakeStart((h) => h.onMessage("hi from worker"));
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} do it`);

  const msg = events.find((e) => e.type === "message" && e.text === "hi from worker") as
    | { project?: string }
    | undefined;
  expect(msg?.project).toBe(eng.registry.list()[0].name); // the session's short name
});

test("escalations emit an event resolvable via resolveApproval", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart((h) => void (captured = h));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} go`);
  const decisionP = captured.onEscalation("risky shell command: rm -rf build");

  const esc = events.find((e) => e.type === "escalation") as { id: string; reason: string } | undefined;
  expect(esc).toBeTruthy();
  expect(esc!.reason).toContain("rm");
  expect(await decide(ch, esc!.id, "allow")).toBe(true);
  expect(await decisionP).toBe("allow");
});

test("subscribers opened after activity get the replayed events", async () => {
  const dir = scratch();
  const f = fakeStart((h) => h.onMessage("earlier output"));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });

  await ch.send(`/open ${dir} x`); // emit before anyone subscribes
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
  expect(texts).toContain("earlier output");
});

test("send routes a slash-command through handleCommand and emits the reply", async () => {
  const f = fakeStart();
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send("/help");

  const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
  // "/list" appears in the help text but NOT in handleMessage's "not an order" error.
  expect(texts.some((t) => t.includes("/list"))).toBe(true);
});

test("/list over the web emits a projects event with items; selectProject switches active", async () => {
  const dir = scratch();
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} build`);
  await ch.send("/list");

  const proj = events.find((e) => e.type === "projects") as { type: "projects"; items: Array<{ id: string }> } | undefined;
  expect(proj).toBeTruthy();
  expect(proj!.items.length).toBe(1);

  ch.selectProject(proj!.items[0].id);
  expect(eng.registry.findByChat(42)?.id).toBe(proj!.items[0].id);
});

test("killProject removes the session and emits a refreshed projects event", async () => {
  const dir1 = scratch();
  const dir2 = scratch();
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send(`/open ${dir1} a`);
  await ch.send(`/open ${dir2} b`);

  const id = eng.registry.list()[0].id;
  expect(ch.killProject(id, "stale:target")).toEqual({ ok: false, code: "target_changed" });
  expect(eng.registry.get(id)).toBeDefined();
  expect(ch.killProject(id, stopTarget(eng.registry.get(id)!))).toEqual({ ok: true });

  expect(eng.registry.get(id)).toBeUndefined();
  const proj = events.filter((e) => e.type === "projects").pop() as { items: unknown[] } | undefined;
  expect(proj?.items.length).toBe(1);
});

test("/loop alone emits a loops event with runnable items", async () => {
  const f = fakeStart();
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send("/loop");

  const loops = events.find((e) => e.type === "loops") as { items: Array<{ name: string }> } | undefined;
  expect(loops).toBeTruthy();
  expect(loops?.items.find((l) => l.name === "green")).toBeTruthy();
});

test("openProject starts a project (form-driven) and it shows in state()", async () => {
  const dir = scratch();
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });

  await ch.openProject(dir, "build it");

  expect(eng.registry.list().length).toBe(1);
  const st = ch.state();
  expect(st.projects[0].folder).toBe(dir);
  expect(st.projects[0].task).toBe("build it");
  expect(st.loops.find((l) => l.name === "green")).toBeTruthy();
});

test("state exposes the selected worker SDK and setSdk changes new-session routing", () => {
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  expect(ch.state().sdk.provider).toBe("subscription");
  const res = ch.setSdk("codex");

  expect(res.ok).toBe(true);
  expect(res.sdk.provider).toBe("codex");
  expect(eng.cfg.providers.ownWork).toBe("codex");
  expect(eng.ledger.getMeta("worker_sdk_provider")?.value).toBe("codex");
  expect(ch.state().sdk.label).toContain("Codex");
  expect(events.some((e) => e.type === "sdk" && e.sdk.provider === "codex")).toBe(true);
});

test("typed /sdk over the web mutates config and emits an sdk event", async () => {
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send("/sdk codex");

  expect(eng.cfg.providers.ownWork).toBe("codex");
  expect(eng.ledger.getMeta("worker_sdk_provider")?.value).toBe("codex");
  expect(events.some((e) => e.type === "sdk" && e.sdk.provider === "codex")).toBe(true);
});

test("console exposes API credits independently of the Claude SDK provider", () => {
  const eng = engine(fakeStart().start);
  eng.cfg.workerEnv = { NEO_CLAUDE_API_KEY: "test-only-key" };
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  expect(ch.setSdk("claude-api").sdk).toMatchObject({ provider: "subscription", choice: "claude-api", claudeBilling: "api" });
  expect(ch.state().sdk.choice).toBe("claude-api");
  expect(ch.state().sdk.choices.filter(c => c.active).map(c => c.provider)).toEqual(["claude-api"]);
  expect(ch.setSdk("claude").sdk.choice).toBe("subscription");
});

test("resolveApproval returns false for an unknown id", async () => {
  const f = fakeStart();
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  expect(await decide(ch, "nope", "deny")).toBe(false);
});

test("createLoop validates, persists, and emits a refreshed loops event", () => {
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  const bad = ch.createLoop({ name: "", summary: "", folder: "/nope", prompt: "", goalKind: "command", triggerKind: "manual", maxIterations: 1 });
  expect(bad.ok).toBe(false);
  expect(eng.ledger.listLoopDefs()).toEqual([]);

  const ok = ch.createLoop({ name: "tidy", summary: "tidy up", folder: "/home/neo", prompt: "tidy", goalKind: "command", goalCommand: "true", triggerKind: "manual", maxIterations: 2 });
  expect(ok.ok).toBe(true);
  expect(eng.ledger.listLoopDefs().map((r) => r.name)).toContain("tidy");
  const loops = events.filter((e) => e.type === "loops") as Array<{ items: Array<{ name: string }> }>;
  expect(loops.some((e) => e.items.some((i) => i.name === "tidy"))).toBe(true);
});

test("deleteLoop removes a custom loop", () => {
  const f = fakeStart();
  const eng = engine(f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  ch.createLoop({ name: "tidy", summary: "t", folder: "/home/neo", prompt: "p", goalKind: "command", goalCommand: "true", triggerKind: "manual", maxIterations: 1 });
  expect(ch.deleteLoop("tidy").ok).toBe(true);
  expect(eng.ledger.listLoopDefs()).toEqual([]);
});

// --- operator-channel mirroring (Telegram <-> web) ---

/** A recording sink for the other surface (stands in for Telegram in these web tests). */
function recorder(id: string): OperatorSink & { lines: BusLine[] } {
  const lines: BusLine[] = [];
  return { id, lines, deliver: (l) => lines.push(l) };
}

test("a bus reply line (from the other surface) is emitted as a web message event", () => {
  const bus = createOperatorBus();
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 0, bus });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  bus.mirror("telegram", { kind: "reply", text: "from telegram worker", project: "eticket" });

  const msg = events.find((e) => e.type === "message") as { text: string; project?: string } | undefined;
  expect(msg?.text).toContain("from telegram worker");
  expect(msg?.project).toBe("eticket");
});

test("a bus echo line is emitted as a web echo event (operator's own message from elsewhere)", () => {
  const bus = createOperatorBus();
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 0, bus });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  bus.mirror("telegram", { kind: "echo", text: "typed on telegram" });

  const echo = events.find((e) => e.type === "echo") as { text: string } | undefined;
  expect(echo?.text).toBe("typed on telegram");
});

test("a bus notice line is emitted as a web notice event (approval-pending indicator)", () => {
  const bus = createOperatorBus();
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 0, bus });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  bus.mirror("telegram", { kind: "notice", text: "⏳ approval pending on Telegram: rm -rf" });

  const notice = events.find((e) => e.type === "notice") as { text: string } | undefined;
  expect(notice?.text).toContain("approval pending");
});

test("worker replies mirror to the bus (origin web) so Telegram sees them", async () => {
  const dir = scratch();
  const bus = createOperatorBus();
  const tg = recorder("telegram");
  bus.register(tg);
  const f = fakeStart((h) => h.onMessage("hi from web-started worker"));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 0, bus });

  await ch.send(`/open ${dir} do it`);

  expect(tg.lines.some((l) => l.kind === "reply" && l.text === "hi from web-started worker")).toBe(true);
});

test("an inbound conversational message mirrors an echo to the bus, but a slash-command does not", async () => {
  const bus = createOperatorBus();
  const tg = recorder("telegram");
  bus.register(tg);
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 0, bus });

  await ch.send("hello from the web console");
  expect(tg.lines.filter((l) => l.kind === "echo").map((l) => (l as { text: string }).text)).toEqual([
    "hello from the web console",
  ]);

  await ch.send("/help"); // a synchronous command — its own reply, not an echo
  expect(tg.lines.filter((l) => l.kind === "echo").length).toBe(1); // unchanged
});

test("a multi-line message keeps every line break: the worker brief and the Telegram echo", async () => {
  const dir = scratch();
  const bus = createOperatorBus();
  const tg = recorder("telegram");
  bus.register(tg);
  const tasks: string[] = [];
  const start = (o: Order, _h: RunHandlers): SessionRun => {
    tasks.push(o.task);
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => true, close: () => {}, closed: () => false, done: new Promise(() => {}) };
  };
  const ch = createWebChannel({ engine: engine(start), chatId: 0, bus });

  const brief = "first line\n\nالاستمارات:\n* سطر أول.\n* second";
  await ch.send(`/open ${dir} ${brief}`);
  expect(tasks).toEqual([brief]);

  // A follow-up reaches the worker as text.trim() (pipeline.ts): only the ends are trimmed.
  await ch.send("follow\nup");
  expect(tg.lines.filter((l) => l.kind === "echo").map((l) => (l as { text: string }).text)).toContain("follow\nup");
});

test("a web-raised escalation reaches the bus as a card line, and its answer does too (ADR-0102)", async () => {
  const dir = scratch();
  const bus = createOperatorBus();
  const tg = recorder("telegram");
  bus.register(tg);
  let captured!: RunHandlers;
  const f = fakeStart((h) => void (captured = h));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 0, bus });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} go`);
  void captured.onEscalation("risky shell: rm -rf build");

  const opened = tg.lines.find((l) => l.kind === "card") as { change: { event: string; reason?: string } } | undefined;
  expect(opened?.change.event).toBe("opened");
  expect(opened?.change.reason).toContain("rm -rf");

  const esc = events.find((e) => e.type === "escalation") as { id: string } | undefined;
  expect(await decide(ch, esc!.id, "allow")).toBe(true);
  const closed = tg.lines.filter((l) => l.kind === "card").map((l) => (l as { change: { event: string; answer?: { action: string; via: string } } }).change);
  expect(closed.at(-1)).toMatchObject({ event: "answered", answer: { action: "allow", via: "web" } });
});

test("an escalation from a console session is answered by a Telegram tap, and the console stops replaying it (ADR-0102)", async () => {
  const dir = scratch();
  const bus = createOperatorBus();
  let captured!: RunHandlers;
  const f = fakeStart((h) => void (captured = h));
  const eng = engine(f.start);
  const desk = createEscalationDesk({ ledger: eng.ledger, consoleLive: () => true, announce: (change) => bus.mirror("engine", { kind: "card", change }) });
  const ch = createWebChannel({ engine: eng, chatId: 0, bus, desk });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} go`);
  const verdict = captured.onEscalation("risky shell: rm -rf build");
  const esc = events.find((e) => e.type === "escalation") as { id: string } | undefined;
  expect(esc?.id).toBe(eng.ledger.listOpenDecisions()[0]!.id); // the escalation id is the decision id

  expect(desk.answer(esc!.id, "allow", { via: "telegram", operatorId: 1 }).outcome).toBe("applied"); // the Telegram tap
  expect(await verdict).toBe("allow");

  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e), { after: 0 });
  expect(late.filter((e) => e.type === "escalation")).toEqual([]); // nothing left to click
  expect(await decide(ch, esc!.id, "deny")).toBe(false);
  expect(events.some((e) => e.type === "notice" && e.text.includes("allow on Telegram"))).toBe(true);
});

test("the web channel emits one card event per change, and an answered escalation is not replayed after a reconnect with Last-Event-ID (ADR-0102)", async () => {
  const dir = scratch();
  const bus = createOperatorBus();
  let captured!: RunHandlers;
  const f = fakeStart((h) => void (captured = h));
  const eng = engine(f.start);
  const desk = createEscalationDesk({ ledger: eng.ledger, consoleLive: () => true, announce: (change) => bus.mirror("engine", { kind: "card", change }) });
  const ch = createWebChannel({ engine: eng, chatId: 0, bus, desk });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  await ch.send(`/open ${dir} go`);
  const verdict = captured.onEscalation("risky shell: rm -rf build");
  const esc = events.find((e) => e.type === "escalation") as { id: string } | undefined;
  expect(desk.answer(esc!.id, "allow", { via: "telegram", operatorId: 1 }).outcome).toBe("applied");
  await verdict;
  const changes = events.filter((e) => e.type === "card").map((e) => (e as { change: { subject: string; event: string } }).change);
  expect(changes.map((c) => c.event)).toEqual(["opened", "answered"]);
  expect(changes.every((c) => c.subject === `dec:${esc!.id}`)).toBe(true);

  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e), { after: 0 });
  expect(late.filter((e) => e.type === "card" || e.type === "escalation")).toEqual([]);
});

test("sendFile emits a file event and registers a token getFile can resolve", () => {
  const f = fakeStart();
  const ch = createWebChannel({ engine: engine(f.start), chatId: 0 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));

  const token = ch._testSendFile("/tmp/report.pdf", "done"); // test seam added in Step 3

  const fileEvent = events.find((e) => e.type === "file") as { type: "file"; name: string; url: string };
  expect(fileEvent.name).toBe("report.pdf");
  expect(fileEvent.url).toContain(encodeURIComponent(token));
  expect(ch.getFile(token)).toBe("/tmp/report.pdf");
});

test("todo(): the console's queue actions run the shared /todo command against the engine's queue", async () => {
  const { createTodoQueue } = await import("../src/engine/todo-queue");
  const eng = engine(fakeStart().start);
  const todo = createTodoQueue({ ledger: eng.ledger, registry: eng.registry, onFailure: () => "continue" });
  const ch = createWebChannel({ engine: { ...eng, todo }, chatId: 42 });
  expect(ch.todo("").text).toContain("every project queue is empty");
  expect(ch.todo("cancel 7").text).toContain("No todo #7");
  expect(createWebChannel({ engine: eng, chatId: 42 }).todo("").text).toContain("unavailable");
});

// ADR-0014: the console feed is a bounded replay window, resumed by event id.
function windowed(feedWindow: number, onStart?: (h: RunHandlers) => void) {
  const eng = engine(fakeStart(onStart).start);
  eng.cfg.webFeedWindow = feedWindow;
  return { eng, ch: createWebChannel({ engine: eng, chatId: 42 }) };
}
const texts = (es: WebEvent[]) => es.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);

test("a new subscriber gets only the newest webFeedWindow events, oldest first", () => {
  const { ch } = windowed(3);
  for (let i = 1; i <= 5; i++) ch.notify(`line ${i}`);
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  expect(events.length).toBe(3);
  expect(texts(events).map((t) => t.match(/line \d/)?.[0])).toEqual(["line 3", "line 4", "line 5"]);
});

test("every feed event carries an increasing id; a resume point replays only later events", () => {
  const { ch } = windowed(10);
  for (let i = 1; i <= 4; i++) ch.notify(`line ${i}`);
  const ids: number[] = [];
  ch.subscribe((_e, id) => ids.push(id));
  expect(ids.length).toBe(4);
  expect([...ids].sort((a, b) => a - b)).toEqual(ids);
  expect(new Set(ids).size).toBe(4);

  const resumed: WebEvent[] = [];
  ch.subscribe((e) => resumed.push(e), { after: ids[2] });
  expect(texts(resumed).length).toBe(1);
  expect(texts(resumed)[0]).toContain("line 4");
});

test("a pending escalation older than the window is still replayed; an answered one is not", async () => {
  const dir = scratch();
  let h!: RunHandlers;
  const { ch } = windowed(2, (x) => void (h = x));
  await ch.send(`/open ${dir} go`);
  void h.onEscalation("pending one");
  const answeredP = h.onEscalation("answered one");
  const first: WebEvent[] = [];
  ch.subscribe((e) => first.push(e));
  const answered = first.find((e) => e.type === "escalation" && e.reason.includes("answered")) as { id: string };
  await decide(ch, answered.id, "deny");
  await answeredP;
  for (let i = 0; i < 5; i++) ch.notify(`noise ${i}`); // pushes both escalations out of the window

  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e));
  const reasons = late.filter((e) => e.type === "escalation").map((e) => (e as { reason: string }).reason);
  expect(reasons).toEqual(["pending one"]);
});

test("a resumed subscriber that already has a pending escalation does not get it again", async () => {
  const dir = scratch();
  let h!: RunHandlers;
  const { ch } = windowed(2, (x) => void (h = x));
  await ch.send(`/open ${dir} go`);
  void h.onEscalation("pending one");
  let last = 0;
  ch.subscribe((_e, id) => (last = id));
  for (let i = 0; i < 5; i++) ch.notify(`noise ${i}`);
  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e), { after: last });
  expect(late.filter((e) => e.type === "escalation").length).toBe(0);
});

test("feed ids keep increasing across a daemon restart, so an open console's stale resume point never hides new events", async () => {
  const before = windowed(10).ch;
  before.notify("old");
  let staleId = 0;
  before.subscribe((_e, id) => (staleId = id));
  await Bun.sleep(2);
  const after = windowed(10).ch; // a fresh channel = the daemon after a restart
  after.notify("new");
  const got: WebEvent[] = [];
  after.subscribe((e) => got.push(e), { after: staleId });
  expect(texts(got).some((t) => t.includes("new"))).toBe(true);
});

// The feed window (ADR-0014, console) meets the approval timeout (ADR-0012, governor): an escalation
// the engine gave up on is denied AND no longer replayed — a console must not show a dead prompt.
test("a timed-out escalation is not replayed to a console that connects later", async () => {
  const dir = scratch();
  let h!: RunHandlers;
  const { eng, ch } = windowed(10, (x) => void (h = x));
  eng.cfg.governor = { ...DEFAULT_GOVERNOR_CFG, approvalRemindMs: 0, approvalTimeoutMs: 20 };
  await ch.send(`/open ${dir} go`);
  const verdict = await h.onEscalation("nobody answers");
  expect(verdict).toBe("deny");
  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e));
  expect(late.filter((e) => e.type === "escalation")).toEqual([]);
});

// ── the cause seam on the web (ADR-0015, spec §4.1 rule 2 + §6) ──────────────────────────────

function traced(start = fakeStart().start) {
  const eng = engine(start);
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry });
  const bus = createOperatorBus();
  const ch = createWebChannel({ engine: { ...eng, trace }, chatId: 0, bus });
  const events: Array<{ e: WebEvent; id: number }> = [];
  ch.subscribe((e, id) => events.push({ e, id }));
  return { eng, trace, bus, ch, events };
}
type Ided = { msgId?: number; threadId?: number };

test("a web message opens a thread; its reply event carries msgId and threadId; the composer inside a thread joins it", async () => {
  const t = traced();
  await t.ch.send("hello there"); // no project: the pipeline answers with its usage line
  const reply = t.events.map((x) => x.e).find((e) => e.type === "message") as (WebEvent & Ided) | undefined;
  expect(reply?.msgId).toBeGreaterThan(0);
  const row = t.eng.ledger.messageById(reply!.msgId!)!;
  expect(reply!.threadId).toBe(row.threadId!);
  const root = t.eng.ledger.messageById(row.threadId!)!;
  expect(root).toMatchObject({ role: "user", content: "hello there", surface: "web" });

  await t.ch.send("and more", { threadId: reply!.threadId });
  const inThread = t.eng.ledger.messagesInThread(reply!.threadId!, { limit: 10 }).filter((m) => m.role === "user");
  expect(inThread.map((m) => m.content)).toEqual(["and more", "hello there"]);
});

test("the thread composer delivers to the thread's project, not to the focused one (AC3.4)", async () => {
  const got: string[] = [];
  const t = traced(((o: Order, h: RunHandlers) => {
    const run = fakeStart().start(o, h);
    return { ...run, followUp: (x: string) => void got.push(`${o.folder}:${x}`) };
  }) as ReturnType<typeof fakeStart>["start"]);
  const gold = scratch();
  const acme = scratch();
  await t.ch.send(`/open ${gold} start`);
  await t.ch.send(`/open ${acme} start`);
  const [g, a] = t.eng.registry.list();
  for (const s of [g, a]) t.eng.registry.setStatus(s.id, "running");
  t.eng.registry.setFocus(0, a.id, "pinned");
  const cause = t.trace.inbound({ chatId: 0, text: "gold work", surface: "web" });
  t.trace.outbound({ chatId: 0, text: "on it", cause, project: g.name, folder: gold });
  await t.ch.send("next step", { threadId: cause.threadId });
  expect(got).toEqual([`${gold}:next step`]);
});

test("a slash typed in a thread leaves no focus behind; a pin survives a thread message", async () => {
  const got: string[] = [];
  const t = traced(((o: Order, h: RunHandlers) => {
    const run = fakeStart().start(o, h);
    return { ...run, followUp: (x: string) => void got.push(`${o.folder}:${x}`) };
  }) as ReturnType<typeof fakeStart>["start"]);
  const gold = scratch();
  const acme = scratch();
  await t.ch.send(`/open ${gold} start`);
  await t.ch.send(`/open ${acme} start`);
  const [g, a] = t.eng.registry.list();
  for (const s of [g, a]) t.eng.registry.setStatus(s.id, "running");
  t.eng.registry.clearFocus(0);
  const cause = t.trace.inbound({ chatId: 0, text: "gold work", surface: "web" });
  t.trace.outbound({ chatId: 0, text: "on it", cause, project: g.name, folder: gold });
  await t.ch.send("/frobnicate", { threadId: cause.threadId });
  expect(t.eng.registry.getFocus(0)).toBeUndefined();
  t.eng.registry.setFocus(0, a.id, "pinned");
  await t.ch.send("next step", { threadId: cause.threadId });
  expect(got).toEqual([`${gold}:next step`]);
  expect(t.eng.registry.getFocus(0)).toMatchObject({ session: { id: a.id }, mode: "pinned" });
});

test("CF.15 the web never restores a pin onto a customer session", async () => {
  const t = traced(fakeStart().start);
  const gold = scratch();
  await t.ch.send(`/open ${gold} start`);
  const g = t.eng.registry.list()[0]!;
  t.eng.registry.setStatus(g.id, "running");
  const cust = t.eng.registry.add({ id: "cust", source: "neo", folder: gold, task: "t", chatId: -1, createdAt: 0 }, 0, { lane: { kind: "read-only", projectFolder: gold, customer: true } });
  const cause = t.trace.inbound({ chatId: 0, text: "gold work", surface: "web" });
  t.trace.outbound({ chatId: 0, text: "on it", cause, project: g.name, folder: gold });
  t.eng.registry.setFocus(0, cust.id, "pinned");
  await t.ch.send("next step", { threadId: cause.threadId });
  expect(t.eng.registry.getFocus(0)).toBeUndefined();
});

test("an engine command typed on the web opens no thread; /trace answers on the web", async () => {
  const t = traced();
  await t.ch.send("hello there");
  const before = t.eng.ledger.conversation(0).length;
  const reply = t.events.map((x) => x.e).find((e) => e.type === "message") as WebEvent & Ided;
  await t.ch.send(`/trace ${t.trace.ref(reply.msgId!)}`);
  await t.ch.send("/todo");
  expect(t.eng.ledger.conversation(0).length).toBe(before);
  const last = t.events.map((x) => x.e).filter((e) => e.type === "message").at(-2) as { text: string };
  expect(last.text).toContain(t.trace.ref(reply.threadId!));
});

test("a Telegram echo and reply mirrored onto the web keep their msgId and threadId", () => {
  const t = traced();
  t.bus.mirror("telegram", { kind: "echo", text: "from the phone", msgId: 5, threadId: 4 });
  t.bus.mirror("telegram", { kind: "reply", text: "worker line", msgId: 6, threadId: 4 });
  const [echo, msg] = t.events.map((x) => x.e) as Array<WebEvent & Ided>;
  expect(echo).toMatchObject({ type: "echo", msgId: 5, threadId: 4 });
  expect(msg).toMatchObject({ type: "message", msgId: 6, threadId: 4 });
});

test("a trace that fails on inbound never blocks the operator's web message", async () => {
  const t = traced();
  const broken = { ...t.trace, inbound: () => { throw new Error("ledger is locked"); } };
  const ch = createWebChannel({ engine: { ...t.eng, trace: broken }, chatId: 0 });
  const got: WebEvent[] = [];
  ch.subscribe((e) => got.push(e));
  await ch.send("hello there");
  expect(got.some((e) => e.type === "message")).toBe(true); // the pipeline still answered
});

// P3 Task 3.3 (ADR-0017): a thread that changes state is pushed to the console once, so the thread
// list moves its row without a re-fetch; no change → no event.
test("a thread state change is one `thread` event; an unchanged refresh is none", () => {
  const eng = engine(fakeStart().start);
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry, now: () => 5000 });
  const ch = createWebChannel({ engine: { ...eng, trace }, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  const cause = trace.inbound({ chatId: 42, text: "ship the fare list", surface: "web" });
  trace.outbound({ chatId: 42, text: "on it", cause, project: "gold", folder: "/home/gold" });
  const before = events.filter((e) => e.type === "thread").length;
  trace.refreshThread(cause.threadId); // nothing changed
  expect(events.filter((e) => e.type === "thread").length).toBe(before);
  eng.ledger.openDecision({ kind: "decision", question: "ship?", cause });
  trace.refreshThread(cause.threadId);
  trace.refreshThread(cause.threadId);
  const changes = events.filter((e) => e.type === "thread");
  expect(changes.length).toBe(before + 1);
  expect(changes.at(-1)).toMatchObject({ type: "thread", id: cause.threadId, state: "waiting", project: "gold", title: "ship the fare list", updatedAt: 5000 });
});

// P3 review minors 2-5: a live row keeps its counts and ref, moves on every new message, and the
// events are live only (never replayed — the thread list re-fetches on open).
test("a new line in a thread is a `thread` event with its ref and counts, even when the state holds", () => {
  const eng = engine(fakeStart().start);
  let clock = 1000;
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry, now: () => clock });
  const ch = createWebChannel({ engine: { ...eng, trace }, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  const cause = trace.inbound({ chatId: 42, text: "ship it", surface: "web" });
  clock = 2000;
  trace.outbound({ chatId: 42, text: "on it", cause });
  const last = events.filter((e) => e.type === "thread").at(-1);
  expect(last).toMatchObject({ type: "thread", id: cause.threadId, state: "done", updatedAt: 2000, ref: trace.ref(cause.threadId), messages: 2, openDecisions: 0, activeTodos: 0 });
});

test("thread events are not replayed to a console that connects later", () => {
  const eng = engine(fakeStart().start);
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry });
  const ch = createWebChannel({ engine: { ...eng, trace }, chatId: 42 });
  ch.subscribe(() => {});
  trace.inbound({ chatId: 42, text: "ship it", surface: "web" });
  const late: WebEvent[] = [];
  ch.subscribe((e) => late.push(e));
  expect(late.filter((e) => e.type === "thread")).toEqual([]);
});

test("a throwing thread listener is contained: the refresh still stores the state", () => {
  const eng = engine(fakeStart().start);
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry });
  trace.onThreadChange(() => {
    throw new Error("listener broke");
  });
  const cause = trace.inbound({ chatId: 42, text: "x", surface: "web" });
  eng.ledger.openDecision({ kind: "decision", question: "?", cause });
  expect(() => trace.refreshThread(cause.threadId)).not.toThrow();
  expect(eng.ledger.threadById(cause.threadId)!.state).toBe("waiting");
});

test("search hits reach the console as safe HTML with the match marked", () => {
  const eng = engine(fakeStart().start);
  const trace = createTrace({ ledger: eng.ledger, registry: eng.registry });
  const ch = createWebChannel({ engine: { ...eng, trace }, chatId: 42 });
  const cause = trace.inbound({ chatId: 42, text: "fix <the> fare list", surface: "web" });
  const r = ch.search("fare", { limit: 10 });
  expect(r.rows[0]).toMatchObject({ threadId: cause.threadId, threadRef: trace.ref(cause.threadId) });
  expect(r.rows[0]!.snippet).toBe("fix &lt;the&gt; <mark>fare</mark> list");
});

// P4 Task 4.6: /attention on the web is an `attention` event with its items; the one-tap actions run
// the same engine rules as a Telegram tap.
test("/attention emits an attention event; attentionAction applies the shared rules", async () => {
  const eng = engine(fakeStart().start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  reconcile(eng.ledger, "engine", "gold", [{ project: "gold", folder: "/home/gold", source: "engine", kind: "queue_paused", key: "/home/gold", title: "todo queue paused 7h", severity: "normal" }], 100);
  await ch.send("/attention");
  const ev = events.find((e) => e.type === "attention") as { text: string; items: Array<{ id: number }> } | undefined;
  expect(ev?.text).toContain("attention: 1 open");
  expect(ev?.items.map((i) => i.id)).toEqual([1]);
  expect(await attend(ch, 1, "dismiss")).toMatchObject({ ok: true });
  expect(listOpen(eng.ledger, { now: Date.now() })).toEqual([]);
});

// WCCA W3 T20 (ADR-0097): the PR wiring reaches the console's attention taps and its /pr command.
test("W3: the console's group tap and /pr use the PR wiring the daemon passes", async () => {
  const eng = engine(fakeStart().start);
  const queued: string[] = [];
  const todo = {
    launcher: () => ({ deps: {} as never, replyChat: 1 }),
    submit: async (p: { project: string; brief: string }) => {
      queued.push(p.project);
      const t = eng.ledger.addTodo({ project: "shop", folder: p.project, brief: p.brief, workClass: "background", createdBy: "operator" }, 1000);
      return `queued #${t.id}`;
    },
  };
  const pr = { deps: { ledger: eng.ledger, cfg: () => ({ ...DEFAULT_PR_CFG, deps: { ...DEFAULT_PR_CFG.deps, enabled: true } }), todo: () => todo as never, now: () => 1000 } };
  reconcile(eng.ledger, "github", "shop", [
    { project: "shop", folder: "/home/shop", source: "github", kind: "pr_open", key: "1", title: "PR #1", severity: "low", facts: { pr: 1, bot: 1, base: "main", ci: "success", grouped: 1, dep: "x", from: "1.0.0", to: "1.1.0", jump: "minor" } },
    { project: "shop", folder: "/home/shop", source: "github", kind: "dep_updates", key: "main", title: "1 dependency updates", severity: "low", facts: { count: 1, base: "main" } },
  ], 100);
  const item = eng.ledger.attentionRows("shop", "github").find((r) => r.kind === "dep_updates")!;
  const off = createWebChannel({ engine: eng, chatId: 42 });
  expect((await attend(off, item.id, "deps_test")).ok).toBe(false);
  const ch = createWebChannel({ engine: eng, chatId: 42, pr });
  expect(await attend(ch, item.id, "deps_test")).toMatchObject({ ok: true });
  expect(queued).toEqual(["/home/shop"]);
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  eng.ledger.upsertPrLink({ repo: "o/shop", number: 5, project: "shop", folder: "/home/shop", origin: "agent", title: "Fix", url: "u", headBranch: "b", baseBranch: "main" }, 1);
  await ch.send("/pr");
  expect(JSON.stringify(events)).toContain("shop#5");
});

// ADR-0025: the server renders each feed line once — Markdown or a step line as code — with its tone.
test("a worker line is emitted as rendered HTML with a tone; a step line's command is a code block", async () => {
  const dir = scratch();
  const f = fakeStart((h) => {
    h.onMessage("| a | n |\n|---|---|\n| x | 1 |");
    h.onMessage("🔧 Bash: ls -la", "tool");
    h.onMessage("⚠️ ↳ Exit code 2", "tool");
  });
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send(`/open ${dir} do it`);
  const msgs = events.filter((e) => e.type === "message") as Array<{ text: string; tone?: string }>;
  expect(msgs.find((m) => m.text.includes('<div class="tbl">'))?.tone).toBe("");
  expect(msgs.find((m) => m.text.includes('data-lang="bash"'))?.tone).toBe("tool");
  expect(msgs.find((m) => m.text.includes("Exit code"))?.tone).toBe("error");
});

test("an escalation event carries the reason as safe HTML, the shell command as code", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart((h) => void (captured = h));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send(`/open ${dir} go`);
  void captured.onEscalation("risky shell command: rm -rf <build>");
  const esc = events.find((e) => e.type === "escalation") as { reason: string; html?: string } | undefined;
  expect(esc?.reason).toBe("risky shell command: rm -rf <build>");
  expect(esc?.html).toBe('risky shell command<pre class="code" data-lang="bash"><code>rm -rf &lt;build&gt;</code></pre>');
});

// ── staged attachments travel with their message (ADR-0026) ─────────────────────────────────

/** A traced channel with one running, pinned project; `got` records what reaches its worker. */
async function withProject() {
  const got: string[] = [];
  const t = traced(((o: Order, h: RunHandlers) => {
    const run = fakeStart().start(o, h);
    return { ...run, followUp: (x: string) => void got.push(x) };
  }) as ReturnType<typeof fakeStart>["start"]);
  const dir = scratch();
  await t.ch.send(`/open ${dir} start`);
  const s = t.eng.registry.list()[0]!;
  t.eng.registry.setStatus(s.id, "running");
  t.eng.registry.setFocus(0, s.id, "pinned");
  return { ...t, got, dir };
}
const staged = (r: unknown) => {
  if (!r || typeof r !== "object" || !("token" in r)) throw new Error(`not staged: ${JSON.stringify(r)}`);
  return r as { token: string; name: string; size: number };
};
const userRows = (t: { eng: { ledger: ReturnType<typeof openLedger> } }) => t.eng.ledger.conversation(0, 50).filter((m) => m.role === "user").map((m) => m.content);

test("staging saves the file to the project's inbox and sends nothing", async () => {
  const t = await withProject();
  const before = t.got.length;
  const a = staged(t.ch.stage({ name: "shot.png", bytes: new Uint8Array([1, 2, 3]) }));
  expect(a).toMatchObject({ name: "shot.png", size: 3 });
  expect(existsSync(join(t.dir, "inbox", "shot.png"))).toBe(true);
  expect(t.got.length).toBe(before);
});

test("text + staged files → ONE message: one ledger row, one prompt, the text then every path", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "shot.png", bytes: new Uint8Array([1]) }));
  const b = staged(t.ch.stage({ name: "spec.pdf", bytes: new Uint8Array([2]) }));
  await t.ch.send("use these", { attachments: [a.token, b.token] });
  const want = withAttachments("use these", [
    { name: "shot.png", path: join(t.dir, "inbox", "shot.png") },
    { name: "spec.pdf", path: join(t.dir, "inbox", "spec.pdf") },
  ]);
  expect(t.got.at(-1)).toBe(want);
  expect(userRows(t).filter((c) => c.includes("shot.png"))).toEqual([want]);
});

test("files with no text are one message with just the list", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "notes.txt", bytes: new Uint8Array([1]) }));
  await t.ch.send("", { attachments: [a.token] });
  expect(t.got.at(-1)).toBe(withAttachments("", [{ name: "notes.txt", path: join(t.dir, "inbox", "notes.txt") }]));
});

test("a token is one-shot; a send naming a used or unknown token is refused whole; a discarded file is deleted", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "a.txt", bytes: new Uint8Array([1]) }));
  await t.ch.send("first", { attachments: [a.token] });
  const sent = t.got.length;
  const rows = userRows(t).length;
  // A reload or the TTL forgot the file: the words must not go out without it (nor an empty prompt).
  expect(t.ch.check("again", { attachments: [a.token, "nope"] })).toEqual({ error: "expired" });
  expect(t.ch.check("", { attachments: ["nope"] })).toEqual({ error: "expired" });
  await t.ch.send("again", { attachments: [a.token, "nope"] });
  await t.ch.send("", { attachments: ["nope"] });
  expect(t.got.length).toBe(sent);
  expect(userRows(t).length).toBe(rows);
  const b = staged(t.ch.stage({ name: "b.txt", bytes: new Uint8Array([1]) }));
  const path = join(t.dir, "inbox", "b.txt");
  expect(t.ch.discard(b.token)).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(t.ch.discard(b.token)).toBe(false);
  expect(t.ch.check("after discard", { attachments: [b.token] })).toEqual({ error: "expired" });
});

test("check passes plain text and known tokens, and never takes them", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "a.txt", bytes: new Uint8Array([1]) }));
  expect(t.ch.check("hello")).toEqual({ ok: true });
  expect(t.ch.check("use it", { attachments: [a.token] })).toEqual({ ok: true });
  expect(t.ch.check("use it", { attachments: [a.token] })).toEqual({ ok: true });
  await t.ch.send("use it", { attachments: [a.token] });
  expect(t.got.at(-1)).toBe(withAttachments("use it", [{ name: "a.txt", path: join(t.dir, "inbox", "a.txt") }]));
});

test("inside a thread: the file lands in the thread's project inbox and the message joins the thread", async () => {
  const got: string[] = [];
  const t = traced(((o: Order, h: RunHandlers) => {
    const run = fakeStart().start(o, h);
    return { ...run, followUp: (x: string) => void got.push(`${o.folder}:${x}`) };
  }) as ReturnType<typeof fakeStart>["start"]);
  const gold = scratch();
  const acme = scratch();
  await t.ch.send(`/open ${gold} start`);
  await t.ch.send(`/open ${acme} start`);
  const [g, a] = t.eng.registry.list();
  for (const s of [g!, a!]) t.eng.registry.setStatus(s.id, "running");
  t.eng.registry.setFocus(0, a!.id, "pinned");
  const cause = t.trace.inbound({ chatId: 0, text: "gold work", surface: "web" });
  t.trace.outbound({ chatId: 0, text: "on it", cause, project: g!.name, folder: gold });
  const f = staged(t.ch.stage({ name: "diagram.png", bytes: new Uint8Array([9]) }, { threadId: cause.threadId }));
  const path = join(gold, "inbox", "diagram.png");
  expect(existsSync(path)).toBe(true);
  await t.ch.send("see the diagram", { threadId: cause.threadId, attachments: [f.token] });
  expect(got.at(-1)).toBe(`${gold}:${withAttachments("see the diagram", [{ name: "diagram.png", path }])}`);
  const inThread = t.eng.ledger.messagesInThread(cause.threadId!, { limit: 10 }).filter((m) => m.role === "user");
  expect(inThread[0]!.content).toContain(path);
});

test("a slash line with files is refused unless it is an order; the files stay staged", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "x.txt", bytes: new Uint8Array([1]) }));
  const rows = userRows(t).length;
  // A console command cannot carry files, and the pipeline would answer "not an order" and lose them.
  expect(t.ch.check("/list", { attachments: [a.token] })).toEqual({ error: "command" });
  await t.ch.send("/list", { attachments: [a.token] });
  expect(userRows(t).length).toBe(rows);
  // An order carries its files: the list becomes part of the task.
  const dir = scratch();
  expect(t.ch.check(`/open ${dir} read the spec`, { attachments: [a.token] })).toEqual({ ok: true });
  await t.ch.send(`/open ${dir} read the spec`, { attachments: [a.token] });
  expect(userRows(t)).toContain(withAttachments(`/open ${dir} read the spec`, [{ name: "x.txt", path: join(t.dir, "inbox", "x.txt") }]));
});

test("a thread send that asks to clarify keeps its files staged", async () => {
  const t = await withProject();
  const a = staged(t.ch.stage({ name: "x.txt", bytes: new Uint8Array([1]) }));
  await t.ch.send("for the old thread", { threadId: 9_999, attachments: [a.token] });
  expect(t.ch.check("again", { attachments: [a.token] })).toEqual({ ok: true });
});

test("staging with no project to receive it is refused", () => {
  const t = traced();
  expect(t.ch.stage({ name: "a.txt", bytes: new Uint8Array([1]) })).toEqual({ error: "no active project" });
});

test("ADR-0054 C1: a WAITING thread row carries its waiting items — owner and next action", () => {
  const eng = engine(fakeStart(() => {}).start);
  const root = eng.ledger.insertMessage({ chatId: 42, role: "user", content: "fix the wallet", at: 1_000, surface: "web", kind: "text" });
  eng.ledger.insertThread({ id: root, origin: "operator", title: "fix the wallet", state: "waiting", createdAt: 1_000 });
  eng.ledger.setMessageThread(root, root);
  const d = eng.ledger.openDecision({ kind: "decision", question: "Run the prod migration?", folder: "/home/p", project: "p", orderId: "o-1", cause: { msgId: root, threadId: root } }, 1_000);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  const row = ch.threads({ state: "waiting" }, { limit: 10 }).rows.find((r) => r.id === root) as unknown as { waiting?: Array<{ id: string; owner: string; next: string }> };
  expect(row?.waiting).toEqual([expect.objectContaining({ id: d, owner: "operator", next: "answer" })]);
  // The Queue view reads the same list.
  expect((ch.state() as unknown as { waiting: Array<{ id: string }> }).waiting.map((i) => i.id)).toContain(d);
});

test("ADR-0054 D2: the console state carries the deploy gap for the header", () => {
  const gap = { running: "4452b94", branch: "master", integration: "dev", commits: 87, days: 11, high: true, adrs: [] };
  const ch = createWebChannel({ engine: engine(fakeStart(() => {}).start), chatId: 42, deployGap: () => gap });
  expect((ch.state() as unknown as { deploy?: unknown }).deploy).toEqual(gap);
  const none = createWebChannel({ engine: engine(fakeStart(() => {}).start), chatId: 42 });
  expect((none.state() as unknown as { deploy?: unknown }).deploy).toBeUndefined();
});

// ── ADR-0067: /find, /remember and /forget typed in the console's own chat box ─────────────────────
import type { HistoryQuery, RememberInput, TaskHistory } from "../src/engine/history/index";

function webHistory() {
  const calls = { queries: [] as HistoryQuery[], saved: [] as RememberInput[], forgot: 0 };
  const h: TaskHistory = {
    async search(q) {
      calls.queries.push(q);
      return { ok: true, mode: { meaning: "on" }, hits: [{ ref: "todo:884", kind: "todo", project: "gold", at: Date.UTC(2026, 9, 20), title: "bus seats not freeing up", snippet: "the seats stay taken", todo: 884, commits: [], archived: false, via: ["words"], provenance: { origin: "ledger", indexedAt: Date.UTC(2026, 9, 20), stale: [] } }] };
    },
    remember(e) {
      calls.saved.push(e);
      return { ok: true, ref: "mem:7", duplicate: false };
    },
    indexTick: async () => ({}) as never,
    async forget() {
      calls.forgot++;
      return { ok: true, chunks: 1, points: 1, pendingPoints: 0 };
    },
    status: () => ({}) as never,
    close() {},
  };
  return { h, calls };
}

test("the console chat box answers /find and /remember from the task history, not 'unavailable'", async () => {
  const { h, calls } = webHistory();
  const ch = createWebChannel({ engine: { ...engine(fakeStart().start), history: h }, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send("/find bus seats p:gold");
  await ch.send("/remember gold fees live in config p:gold");
  const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
  expect(calls.queries[0]).toMatchObject({ query: "bus seats", project: "gold" });
  expect(texts.some((t) => t.includes("bus seats not freeing up"))).toBe(true);
  expect(texts.some((t) => t.includes("not available"))).toBe(false);
  // The console's own rate-limit session, the same one the History tab uses.
  expect(calls.saved).toEqual([{ text: "gold fees live in config", project: "gold", by: "operator", session: "console" }]);
  expect(texts.some((t) => t.includes("Saved as mem:7"))).toBe(true);
});

test("/forget in the console chat box shows the entry and points to the History tab; nothing is removed", async () => {
  const { h, calls } = webHistory();
  const ch = createWebChannel({ engine: { ...engine(fakeStart().start), history: h }, chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send("/forget todo:884 wrong project");
  const ev = events.find((e) => e.type === "history_forget") as { text: string; ref: string } | undefined;
  expect(ev?.ref).toBe("todo:884");
  expect(ev?.text).toContain("bus seats not freeing up");
  expect(calls.forgot).toBe(0);
  // The console renders the pointer from its catalogues, translated (not copied) in Arabic.
  const { createConsoleI18n } = await import("../src/frontends/web/i18n");
  expect(createConsoleI18n("ar").t("history.forgetInTab")).not.toBe(createConsoleI18n("en").t("history.forgetInTab"));
  expect(createConsoleI18n("en").exists("history.forgetInTab")).toBe(true);
  // Without a history the chat box says so.
  const off = createWebChannel({ engine: engine(fakeStart().start), chatId: 42 });
  const offEvents: WebEvent[] = [];
  off.subscribe((e) => offEvents.push(e));
  await off.send("/find bus");
  expect(offEvents.some((e) => e.type === "message" && (e as { text: string }).text.includes("not available"))).toBe(true);
});

test('selecting Codex in the console routes the next direct project open to Codex', async () => {
  const dir = scratch();
  const f = fakeStart();
  let provider: unknown;
  const eng = engine(((order: Order, handlers: RunHandlers, deps?: import('../src/engine/session-runner').RunDeps) => { provider = deps?.provider; return f.start(order, handlers); }) as typeof f.start);
  const ch = createWebChannel({ engine: eng, chatId: 42 });
  expect(ch.setSdk('codex').ok).toBe(true);
  await ch.openProject(dir, 'read project');
  expect(provider).toBe('codex');
  f.finish({ ok: true, sessionId: 'codex-id', summary: 'done', costUsd: 0 });
});

// --- WCCA W2 T28: the console loop form (observe default, go live) ---
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import type { ActionResult, CardAction, CardActor } from "../src/engine/card-actions";
import type { AttentionAction } from "../src/engine/attention-actions";
/** An escalation verdict through the one action path (what the console's card route does). */
const decide = async (ch: { cards: { apply(a: CardAction, w: CardActor): Promise<ActionResult> } }, id: string, v: "allow" | "deny"): Promise<boolean> =>
  (await ch.cards.apply({ kind: "escalation", id, verdict: v }, { surface: "web", operatorId: 1 })).ok;
/** An attention action through the one action path. */
const attend = (ch: { cards: { apply(a: CardAction, w: CardActor): Promise<ActionResult> } }, id: number, action: AttentionAction): Promise<ActionResult> =>
  ch.cards.apply({ kind: "attention", id, action }, { surface: "web", operatorId: 1 });


const t28Input = { name: "tidy", summary: "t", folder: "/home/neo", prompt: "p", goalKind: "command" as const, goalCommand: "true", triggerKind: "manual" as const, maxIterations: 1 };

test("T28: a console-created loop is observed by default and honours loops.observeNewLoops: false", () => {
  const a = createWebChannel({ engine: engine(fakeStart().start), chatId: 42 });
  expect(a.createLoop(t28Input).ok).toBe(true);
  expect(a.state().loops.find((l) => l.name === "tidy")?.observe).toBe(true);
  expect(a.state().loopsObserveDefault).toBe(true);

  const eng = { ...engine(fakeStart().start), cfg: { ...cfg(), loops: { ...DEFAULT_LOOPS_CFG, observeNewLoops: false } } };
  const b = createWebChannel({ engine: eng, chatId: 42 });
  expect(b.createLoop(t28Input).ok).toBe(true);
  expect(b.state().loops.find((l) => l.name === "tidy")?.observe).toBe(false);
  expect(b.state().loopsObserveDefault).toBe(false);
});

test("T28: setLoopObserve flips the override, refreshes the loops event, refuses an unknown loop", () => {
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 42 });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  ch.createLoop(t28Input);
  expect(ch.setLoopObserve("tidy", false)).toEqual({ ok: true });
  expect(ch.state().loops.find((l) => l.name === "tidy")?.observe).toBe(false);
  const last = events.filter((e) => e.type === "loops").pop() as { items: Array<{ name: string; observe: boolean }> };
  expect(last.items.find((i) => i.name === "tidy")?.observe).toBe(false);
  expect(ch.setLoopObserve("tidy", true).ok).toBe(true);
  expect(ch.state().loops.find((l) => l.name === "tidy")?.observe).toBe(true);
  expect(ch.setLoopObserve("nope", false).ok).toBe(false);
});

// Roadmap step 6: a session the operator opens from the web console gets ask_operator (ADR-0049) because the
// console wires the same decision poster Telegram does. The tool is attached exactly when postDecision is wired.
test("a console-opened session gets ask_operator when the console wires the decision poster", async () => {
  const dir = scratch();
  let seen: RunHandlers | undefined;
  const f = fakeStart((h) => (seen = h));
  const postDecision = async () => ({ chatId: 1, messageId: 2 });
  const ch = createWebChannel({ engine: { ...engine(f.start), postDecision }, chatId: 42 });
  await ch.send(`/open ${dir} do it`);
  expect(seen?.askOperator).toBe(true);
});

test("a console session without a decision poster has no ask_operator", async () => {
  const dir = scratch();
  let seen: RunHandlers | undefined;
  const f = fakeStart((h) => (seen = h));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  await ch.send(`/open ${dir} do it`);
  expect(seen?.askOperator).toBeFalsy();
});

test("the console chat box answers /memory from the auto-memory view, not 'unavailable' (W7 §11)", async () => {
  const memory = { repos: () => [{ project: "gold", dir: undefined }], company: "neo" };
  const ch = createWebChannel({ engine: engine(fakeStart().start), chatId: 42, memory });
  const events: WebEvent[] = [];
  ch.subscribe((e) => events.push(e));
  await ch.send("/memory");
  const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.some((t) => /unavailable/i.test(t))).toBe(false);
});

test("every feed event carries the time it happened, and a replay keeps the original time", async () => {
  const dir = scratch();
  const f = fakeStart((h) => h.onMessage("stamped output"));
  const ch = createWebChannel({ engine: engine(f.start), chatId: 42 });
  const before = Date.now();
  await ch.send(`/open ${dir} x`);
  const after = Date.now();
  const live: WebEvent[] = [];
  ch.subscribe((e) => live.push(e));
  const msg = live.find((e) => e.type === "message" && e.text === "stamped output") as { at?: number } | undefined;
  expect(msg?.at).toBeGreaterThanOrEqual(before);
  expect(msg?.at).toBeLessThanOrEqual(after);
  await new Promise((r) => setTimeout(r, 15));
  const replayed: WebEvent[] = [];
  ch.subscribe((e) => replayed.push(e));
  expect((replayed.find((e) => e.type === "message" && e.text === "stamped output") as { at?: number }).at).toBe(msg!.at!);
});
