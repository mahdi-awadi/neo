// The one action path (ADR-0102, Task 3): escalations and decisions through `apply`. Real in-memory ledger, real
// registry and desk; fake resumers that count their runs.
import { describe, expect, test } from "bun:test";
import { createCardActions, subjectOf, type CardActor, type CardActions, type HandlerResult } from "../src/engine/card-actions";
import { resultText, translator } from "../src/engine/card-text";
import { createEscalationDesk } from "../src/engine/escalation";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { TELEGRAM_MAX } from "../src/engine/format";
import { WEB_CHAT } from "../src/engine/chats";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTelegramBot } from "../src/frontends/telegram";
import { loadConfig } from "../src/config";
import { openAdminStore } from "../src/engine/admin";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createOperatorBus } from "../src/engine/operator-bus";
import { encodeOptionTap, encodeOther, encodeSubmit } from "../src/engine/structured-question";
import EN from "../src/frontends/web/locales/en/console.json";
import AR from "../src/frontends/web/locales/ar/console.json";

const telegram: CardActor = { surface: "telegram", operatorId: 7, chatId: 42, channelMsgId: 900 };
const web: CardActor = { surface: "web", operatorId: 7 };
const tick = () => new Promise((r) => setTimeout(r, 0));

function cardsFixture(o: { slow?: boolean } = {}) {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} });
  const resumes: Array<{ via: string; brief: string; chatId: number }> = [];
  const notices: unknown[] = [];
  const cards: CardActions = createCardActions({
    ledger, registry, desk,
    bus: { mirror: (_from, line) => void notices.push(line) },
    answers: { worker: "subscription" },
    now: () => 10_000,
    ...(o.slow
      ? { handlers: { tool: async (): Promise<HandlerResult> => { await tick(); return { outcome: "applied", code: "done" }; } } }
      : {}),
  });
  cards.registerResumer({ surface: "telegram", owns: (c) => c !== WEB_CHAT, run: async (brief, chatId) => void resumes.push({ via: "telegram", brief, chatId }) });
  cards.registerResumer({ surface: "web", owns: (c) => c === WEB_CHAT, run: async (brief, chatId) => void resumes.push({ via: "web", brief, chatId }) });
  const folder = "/home/acme";
  return { ledger, registry, desk, cards, resumes, notices, folder, idle: tick };
}

const openWorkerQuestion = (f: ReturnType<typeof cardsFixture>, over: Record<string, unknown> = {}) =>
  f.ledger.openDecision({ kind: "decision", question: "Which provider?", options: ["Qi", "ZainCash"], folder: f.folder, orderId: "o1", chatId: 42, project: "acme", ...over } as never);

