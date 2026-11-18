// Live card updates on both surfaces (ADR-0102, Task 5): a card change reaches every sink, the Telegram card follows an
// answer given anywhere (one edit, the answer line whole, no buttons), a failed edit is reported once and never fails
// the action, the plan caption names the surface. Real in-memory ledger, bus and bot; the Bot API is a fake fetch.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configureFaults, createFaultReporter } from "../src/engine/fault";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { openInbox } from "../src/engine/inbox";
import { createOperatorBus, type BusLine, type CardChange } from "../src/engine/operator-bus";
import { createEscalationDesk } from "../src/engine/escalation";
import { createCardActions } from "../src/engine/card-actions";
import { answerLine, translator } from "../src/engine/card-text";
import { applyPlanAction, planDepsFrom, type EditPlanCard } from "../src/engine/plans";
import { createTelegramBot, decisionCard, escalationCardText, fitCardText, makeTelegramSink } from "../src/frontends/telegram";
import EN from "../src/frontends/web/locales/en/console.json";

const ADMIN = 42;
const MAX = 4096;
const tEn = translator(EN);
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
const tick = (ms = 15) => Bun.sleep(ms);
const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const AT = Date.UTC(2026, 10, 8, 14, 2, 30);

let reports: string[] = [];
beforeEach(() => {
  reports = [];
  configureFaults(
    createFaultReporter(
      { log: () => {}, record: (d) => void reports.push((d as { component: string }).component) },
      { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 },
    ),
  );
});

describe("answerLine", () => {
  const fact = { action: "allow", via: "web", at: AT };
  test("the Telegram style gives HH:MM UTC; the console style gives the age; isolate wraps the values", () => {
    expect(answerLine(fact, tEn, { now: AT + 5_000, style: "telegram" })).toBe("✅ Allowed — on the console · 14:02 UTC");
    expect(answerLine({ ...fact, via: "telegram", action: "deny" }, tEn, { now: AT, style: "telegram" })).toBe("❌ Denied — on Telegram · 14:02 UTC");
    expect(answerLine(fact, tEn, { now: AT + 3 * 60_000, style: "console" })).toBe("✅ Allowed — on the console · 3 min ago");
    const seen: Array<[string, boolean]> = [];
    answerLine({ ...fact, action: "text", text: "use B" }, tEn, { now: AT, style: "telegram", isolate: (s, ltr) => (seen.push([s, ltr]), `<${s}>`) });
    expect(seen).toEqual([["14:02 UTC", true], ["use B", false]]);
  });
  test("an answer's words follow, cut to 200; an engine close and a timeout read as the engine's", () => {
    expect(answerLine({ action: "text", text: "use B", via: "web", at: AT }, tEn, { now: AT, style: "telegram" })).toBe("✅ Answered — on the console · 14:02 UTC: use B");
    expect(answerLine({ action: "answered", text: "x".repeat(300), via: "telegram", at: AT }, tEn, { now: AT, style: "telegram" }).endsWith(`${"x".repeat(200)}…`)).toBe(true);
    expect(answerLine({ action: "closed", text: "replaced by a newer card", via: "engine", at: AT }, tEn, { now: AT, style: "telegram" })).toBe("⏹ Closed — replaced by a newer card");
    expect(answerLine({ action: "deny", text: "no answer in time", via: "engine", at: AT }, tEn, { now: AT, style: "telegram" })).toBe("⌛ Denied — no answer in time");
    expect(answerLine({ action: "acknowledge", via: "telegram", at: AT }, tEn, { now: AT, style: "telegram" })).toBe("✅ Acknowledged — on Telegram · 14:02 UTC");
    expect(answerLine({ action: "dismiss", via: "web", at: AT }, tEn, { now: AT, style: "telegram" })).toBe("⏹ Dismissed — on the console · 14:02 UTC");
  });
});

describe("the bus line", () => {
  test("a card change reaches every sink, and no sink draws it as a plain line", () => {
    const bus = createOperatorBus();
    const plain: string[] = [];
    const replies: string[] = [];
    const cards: CardChange[] = [];
    bus.register(makeTelegramSink({ adminId: () => 1, reply: (_c, t) => void replies.push(t), plain: (_c, t) => void plain.push(t), card: (c) => void cards.push(c) }));
    const other: BusLine[] = [];
    bus.register({ id: "web", deliver: (l) => void other.push(l) });
    const change: CardChange = { subject: "dec:abc", event: "answered", answer: { subject: "dec:abc", action: "allow", via: "web", at: AT } };
    bus.mirror("engine", { kind: "card", change });
    expect(cards).toEqual([change]);
    expect(other).toEqual([{ kind: "card", change }]);
    expect(plain).toEqual([]);
    expect(replies).toEqual([]);
  });
});

