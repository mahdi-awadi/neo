// The escalation desk (ADR-0102, Task 2): one home for every waiting approval. A real in-memory ledger, a fake
// poster, a console flag and an announce collector.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createEscalationDesk, patientApproval } from "../src/engine/escalation";
import { openLedger, type Cause } from "../src/engine/ledger";
import type { CardChange } from "../src/engine/operator-bus";
import { createOperatorBus } from "../src/engine/operator-bus";
import { waitingWork } from "../src/engine/waiting-work";
import { createEscalationPoster, createTelegramBot, escalationCardText } from "../src/frontends/telegram";
import { loadConfig } from "../src/config";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { createTodoQueue } from "../src/engine/todo-queue";
import { dispatchDepsFrom, type PipelineDeps } from "../src/engine/pipeline";
import { neoMcpServers } from "../src/engine/dispatch";
import type { RunDeps, RunHandlers, RunResult, SessionRun } from "../src/engine/session-runner";
import type { Order } from "../src/types";

function deskFixture(o: { post?: Parameters<typeof createEscalationDesk>[0]["post"] | "none"; console?: boolean } = {}) {
  const ledger = openLedger(":memory:");
  const posts: Array<{ id: string; reason: string; project?: string }> = [];
  const changes: CardChange[] = [];
  let consoleOn = o.console ?? false;
  let nextMessage = 500;
  const post: NonNullable<Parameters<typeof createEscalationDesk>[0]["post"]> =
    o.post && o.post !== "none"
      ? o.post
      : async (card) => {
          posts.push(card);
          return { chatId: 9, messageId: nextMessage++ };
        };
  const desk = createEscalationDesk({
    ledger,
    ...(o.post === "none" ? {} : { post }),
    consoleLive: () => consoleOn,
    announce: (c) => changes.push(c),
  });
  return { ledger, desk, posts, changes, setConsole: (v: boolean) => (consoleOn = v), openIds: () => ledger.listOpenDecisions().map((d) => d.id) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the desk", () => {
  test("two answers in one tick: the waiting call resolves once, with the first verdict", async () => {
    const f = deskFixture();
    const verdict = f.desk.ask({ chatId: 42, reason: "risky shell command: gh run rerun 1", project: "waselni", sessionId: "s1" });
    const id = f.openIds()[0]!;
    const a = f.desk.answer(id, "allow", { via: "telegram", operatorId: 42 });
    const b = f.desk.answer(id, "deny", { via: "web", operatorId: 42 });
    expect([a.outcome, b.outcome]).toEqual(["applied", "already"]);
    expect(await verdict).toBe("allow");
    expect(f.ledger.decisionById(id)).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram" });
  });

  test("ask opens one row with project, folder, session and thread, posts one card, stores its message and announces opened", async () => {
    const f = deskFixture();
    const root: Cause = { msgId: 1, threadId: 1 };
    f.ledger.insertThread({ id: 1, origin: "operator", title: "t", state: "open", createdAt: 1 });
    void f.desk.ask({ chatId: 42, reason: "WebFetch https://x.test", project: "gold", folder: "/home/gold", sessionId: "s9", cause: root });
    await tick();
    const [row, ...rest] = f.ledger.listOpenDecisions();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ kind: "decision", project: "gold", folder: "/home/gold", sessionId: "s9", chatId: 42, cause: root, decisionChatId: 9, decisionMessageId: 500 });
    expect(row!.orderId).toBeUndefined();
    expect(f.posts).toEqual([{ id: row!.id, reason: "WebFetch https://x.test", project: "gold" }]);
    expect(f.changes).toEqual([{ subject: `dec:${row!.id}`, event: "opened", reason: "WebFetch https://x.test", project: "gold" }]);
    expect(f.desk.pending()).toMatchObject([{ id: row!.id, reason: "WebFetch https://x.test", project: "gold" }]);
    expect(f.desk.isLive(row!.id)).toBe(true);
  });

  test("an answer announces answered with who, how and when", async () => {
    const f = deskFixture();
    const v = f.desk.ask({ chatId: 1, reason: "git push", project: "p" });
    const id = f.openIds()[0]!;
    f.desk.answer(id, "deny", { via: "web", operatorId: 5 });
    await v;
    expect(f.changes.at(-1)).toMatchObject({ subject: `dec:${id}`, event: "answered", project: "p", answer: { action: "deny", via: "web" } });
    expect(f.desk.isLive(id)).toBe(false);
  });

  test("a patience timeout denies by the engine", async () => {
    const f = deskFixture();
    const said: string[] = [];
    const verdict = await patientApproval((signal) => f.desk.ask({ chatId: 1, reason: "rm -rf build" }, signal), "rm -rf build", {
      patience: { approvalRemindMs: 0, approvalTimeoutMs: 5 },
      say: (t) => said.push(t),
    });
    expect(verdict).toBe("deny");
    const row = f.ledger.decisionById(f.changes[0]!.subject.slice(4))!;
    expect(row.answer).toMatch(/^deny/);
    expect(row.answer).toMatch(/no answer in time/);
    expect(row.answeredVia).toBe("engine");
    expect(row.status).toBe("answered");
  });

  test("the run's abort ends the ask with deny and says nothing", async () => {
    const f = deskFixture();
    const said: string[] = [];
    const run = new AbortController();
    const p = patientApproval((signal) => f.desk.ask({ chatId: 1, reason: "git push" }, signal), "git push", {
      patience: { approvalRemindMs: 1, approvalTimeoutMs: 0 },
      say: (t) => said.push(t),
      signal: run.signal,
    });
    run.abort();
    expect(await p).toBe("deny");
    const row = f.ledger.decisionById(f.changes[0]!.subject.slice(4))!;
    expect(row.answer).toMatch(/the run stopped/);
    expect(row.answeredVia).toBe("engine");
    expect(said).toEqual([]);
  });

  test("a row closed elsewhere releases the waiting call with deny", async () => {
    const f = deskFixture();
    const v = f.desk.ask({ chatId: 1, reason: "git push" });
    const id = f.openIds()[0]!;
    f.ledger.dismissDecision(id, { via: "engine" });
    expect(await v).toBe("deny");
    expect(f.desk.isLive(id)).toBe(false);
    expect(f.changes.at(-1)).toMatchObject({ subject: `dec:${id}`, event: "closed" });
  });

  test("the Telegram post fails: denied at once when the console is not bound; still waiting when it is; one event either way", async () => {
    const down = deskFixture({ post: async () => { throw new Error("chat not found"); } });
    expect(await down.desk.ask({ chatId: 1, reason: "git push" })).toBe("deny");
    expect(down.ledger.listEvents({ kind: "escalation_post_failed" })).toHaveLength(1);
    expect(down.ledger.decisionById(down.changes[0]!.subject.slice(4))!.answer).toMatch(/no surface could show it/);

    const up = deskFixture({ post: async () => undefined, console: true });
    let settled = false;
    void up.desk.ask({ chatId: 1, reason: "git push" }).then(() => (settled = true));
    await tick();
    expect(settled).toBe(false);
    expect(up.desk.pending()).toHaveLength(1);
    expect(up.ledger.listEvents({ kind: "escalation_post_failed" })).toHaveLength(1);
  });

  test("with no poster and no console the ask is denied at once", async () => {
    const f = deskFixture({ post: "none" });
    expect(await f.desk.ask({ chatId: 1, reason: "git push" })).toBe("deny");
  });

  test("an answer on a row with no waiting call supersedes it", async () => {
    const f = deskFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "risky shell command: x" });
    const out = f.desk.answer(id, "allow", { via: "web" });
    expect(out.outcome).toBe("notWaiting");
    expect(f.ledger.decisionById(id)).toMatchObject({ status: "superseded" });
    expect(f.desk.answer(id, "allow", { via: "web" }).outcome).toBe("already");
    expect(f.desk.answer("nope", "allow", { via: "web" })).toEqual({ outcome: "gone" });
  });

  test("closeOrphans supersedes 500 open escalation rows made before boot in one pass and one event; a worker question, a plan card, an engine decision and an alert stay open", () => {
    const f = deskFixture();
    for (let i = 0; i < 500; i++) f.ledger.openDecision({ kind: "decision", question: `risky shell command: gh run rerun ${i}`, project: "p" }, 1_000 + i);
    const question = f.ledger.openDecision({ kind: "decision", question: "Which bank?", orderId: "o-1", folder: "/home/p" }, 1_000);
    const plan = f.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P" }, 1_000);
    const deploy = f.ledger.openDecision({ kind: "decision", question: "Deploy #4: waselni to prod. Answer with the buttons on the card." }, 1_000);
    const alert = f.ledger.openDecision({ kind: "alert", question: "Break-glass deploy #4" }, 1_000);
    const after = f.ledger.openDecision({ kind: "decision", question: "risky shell command: after boot" }, 9_000_000);
    expect(f.desk.closeOrphans(5_000_000)).toBe(500);
    expect(f.ledger.listOpenDecisions().map((d) => d.id).sort()).toEqual([question, plan, deploy, alert, after].sort());
    expect(f.ledger.listEvents({ kind: "escalations_orphaned" })).toHaveLength(1);
    expect(f.ledger.listEvents({ kind: "escalations_orphaned" })[0]!.data).toMatchObject({ count: 500 });
    expect(f.changes.filter((c) => c.event === "closed")).toHaveLength(500);
    expect(f.desk.closeOrphans(5_000_000)).toBe(0);
    expect(f.ledger.listEvents({ kind: "escalations_orphaned" })).toHaveLength(1);
  });

  test("waitingWork gives an escalation to the operator with next 'allow', never to the sweep", () => {
    const f = deskFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "risky shell command: git push", folder: "/home/p", project: "p" }, 1_000);
    const worker = f.ledger.openDecision({ kind: "decision", question: "Which bank?", folder: "/home/p", project: "p", orderId: "o-1" }, 1_001);
    const items = waitingWork(f.ledger, { keepPatterns: [] });
    expect(items.find((i) => i.id === id)).toMatchObject({ owner: "operator", next: "allow" });
    expect(items.find((i) => i.id === worker)).toMatchObject({ owner: "sweep", next: "judge" });
  });
});