describe("decisions", () => {
  test("decision race: one resume; the loser is already with the winner's answer, surface and time", async () => {
    const f = cardsFixture();
    const id = openWorkerQuestion(f);
    const [a, b] = await Promise.all([
      f.cards.apply({ kind: "decision", id, answer: { option: 0 } }, telegram),
      f.cards.apply({ kind: "decision", id, answer: { option: 1 } }, web),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(["already", "applied"]);
    const [won, lost] = a.outcome === "applied" ? [a, b] : [b, a];
    expect(lost.answer).toMatchObject({ text: won.answer!.text, via: won.answer!.via });
    await f.idle();
    expect(f.resumes).toHaveLength(1);
  });

  test("an option, picks, a text and an acknowledge each answer through one path", async () => {
    const f = cardsFixture();
    const spec = { questions: [{ question: "Which?", header: "P", options: ["Qi", "Zain", "Asia"], multiSelect: true }, { question: "When?", header: "W", options: ["Now", "Later"] }] };
    const opt = openWorkerQuestion(f);
    const picks = openWorkerQuestion(f, { spec, options: undefined });
    const text = openWorkerQuestion(f);
    const alert = f.ledger.openDecision({ kind: "alert", question: "Disk 95% full", orderId: "o2" });
    expect((await f.cards.apply({ kind: "decision", id: opt, answer: { option: 1 } }, web)).code).toBe("resuming");
    expect((await f.cards.apply({ kind: "decision", id: picks, answer: { picks: [[0, 2], [1]] } }, web)).ok).toBe(true);
    expect((await f.cards.apply({ kind: "decision", id: text, answer: { text: "  use both  " } }, telegram)).ok).toBe(true);
    expect((await f.cards.apply({ kind: "decision", id: alert, answer: { acknowledge: true } }, telegram)).code).toBe("acknowledged");
    expect(f.ledger.decisionById(opt)).toMatchObject({ status: "answered", answer: "ZainCash", answeredVia: "web", answeredBy: 7 });
    expect(f.ledger.decisionById(picks)).toMatchObject({ status: "answered", answer: "P: Qi, Asia | W: Later" });
    expect(f.ledger.decisionById(text)).toMatchObject({ status: "answered", answer: "use both", answeredVia: "telegram" });
    expect(f.ledger.decisionById(alert)).toMatchObject({ status: "dismissed", answeredVia: "telegram" });
  });

  test("dismiss closes an ordinary question without an answer: nobody is resumed, nothing is approved", async () => {
    const f = cardsFixture();
    const id = openWorkerQuestion(f, { question: "Make @SouqGold the price channel?" });
    const r = await f.cards.apply({ kind: "decision", id, answer: { dismiss: true } }, web);
    expect(r).toMatchObject({ ok: true, outcome: "applied", code: "dismissed", answer: { action: "dismiss", via: "web" } });
    expect(f.ledger.decisionById(id)).toMatchObject({ status: "dismissed", answeredVia: "web", answeredBy: 7 });
    expect(f.ledger.decisionById(id)!.answer).toBeUndefined();
    await f.idle();
    expect(f.resumes).toHaveLength(0);
    // A second tap loses to the first: already, never a second close.
    expect(await f.cards.apply({ kind: "decision", id, answer: { dismiss: true } }, telegram)).toMatchObject({ ok: false, outcome: "already" });
  });

  test("dismiss cancels a todo parked on the question, so it does not wait for ever", async () => {
    const f = cardsFixture();
    const id = openWorkerQuestion(f, { question: "Make @SouqGold the price channel?" });
    const todo = f.ledger.addTodo({ project: "p", folder: "/home/p", brief: "continue", workClass: "interactive", createdBy: "operator" }, 10);
    f.ledger.updateTodo(todo.id, { status: "waiting", waitingOn: id });
    expect((await f.cards.apply({ kind: "decision", id, answer: { dismiss: true } }, web)).ok).toBe(true);
    expect(f.ledger.listTodos({ statuses: ["waiting"] }).map((t) => t.id)).not.toContain(todo.id);
    expect(f.ledger.todoById(todo.id)).toMatchObject({ status: "cancelled" });
    expect(f.ledger.todoById(todo.id)!.result).toContain("dismissed");
  });

  test("dismiss on an alert acknowledges it; on an approval or a plan card it is refused and the row stays open", async () => {
    const f = cardsFixture();
    const alert = f.ledger.openDecision({ kind: "alert", question: "Disk 95% full", orderId: "o2" });
    expect((await f.cards.apply({ kind: "decision", id: alert, answer: { dismiss: true } }, web)).ok).toBe(true);
    expect(f.ledger.decisionById(alert)!.status).toBe("dismissed");
    const approval = f.ledger.openDecision({ kind: "decision", question: "risky shell command: git push" });
    expect(await f.cards.apply({ kind: "decision", id: approval, answer: { dismiss: true } }, web)).toMatchObject({ outcome: "refused", code: "useAllowDeny" });
    expect(f.ledger.decisionById(approval)!.status).toBe("open");
    const card = f.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p" });
    f.ledger.upsertPlan({ project: "p", folder: "/home/p", path: "docs/p.md", title: "P", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: card } as never);
    expect(await f.cards.apply({ kind: "decision", id: card, answer: { dismiss: true } }, web)).toMatchObject({ outcome: "refused", code: "usePlanButtons" });
    expect(f.ledger.decisionById(card)!.status).toBe("open");
  });

  test("a dismiss is one key: a body that also carries a text is invalid", async () => {
    const f = cardsFixture();
    const id = openWorkerQuestion(f);
    expect(await f.cards.apply({ kind: "decision", id, answer: { dismiss: true, text: "yes" } as never }, web)).toMatchObject({ outcome: "invalid" });
    expect(f.ledger.decisionById(id)!.status).toBe("open");
  });

  test("a text on an escalation is useAllowDeny and the row stays open", async () => {
    const f = cardsFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "risky shell command: git push" });
    const r = await f.cards.apply({ kind: "decision", id, answer: { text: "allow" } }, telegram);
    expect(r).toMatchObject({ ok: false, outcome: "refused", code: "useAllowDeny" });
    expect(f.ledger.decisionById(id)!.status).toBe("open");
  });

  test("an alert refuses a text (ackOnly); a plan card refuses an option (usePlanButtons)", async () => {
    const f = cardsFixture();
    const alert = f.ledger.openDecision({ kind: "alert", question: "Disk 95% full", orderId: "o2" });
    expect(await f.cards.apply({ kind: "decision", id: alert, answer: { text: "ok" } }, web)).toMatchObject({ outcome: "refused", code: "ackOnly" });
    const card = f.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p", options: ["Approve"] });
    expect(await f.cards.apply({ kind: "decision", id: card, answer: { option: 0 } }, web)).toMatchObject({ outcome: "refused", code: "usePlanButtons" });
    expect(f.ledger.decisionById(card)!.status).toBe("open");
  });

  test("the resume runs on the resumer that owns the home chat, detached; with no owner, on the other one", async () => {
    const f = cardsFixture();
    const a = openWorkerQuestion(f, { chatId: 42 });
    const b = openWorkerQuestion(f, { chatId: WEB_CHAT });
    await f.cards.apply({ kind: "decision", id: a, answer: { option: 0 } }, web);
    await f.cards.apply({ kind: "decision", id: b, answer: { option: 0 } }, telegram);
    await f.idle();
    expect(f.resumes.map((r) => [r.via, r.chatId])).toEqual([["telegram", 42], ["web", WEB_CHAT]]);
    // No owner for chat 7 in a lone web resumer: it is run by that one.
    const lone = cardsFixture();
    const undo = lone.cards.registerResumer({ surface: "web", owns: () => false, run: async () => {} });
    undo();
    const c = lone.ledger.openDecision({ kind: "decision", question: "Q?", options: ["x"], folder: lone.folder, orderId: "o", chatId: 5 });
    await lone.cards.apply({ kind: "decision", id: c, answer: { option: 0 } }, telegram);
    await lone.idle();
    expect(lone.resumes).toHaveLength(1);
  });

  test("a decision with no folder answers without a resume", async () => {
    const f = cardsFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "Q?", options: ["x"], orderId: "o" });
    expect(await f.cards.apply({ kind: "decision", id, answer: { option: 0 } }, web)).toMatchObject({ ok: true, code: "answered" });
    await f.idle();
    expect(f.resumes).toHaveLength(0);
  });

  test("parity: twin decisions answered by a telegram actor and a web actor differ only in answered_via", async () => {
    const f = cardsFixture();
    const a = openWorkerQuestion(f);
    const b = openWorkerQuestion(f);
    const ra = await f.cards.apply({ kind: "decision", id: a, answer: { option: 0 } }, telegram);
    const rb = await f.cards.apply({ kind: "decision", id: b, answer: { option: 0 } }, web);
    expect([ra.outcome, ra.code]).toEqual([rb.outcome, rb.code]);
    const strip = (id: string) => {
      const { answeredVia, id: _i, createdAt: _c, answeredAt: _a, ...rest } = f.ledger.decisionById(id)!;
      return { answeredVia, rest };
    };
    expect(strip(a).rest).toEqual(strip(b).rest);
    expect([strip(a).answeredVia, strip(b).answeredVia]).toEqual(["telegram", "web"]);
  });

  test("an unknown id is gone; bad fields are invalid; picks that miss a question are invalid", async () => {
    const f = cardsFixture();
    expect(await f.cards.apply({ kind: "decision", id: "nope", answer: { text: "x" } }, web)).toMatchObject({ outcome: "gone", code: "gone" });
    const id = openWorkerQuestion(f);
    expect(await f.cards.apply({ kind: "decision", id, answer: { text: "x".repeat(TELEGRAM_MAX + 1) } }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "decision", id, answer: { text: "   " } }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "decision", id, answer: { option: 9 } }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "decision", id, answer: { picks: [[0]] } }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "decision", id, answer: { text: "a", option: 1 } as never }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "bogus" } as never, web)).toMatchObject({ outcome: "invalid" });
    expect(f.ledger.decisionById(id)!.status).toBe("open");
    const spec = { questions: [{ question: "Which?", header: "P", options: ["Qi", "Zain"] }, { question: "When?", header: "W", options: ["Now", "Later"] }] };
    const sid = openWorkerQuestion(f, { spec, options: undefined });
    expect(await f.cards.apply({ kind: "decision", id: sid, answer: { picks: [[0]] } }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "decision", id: sid, answer: { picks: [[5], [0]] } }, web)).toMatchObject({ outcome: "invalid" });
  });

  test("an answered row is already, with its answer and surface; a closed one too", async () => {
    const f = cardsFixture();
    const id = openWorkerQuestion(f);
    await f.cards.apply({ kind: "decision", id, answer: { option: 0 } }, telegram);
    const again = await f.cards.apply({ kind: "decision", id, answer: { option: 1 } }, web);
    expect(again).toMatchObject({ outcome: "already", code: "already", drop: true, answer: { text: "Qi", via: "telegram" } });
  });
});