describe("card-actions announces", () => {
  function engineFixture() {
    const ledger = openLedger(":memory:");
    const changes: CardChange[] = [];
    const bus = createOperatorBus();
    bus.register({ id: "probe", deliver: (l) => l.kind === "card" && void changes.push(l.change) });
    const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: (c) => bus.mirror("engine", { kind: "card", change: c }) });
    let now = AT;
    const cards = createCardActions({
      ledger, registry: createRegistry(), desk, bus, now: () => now,
      answers: { worker: "subscription" as never },
      handlers: { attention: () => ({ outcome: "applied", code: "done", drop: true, stamp: "r.1" }), plan: () => ({ outcome: "applied", code: "done", stamp: "building" }) },
    });
    return { ledger, changes, cards, setNow: (n: number) => void (now = n) };
  }

  test("a decision closed on any path is announced with the row's answer, surface and time", () => {
    const f = engineFixture();
    const a = f.ledger.openDecision({ kind: "decision", question: "Which database?", project: "gold", orderId: "o-1" }, AT);
    const b = f.ledger.openDecision({ kind: "decision", question: "Which cache?", project: "gold", orderId: "o-2" }, AT);
    f.ledger.claimDecision(a, "Postgres", { via: "web", operatorId: 1 }, { at: AT + 1000 });
    f.ledger.supersedeDecision(b, "replaced by a newer card", AT + 2000);
    expect(f.changes.map((c) => [c.subject, c.event, c.answer?.action, c.answer?.via, c.answer?.text, c.answer?.at])).toEqual([
      [`dec:${a}`, "answered", "answered", "web", "Postgres", AT + 1000],
      [`dec:${b}`, "closed", "closed", "engine", "replaced by a newer card", AT + 2000],
    ]);
  });

  test("an escalation close is announced once, by the desk, not twice", () => {
    const f = engineFixture();
    const id = f.ledger.openDecision({ kind: "decision", question: "risky shell: rm -rf build", project: "gold" }, AT);
    f.ledger.claimDecision(id, "allow", { via: "web" }, { at: AT });
    expect(f.changes.filter((c) => c.subject === `dec:${id}`)).toHaveLength(1);
  });

  test("an applied non-decision action announces changed, or closed with a drop; a refusal announces nothing", async () => {
    const f = engineFixture();
    const web = { surface: "web" as const, operatorId: 1 };
    await f.cards.apply({ kind: "attention", id: 5, action: "resolve" }, web);
    await f.cards.apply({ kind: "plan", id: 3, version: 1, action: "drop" }, web);
    expect(f.changes.map((c) => [c.subject, c.event, c.stamp, c.answer?.via])).toEqual([
      ["att:5", "closed", "r.1", "web"],
      ["plan:3", "changed", "building", "web"],
    ]);
    const before = f.changes.length;
    await f.cards.apply({ kind: "attention", id: 5, action: "nope" as never }, web);
    expect(f.changes).toHaveLength(before);
  });
});

/** The bot over a fake Bot API: every call is recorded; `fail` makes the next editMessageText answer an error. */
function rig(o: { failEdit?: string } = {}) {
  const calls: Array<{ method: string; payload: any }> = [];
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const ledger = openLedger(":memory:");
  const bus = createOperatorBus();
  const webLines: BusLine[] = [];
  bus.register({ id: "web", deliver: (l) => void webLines.push(l) });
  let id = 100;
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    const payload = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    const bad = method === "editMessageText" && o.failEdit ? o.failEdit : undefined;
    const body = bad
      ? { ok: false, error_code: 400, description: bad }
      : { ok: true, result: method === "sendMessage" ? { message_id: id++, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } : true };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const config = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-live-"))), telegramToken: ["123456", "TESTTOKEN"].join(":"), telegramAllowFrom: [], decisionsChatId: undefined, workRoot: tmpdir() };
  const inbox = openInbox(":memory:");
  const bot = createTelegramBot(config, ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, inbox, undefined, undefined, bus, { botInfo, client: { fetch } });
  let u = 1;
  const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
  const chat = { id: ADMIN, type: "private" as const, first_name: "Neo" };
  const press = (data: string) => bot.handleUpdate({ update_id: u++, callback_query: { id: String(u), from, chat_instance: "c", data, message: { message_id: 1, date: 0, chat, text: "x" } } } as never);
  const type = (text: string) => bot.handleUpdate({ update_id: u++, message: { message_id: 500 + u, date: 0, chat, from, text } } as never);
  /** A posted card: an open decision with its message recorded. */
  const card = (question: string, over: Record<string, unknown> = {}) => {
    const decisionId = ledger.openDecision({ kind: "decision", question, ...over } as never);
    ledger.setDecisionMessage(decisionId, ADMIN, 777);
    return decisionId;
  };
  const edits = () => calls.filter((c) => c.method === "editMessageText");
  return { calls, ledger, bus, webLines, press, type, card, edits, inbox };
}