describe("Telegram", () => {
  test("createEscalationPoster posts esc:a:<id> and esc:d:<id>, the #project tag, and a text cut to 4096 with the console note", async () => {
    const sent: Array<{ chat: number; text: string; kb: unknown }> = [];
    const post = createEscalationPoster(
      { sendMessage: (async (chat: number, text: string, extra: { reply_markup: unknown }) => (sent.push({ chat, text, kb: extra.reply_markup }), { message_id: 77 })) as never },
      () => -100123,
    );
    const id = crypto.randomUUID();
    const long = "x".repeat(6000);
    expect(await post({ id, reason: long, project: "waselni" })).toEqual({ chatId: -100123, messageId: 77 });
    const m = sent[0]!;
    expect(m.chat).toBe(-100123);
    expect(m.text.length).toBeLessThanOrEqual(4096);
    expect(m.text).toContain("#waselni");
    expect(m.text).toContain("full text in the console");
    const rows = (m.kb as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(rows.flat().map((b) => b.callback_data)).toEqual([`esc:a:${id}`, `esc:d:${id}`]);
    expect(escalationCardText("p", "short")).toContain("short");
  });

  test("no operator chat yet: the poster posts nothing and says so", async () => {
    const post = createEscalationPoster({ sendMessage: (async () => { throw new Error("must not send"); }) as never }, () => undefined);
    expect(await post({ id: crypto.randomUUID(), reason: "x" })).toBeUndefined();
  });

  const ADMIN = 42;
  function tgTap() {
    const f = deskFixture();
    const admin = openAdminStore(":memory:");
    admin.claimAdmin(ADMIN);
    const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-esc-"))), telegramToken: `${crypto.randomUUID()}:${crypto.randomUUID()}`, telegramAllowFrom: [] };
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
      const method = String(url).split("/").pop()!;
      calls.push({ method, payload: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
      return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 1, date: 0, chat: { id: 1, type: "private" } } : true }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
    const bot = createTelegramBot(cfg, f.ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, { desk: f.desk }, createOperatorBus(), { botInfo, client: { fetch } });
    const press = async (data: string) => {
      calls.length = 0;
      const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
      await bot.handleUpdate({ update_id: 1, callback_query: { id: "1", from, chat_instance: "c", data, message: { message_id: 1, date: 0, chat: { id: ADMIN, type: "private", first_name: "Neo" }, text: "x" } } } as never);
      await Bun.sleep(10);
    };
    return { f, press, calls };
  }

  test("an esc:a:<id> tap answers through the desk and drops the buttons; an old a:<token> says No longer pending", async () => {
    const t = tgTap();
    const v = t.f.desk.ask({ chatId: ADMIN, reason: "git push" });
    const id = t.f.openIds()[0]!;
    await t.press(`esc:a:${id}`);
    expect(await v).toBe("allow");
    expect(t.f.ledger.decisionById(id)).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram", answeredBy: ADMIN });
    expect(t.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("Allowed");
    expect(t.calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(true);

    await t.press(`esc:d:${id}`); // the second tap: already answered
    expect(t.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toMatch(/Already answered: allow — on Telegram/);
    expect(t.f.ledger.decisionById(id)!.answer).toBe("allow");

    await t.press(`a:${crypto.randomUUID()}`);
    expect(t.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toMatch(/No longer pending/);
  });

  test("an esc:d:<id> tap denies", async () => {
    const t = tgTap();
    const v = t.f.desk.ask({ chatId: ADMIN, reason: "git push" });
    await t.press(`esc:d:${t.f.openIds()[0]!}`);
    expect(await v).toBe("deny");
  });
});

describe("the context an escalation carries", () => {
  const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

  test("a dispatched run's escalation carries the dispatch's project, folder and session (Review focus 4)", async () => {
    const dir = mkdtempSync(join(base, "neo-esc-disp-"));
    const root = join(dir, "work");
    mkdirSync(join(root, "eticket-v3"), { recursive: true });
    mkdirSync(join(root, "agent"), { recursive: true });
    const ledger = openLedger(join(dir, "ledger.db"));
    const registry = createRegistry();
    const cfg = loadConfig(dir);
    cfg.trustNewProjects = false;
    cfg.workRoot = root;
    cfg.companyFolder = join(root, "agent");
    const trace = createTrace({ ledger, registry, companyFolder: cfg.companyFolder });
    const runs: Array<{ order: Order; h: RunHandlers }> = [];
    const start = (order: Order, h: RunHandlers, _d: RunDeps = {}): SessionRun => {
      runs.push({ order, h });
      const done = new Promise<RunResult>(() => {});
      return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
    };
    const asked: Array<{ chatId: number; ctx?: { project?: string; folder?: string; sessionId?: string } }> = [];
    const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, root } });
    const pipeline: PipelineDeps = {
      cfg, ledger, registry,
      meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
      trust: openTrustStore(":memory:"),
      reply: () => {},
      askApproval: async (chatId, _r, _s, _c, ctx) => (asked.push({ chatId, ctx }), "deny"),
      todo: queue, trace, start: start as never,
    };
    const deps = dispatchDepsFrom(pipeline, 7);
    queue.setLauncher(() => ({ deps, replyChat: 7 }));
    // A different session is focused in the chat: the old guess would have named it.
    const other = registry.add({ id: "o-other", source: "neo", folder: join(root, "agent"), task: "t", chatId: 7, createdAt: 1 });
    registry.setFocus(7, other.id, "pinned");

    const c = trace.inbound({ chatId: 7, text: "ship it", surface: "telegram" });
    const servers = neoMcpServers({ ...deps }, 7, { dispatch: true, workClass: "interactive", folder: join(root, "agent"), orderId: "co-1", cause: () => c });
    const neo = servers!.neo as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> } };
    await neo.instance._registeredTools.dispatch!.handler({ project: "eticket-v3", task: "ship it" }, {});
    const run = runs[0]!;
    expect(await run.h.onEscalation("risky shell command: gh run rerun 1", new AbortController().signal)).toBe("deny");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.ctx).toMatchObject({ project: "eticket-v3", folder: join(root, "eticket-v3") });
    expect(asked[0]!.ctx?.sessionId).toBeTruthy();
    expect(asked[0]!.ctx?.sessionId).not.toBe(other.id);
  });
});