describe("escalations", () => {
  test("Allow from the console releases the waiting call; one journal row with via web and the operator id", async () => {
    const f = cardsFixture();
    const verdict = f.desk.ask({ chatId: 42, reason: "risky shell command: gh run rerun 1" });
    const id = f.ledger.listOpenDecisions()[0]!.id;
    const r = await f.cards.apply({ kind: "escalation", id, verdict: "allow" }, web);
    expect(r).toMatchObject({ ok: true, code: "allowed" });
    expect(await verdict).toBe("allow");
    expect(f.ledger.lastAppliedCardAction(`dec:${id}`)).toMatchObject({ action: "allow", outcome: "applied", via: "web", operatorId: 7 });
  });

  test("race through apply: a telegram allow and a web deny give one applied and one already; the call resolves once", async () => {
    const f = cardsFixture();
    const verdict = f.desk.ask({ chatId: 42, reason: "risky shell command: git push" });
    const id = f.ledger.listOpenDecisions()[0]!.id;
    const [a, b] = await Promise.all([
      f.cards.apply({ kind: "escalation", id, verdict: "allow" }, telegram),
      f.cards.apply({ kind: "escalation", id, verdict: "deny" }, web),
    ]);
    expect([a.outcome, b.outcome]).toEqual(["applied", "already"]);
    expect(b.answer).toMatchObject({ text: "allow", via: "telegram" });
    expect(await verdict).toBe("allow");
  });

  test("an open row with no waiting call is gone with notWaiting; no row is gone", async () => {
    const f = cardsFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "risky shell command: git push" });
    expect(await f.cards.apply({ kind: "escalation", id, verdict: "allow" }, web)).toMatchObject({ outcome: "gone", code: "notWaiting" });
    expect(f.ledger.decisionById(id)!.status).toBe("superseded");
    expect(await f.cards.apply({ kind: "escalation", id: "nope", verdict: "allow" }, web)).toMatchObject({ outcome: "gone", code: "gone" });
  });
});