describe("the Telegram card follows the answer", () => {
  test("an escalation answered in the console edits its Telegram card once: no buttons, 'Allowed — on the console · HH:MM UTC'", async () => {
    const t = rig();
    const id = t.card("risky shell: rm -rf build", { project: "gold" });
    t.ledger.claimDecision(id, "allow", { via: "web", operatorId: ADMIN }, { at: AT });
    await tick();
    expect(t.edits()).toHaveLength(1);
    const e = t.edits()[0]!.payload;
    expect(e.chat_id).toBe(ADMIN);
    expect(e.message_id).toBe(777);
    expect(e.text).toContain("risky shell: rm -rf build");
    expect(e.text.endsWith("✅ Allowed — on the console · 14:02 UTC")).toBe(true);
    expect(e.reply_markup).toEqual({ inline_keyboard: [] });
    expect(reports).toEqual([]);
  });

  test("a decision closed by the sweep edits its card with the reason; a plan card's decision is never text-edited", async () => {
    const t = rig();
    const id = t.card("Which database?", { project: "gold", orderId: "o-1" });
    t.ledger.supersedeDecision(id, "replaced by a newer question", AT);
    await tick();
    expect(t.edits()).toHaveLength(1);
    expect(t.edits()[0]!.payload.text).toContain("Which database?");
    expect(t.edits()[0]!.payload.text.endsWith("⏹ Closed — replaced by a newer question")).toBe(true);

    const q = "Plan waiting for your approval: plans/a.md — A";
    const pid = t.card(q, { project: "gold", orderId: "o-2" });
    t.ledger.upsertPlan({ project: "gold", folder: "/tmp/x", path: "plans/a.md", title: "A", sha256: "s", status: "sent", stepsTotal: 0, stepsDone: 0, gate: "approval", cardChatId: ADMIN, cardMessageId: 777, decisionId: pid } as never);
    t.ledger.supersedeDecision(pid, "plan dropped", AT);
    await tick();
    expect(t.edits()).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  test("a 5000-character reason with an Arabic project tag: the edited card is at most 4096 UTF-16 units and ends with the whole answer line", async () => {
    const t = rig();
    const id = t.card("😀".repeat(2500) + "x".repeat(2500), { project: "متجر" });
    t.ledger.claimDecision(id, "deny", { via: "web" }, { at: AT });
    await tick();
    const text = String(t.edits()[0]!.payload.text);
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(text.endsWith("\n\n❌ Denied — on the console · 14:02 UTC")).toBe(true);
    expect(text).toContain("chars cut");
    expect(lone(text)).toBe(false);
    expect(escalationCardText("متجر", "y".repeat(9000), "\n\nT").length).toBeLessThanOrEqual(MAX);
  });

  test("fitCardText and decisionCard keep a tail whole inside the limit", () => {
    const tail = "\n\n✅ Answered — on the console · 14:02 UTC: " + "ب".repeat(200);
    const out = fitCardText("HEAD\n", "z".repeat(9000), { tail });
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect(out.endsWith(tail)).toBe(true);
    const c = decisionCard({ project: "متجر", ref: "m4g2" }, "q".repeat(9000), "auto", undefined, tail);
    expect(c.text.length).toBeLessThanOrEqual(MAX);
    expect(c.text.endsWith(tail)).toBe(true);
    for (const en of c.entities ?? []) expect(c.text.slice(en.offset, en.offset + en.length)).toBe("m4g2");
    expect(decisionCard({}, "short", "off", undefined, "\n\nT").text.endsWith("short\n\nT")).toBe(true);
  });

  test("an edit that fails with 'message to edit not found' is reported once, and the action still succeeds", async () => {
    const t = rig({ failEdit: "Bad Request: message to edit not found" });
    const id = t.card("risky shell: ls");
    const claim = t.ledger.claimDecision(id, "allow", { via: "web" }, { at: AT });
    await tick();
    expect(claim.won).toBe(true);
    expect(t.ledger.decisionById(id)!.status).toBe("answered");
    expect(t.edits()).toHaveLength(1); // no retry
    expect(reports.filter((r) => r === "telegram.cardEdit")).toHaveLength(1);
  });

  test("'message is not modified' counts as done", async () => {
    const t = rig({ failEdit: "Bad Request: message is not modified" });
    const id = t.card("risky shell: ls");
    t.ledger.claimDecision(id, "allow", { via: "web" }, { at: AT });
    await tick();
    expect(reports).toEqual([]);
  });

  test("a multi-select in progress is dropped when its decision closes elsewhere; Submit then answers already", async () => {
    const t = rig();
    const spec = { questions: [{ question: "Pick", header: "p", options: ["a", "b"], multiSelect: true }] };
    const id = t.card("Pick", { spec });
    await t.press(`dec:${id}:0:1`); // a tick in progress
    t.ledger.claimDecision(id, "b", { via: "web" }, { at: AT });
    await tick();
    const before = t.calls.length;
    await t.press(`decd:${id}`);
    await tick();
    const toast = t.calls.slice(before).find((c) => c.method === "answerCallbackQuery");
    expect(toast?.payload.text).toContain("Already answered: b");
    expect(t.ledger.decisionById(id)!.answer).toBe("b");
  });

  test("a tap on a decision answered in the console says where and what (AC3.4)", async () => {
    const t = rig();
    const id = t.card("Which?", { options: ["a", "b"] });
    t.ledger.claimDecision(id, "b", { via: "web" }, { at: AT });
    await tick();
    const before = t.calls.length;
    await t.press(`dec:${id}:0`);
    await tick();
    const toast = t.calls.slice(before).find((c) => c.method === "answerCallbackQuery");
    expect(String(toast?.payload.text).toLowerCase()).toContain("console");
  });

  test("a stale Edit card's text does not overwrite a newer draft", async () => {
    const t = rig();
    const item = t.inbox.record({ from: "ann@x", text: "hi" });
    t.inbox.setDraft(item.id, "v1");
    await t.press(`inbox-edit:${item.id}:1`);
    t.inbox.setDraft(item.id, "v2"); // a newer draft lands meanwhile
    const before = t.calls.length;
    await t.type("stale words");
    await tick();
    expect(t.inbox.get(item.id)!.draft).toBe("v2");
    const said = t.calls.slice(before).filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
    expect(said.join(" ").toLowerCase()).toContain("changed");
  });

  test("an inbox view stays live while an agent drafts and settles only once replied", async () => {
    const t = rig();
    const item = t.inbox.record({ from: "ann@x", text: "hi" });
    await t.press(`inbox:${item.id}`);
    const subject = `inbox:${item.id}`;
    const settled = () => t.ledger.cardPostsFor(subject, 5).every((p) => p.settledAt !== undefined);
    t.inbox.setStatus(item.id, "with-agent");
    t.bus.mirror("engine", { kind: "card", change: { subject, event: "changed" } });
    await tick();
    expect(settled()).toBe(false);
    t.inbox.setDraft(item.id, "answer");
    t.inbox.setStatus(item.id, "replied");
    t.bus.mirror("engine", { kind: "card", change: { subject, event: "changed" } });
    await tick();
    expect(settled()).toBe(true);
  });

  test("after a console answer, a pending 'type your answer' message is not sent anywhere and the reply says so", async () => {
    const t = rig();
    const id = t.card("Which name?", { orderId: "o-9" });
    await t.press(`deco:${id}`);
    t.ledger.claimDecision(id, "Orion", { via: "web" }, { at: AT });
    await tick();
    const before = t.calls.length;
    await t.type("Vega");
    await tick();
    const said = t.calls.slice(before).filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Already answered: Orion");
    expect(said[0]).toContain("Your text was not sent anywhere.");
    expect(t.ledger.decisionById(id)!.answer).toBe("Orion");
  });
});

describe("the plan card caption", () => {
  test("says 'Dropped on the console'", async () => {
    const ledger = openLedger(":memory:");
    const captions: string[] = [];
    const editPlan: EditPlanCard = async (_at, card) => (captions.push(card.caption), true);
    const deps = planDepsFrom({ ledger, editPlan }, undefined);
    const p = ledger.upsertPlan({ project: "gold", folder: "/tmp/none", path: "plans/a.md", title: "A", sha256: "s", status: "sent", stepsTotal: 0, stepsDone: 0, gate: "approval", cardChatId: -1, cardMessageId: 9 } as never);
    const r = await applyPlanAction(deps, p.id, "drop", p.version, { by: { via: "web", operatorId: 1 } });
    expect(r.ok).toBe(true);
    expect(captions.at(-1)).toContain("✖ Dropped on the console");
    const q = ledger.upsertPlan({ project: "gold", folder: "/tmp/none", path: "plans/b.md", title: "B", sha256: "s", status: "sent", stepsTotal: 0, stepsDone: 0, gate: "approval", cardChatId: -1, cardMessageId: 9 } as never);
    await applyPlanAction(deps, q.id, "drop", q.version, { by: { via: "telegram" } });
    expect(captions.at(-1)).toContain("✖ Dropped on Telegram");
    const w = ledger.upsertPlan({ project: "gold", folder: "/tmp/none", path: "plans/c.md", title: "C", sha256: "s", status: "sent", stepsTotal: 0, stepsDone: 0, gate: "approval", cardChatId: -1, cardMessageId: 9 } as never);
    await applyPlanAction(deps, w.id, "drop", w.version);
    expect(captions.at(-1)).toContain("✖ dropped");
  });
});