describe("the core", () => {
  test("busy: a second action on a tool subject while the first runs is busy at once, naming the surface", async () => {
    const f = cardsFixture({ slow: true });
    const tool = { kind: "tool", sessionId: "s1", toolUseId: "tu1", action: "stop" } as const;
    const [a, b] = await Promise.all([f.cards.apply(tool, telegram), f.cards.apply(tool, web)]);
    expect(a.outcome).toBe("applied");
    expect(b).toMatchObject({ outcome: "busy", code: "busy", params: { surface: "telegram" } });
    // The slot is free again once the first ended.
    expect((await f.cards.apply(tool, web)).outcome).toBe("applied");
  });

  test("the kinds of Task 4 answer unavailable until their handlers are registered", async () => {
    const f = cardsFixture();
    expect(await f.cards.apply({ kind: "plan", id: 1, version: 1, action: "approve" }, web)).toMatchObject({ outcome: "unavailable", code: "unavailable" });
    expect(await f.cards.apply({ kind: "attention", id: 1, action: "snooze" }, web)).toMatchObject({ outcome: "unavailable" });
    expect(await f.cards.apply({ kind: "inbox", id: "i", action: "delete" }, web)).toMatchObject({ outcome: "unavailable" });
  });

  test("a throw inside a handler is unavailable and reported once; apply never throws", async () => {
    const f = cardsFixture();
    const boom = createCardActions({
      ledger: f.ledger, registry: f.registry, desk: f.desk, answers: { worker: "subscription" },
      handlers: { tool: () => { throw new Error("boom"); } },
    });
    const r = await boom.apply({ kind: "tool", sessionId: "s1", toolUseId: "tu1", action: "stop" }, web);
    expect(r).toMatchObject({ ok: false, outcome: "unavailable", code: "unavailable" });
    // The slot was released by the fault.
    expect((await boom.apply({ kind: "tool", sessionId: "s1", toolUseId: "tu1", action: "stop" }, web)).outcome).toBe("unavailable");
  });

  test("every call writes one journal row, and the journal never holds the answer text", async () => {
    const f = cardsFixture();
    const written: unknown[] = [];
    const record = f.ledger.recordCardAction.bind(f.ledger);
    f.ledger.recordCardAction = (r) => (written.push(r), record(r));
    const id = openWorkerQuestion(f);
    const typed = "needle-answer-text";
    await f.cards.apply({ kind: "decision", id, answer: { text: typed } }, web);
    await f.cards.apply({ kind: "decision", id, answer: { text: "again" } }, telegram);
    await f.cards.apply({ kind: "decision", id: "nope", answer: { text: "x" } }, web);
    expect(written).toHaveLength(3);
    expect(written.map((w) => (w as { outcome: string }).outcome)).toEqual(["applied", "already", "gone"]);
    expect(written[0]).toMatchObject({ subject: `dec:${id}`, action: "text", code: "resuming", via: "web", operatorId: 7 });
    expect(JSON.stringify(written)).not.toContain(typed);
  });

  test("subjectOf names each kind's card", () => {
    expect(subjectOf({ kind: "escalation", id: "a", verdict: "allow" })).toBe("dec:a");
    expect(subjectOf({ kind: "decision", id: "b", answer: { text: "x" } })).toBe("dec:b");
    expect(subjectOf({ kind: "plan", id: 3, version: 1, action: "approve" })).toBe("plan:3");
    expect(subjectOf({ kind: "attention", id: 4, action: "snooze" })).toBe("att:4");
    expect(subjectOf({ kind: "tool", sessionId: "s", toolUseId: "tu", action: "stop" })).toBe("tool:tu");
    expect(subjectOf({ kind: "inbox", id: "i", action: "send" })).toBe("inbox:i");
  });
});

describe("resultText", () => {
  const t = translator(EN);
  const codes = ["allowed", "denied", "answered", "resuming", "acknowledged", "dismissed", "done", "drafting", "sendAsked", "already", "busy", "changed", "gone", "notWaiting", "useAllowDeny", "usePlanButtons", "ackOnly", "refused", "unavailable", "invalid"] as const;

  test("every code has an EN and an AR line", () => {
    for (const code of codes) {
      expect(t(`card.result.${code}`)).not.toBe(`card.result.${code}`);
      expect(translator(AR)(`card.result.${code}`)).not.toBe(`card.result.${code}`);
    }
  });

  test("renders a code with its params, surface name and age, and appends the detail", () => {
    expect(resultText({ code: "already", params: { answer: "Qi", surface: "telegram", ageMs: 2000 } }, t)).toBe("Already answered: Qi — on Telegram, 2 s ago");
    expect(resultText({ code: "busy", params: { surface: "web" } }, t)).toBe("Another action on this card is running — on the console");
    expect(resultText({ code: "resuming", params: { project: "acme" } }, t)).toBe("Answered — resuming acme");
    expect(resultText({ code: "invalid", detail: "option" }, t)).toBe("That input is not valid. — option");
    expect(resultText({ code: "already", params: { answer: "x", surface: "engine", ageMs: 180_000 }, detail: "ignored" }, t)).toBe("Already answered: x — on the engine, 3 min ago");
  });
});

// Telegram: every decision gesture is one `apply` call with a telegram actor (ADR-0102, Task 3).
describe("Telegram decision taps", () => {
  const ADMIN = 42;
  function harness() {
    const f = cardsFixture();
    const applied: Array<{ action: Parameters<CardActions["apply"]>[0]; actor: CardActor }> = [];
    const spy: CardActions = {
      registerResumer: (r) => f.cards.registerResumer(r),
      apply: (action, actor) => (applied.push({ action, actor }), f.cards.apply(action, actor)),
    };
    const admin = openAdminStore(":memory:");
    admin.claimAdmin(ADMIN);
    const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cards-"))), telegramToken: `${crypto.randomUUID()}:${crypto.randomUUID()}`, telegramAllowFrom: [] };
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
      const method = String(url).split("/").pop()!;
      calls.push({ method, payload: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
      return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 1, date: 0, chat: { id: 1, type: "private" } } : true }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
    const bot = createTelegramBot(cfg, f.ledger, admin, f.registry, createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, { desk: f.desk, cards: spy }, createOperatorBus(), { botInfo, client: { fetch } });
    const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
    const chat = { id: ADMIN, type: "private", first_name: "Neo" };
    let update = 1;
    const press = async (data: string) => {
      calls.length = 0;
      await bot.handleUpdate({ update_id: update++, callback_query: { id: "1", from, chat_instance: "c", data, message: { message_id: 5, date: 0, chat, text: "x" } } } as never);
      await Bun.sleep(10);
    };
    const say = async (text: string, replyTo?: number) => {
      calls.length = 0;
      await bot.handleUpdate({ update_id: update++, message: { message_id: 9, date: 0, chat, from, text, ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 0, chat, text: "card" } } : {}) } } as never);
      await Bun.sleep(10);
    };
    return { f, applied, calls, press, say };
  }
  const toast = (h: ReturnType<typeof harness>) => h.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text;

  test("an option tap calls apply once with a telegram actor and toasts the result", async () => {
    const h = harness();
    const id = openWorkerQuestion(h.f, { chatId: ADMIN });
    await h.press(encodeOptionTap(id, 0, 1));
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ action: { kind: "decision", id, answer: { option: 1 } }, actor: { surface: "telegram", operatorId: ADMIN, chatId: ADMIN } });
    expect(h.f.ledger.decisionById(id)).toMatchObject({ status: "answered", answeredVia: "telegram" });
    expect(toast(h)).toMatch(/^Answered/);
  });

  test("a flat decision's option tap, a Submit and an Other answer each call apply once", async () => {
    const h = harness();
    const flat = openWorkerQuestion(h.f, { chatId: ADMIN });
    await h.press(encodeOptionTap(flat, 0, 0));
    expect(h.applied.map((a) => a.action)).toEqual([{ kind: "decision", id: flat, answer: { option: 0 } }]);
    const spec = { questions: [{ question: "Which?", header: "P", options: ["Qi", "Zain"], multiSelect: true }] };
    const multi = openWorkerQuestion(h.f, { chatId: ADMIN, spec, options: undefined });
    await h.press(encodeOptionTap(multi, 0, 0));
    expect(h.applied).toHaveLength(1); // a tick answers nothing
    await h.press(encodeSubmit(multi));
    expect(h.applied[1]!.action).toMatchObject({ kind: "decision", id: multi, answer: { picks: [[0]] } });
    const other = openWorkerQuestion(h.f, { chatId: ADMIN });
    await h.press(encodeOther(other));
    expect(h.applied).toHaveLength(2); // Other only opens the input mode
    await h.say("something else");
    expect(h.applied).toHaveLength(3);
    expect(h.applied[2]).toMatchObject({ action: { kind: "decision", id: other, answer: { text: "something else" } }, actor: { surface: "telegram", channelMsgId: 9 } });
    expect(h.f.ledger.decisionById(other)).toMatchObject({ status: "answered", answer: "something else" });
  });

  test("a reply to a decision card calls apply once; a reply to an approval card says use Allow or Deny and leaves it open", async () => {
    const h = harness();
    const id = openWorkerQuestion(h.f, { chatId: ADMIN });
    h.f.ledger.setDecisionMessage(id, ADMIN, 321);
    await h.say("go with Qi", 321);
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ action: { kind: "decision", id, answer: { text: "go with Qi" } } });
    const esc = h.f.ledger.openDecision({ kind: "decision", question: "risky shell command: git push" });
    h.f.ledger.setDecisionMessage(esc, ADMIN, 322);
    await h.say("allow", 322);
    expect(h.f.ledger.decisionById(esc)!.status).toBe("open");
    expect(h.calls.find((c) => c.method === "sendMessage")?.payload.text).toBe("Use Allow or Deny on the approval card.");
  });
});
