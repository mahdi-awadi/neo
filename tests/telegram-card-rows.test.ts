// Telegram list rows follow the answer (ADR-0102, Task 6): /attention replies, the daily digest and inbox item views are
// recorded in card_posts, and a change on any surface redraws the newest few of them.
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
import { createOperatorBus } from "../src/engine/operator-bus";
import { createEscalationDesk } from "../src/engine/escalation";
import { createCardActions } from "../src/engine/card-actions";
import { digestPostRows } from "../src/engine/card-rows";
import { attentionActions } from "../src/engine/attention-actions";
import { reconcile } from "../src/engine/attention";
import { createTelegramBot } from "../src/frontends/telegram";

const ADMIN = 42;
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
const tick = (ms = 20) => Bun.sleep(ms);
const mk = (n: number) => ({ project: "gold", folder: "/home/gold", source: "engine" as const, kind: "queue_paused", key: `/home/gold/${n}`, title: `todo queue paused ${n}h`, severity: "normal" as const });

let reports: string[] = [];
beforeEach(() => {
  reports = [];
  configureFaults(createFaultReporter({ log: () => {}, record: (d) => void reports.push((d as { component: string }).component) }, { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 }));
});

function rig(o: { postsPerSubject?: number } = {}) {
  const calls: Array<{ method: string; payload: any }> = [];
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const ledger = openLedger(":memory:");
  const inbox = openInbox(":memory:");
  const bus = createOperatorBus();
  let id = 100;
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    const payload = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    const result = method === "sendMessage" ? { message_id: id++, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const config = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-rows-"))), telegramToken: ["123456", "TESTTOKEN"].join(":"), telegramAllowFrom: [], decisionsChatId: undefined, workRoot: tmpdir() };
  if (o.postsPerSubject) config.cards = { ...config.cards!, postsPerSubject: o.postsPerSubject };
  const bot = createTelegramBot(config, ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, inbox, "http://gateway.invalid/send", {}, bus, { botInfo, client: { fetch } });
  // The console's side: its own action path over the same ledger and bus. Its handlers stand in for the real kinds.
  const cards = createCardActions({
    ledger, registry: createRegistry(), bus,
    desk: createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} }),
    answers: { worker: "subscription" as never },
    handlers: {
      attention: (a) => {
        if (a.action === "snooze") ledger.updateAttention(a.id, { snoozedUntil: Date.now() + 3_600_000 });
        else if (a.action === "todo") ledger.updateAttention(a.id, { todoId: 9 });
        return { outcome: "applied", code: "done", ...(a.action === "snooze" ? { drop: true } : {}) };
      },
      inbox: (a) => {
        if (a.action === "edit") inbox.setDraft(a.id, a.text!);
        return { outcome: "applied", code: "done" };
      },
    },
  });
  let u = 1;
  const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
  const chat = { id: ADMIN, type: "private" as const, first_name: "Neo" };
  const say = async (text: string) => {
    await bot.handleUpdate({ update_id: u++, message: { message_id: u + 1000, date: 0, chat, from, text, entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : [] } } as never);
    await tick();
  };
  const press = async (data: string) => {
    await bot.handleUpdate({ update_id: u++, callback_query: { id: String(u), from, chat_instance: "c", data, message: { message_id: 1, date: 0, chat, text: "x" } } } as never);
    await tick();
  };
  const sentIds = () => calls.filter((c) => c.method === "sendMessage").map((_, i) => 100 + i);
  const markupEdits = () => calls.filter((c) => c.method === "editMessageReplyMarkup" && c.payload.message_id !== 1);
  const buttons = (payload: any): string[][] => (payload.reply_markup?.inline_keyboard ?? []).map((row: any[]) => row.map((b) => b.callback_data));
  return { calls, ledger, inbox, bus, cards, say, press, sentIds, markupEdits, buttons };
}
const web = { surface: "web" as const, operatorId: ADMIN };

describe("recording posted rows", () => {
  test("/attention records one card_posts row per item row, in order", async () => {
    const t = rig();
    reconcile(t.ledger, "engine", "gold", [mk(1), mk(2)], 100);
    await t.say("/attention");
    const rows = t.ledger.cardPostRows(ADMIN, 100);
    expect(rows.map((r) => [r.row, r.subject, r.kind])).toEqual([[0, "att:2", "attention_list"], [1, "att:1", "attention_list"]]);
    expect(rows[0]!.actions).toEqual(["todo", "snooze", "dismiss"]);
  });

  test("an inbox item view records its row with the posted actions", async () => {
    const t = rig();
    const item = t.inbox.record({ from: "c@example.com", text: "hello" });
    await t.press(`inbox:${item.id}`);
    expect(t.ledger.cardPostRows(ADMIN, 100).map((r) => [r.subject, r.kind, r.actions])).toEqual([[`inbox:${item.id}`, "inbox_view", ["draft"]]]);
  });

  test("the digest's rows are the items' buttons, in order", () => {
    expect(digestPostRows([{ id: 3, actions: ["todo", "snooze"] }, { id: 8, actions: ["snooze", "dismiss"] }])).toEqual([
      { subject: "att:3", actions: ["todo", "snooze"] },
      { subject: "att:8", actions: ["snooze", "dismiss"] },
    ]);
  });
});

describe("the rows follow a change", () => {
  test("an item snoozed in the console drops its row from each recorded message; the other rows keep their buttons", async () => {
    const t = rig();
    reconcile(t.ledger, "engine", "gold", [mk(1), mk(2)], 100);
    await t.say("/attention"); // message 100
    await t.say("/attention"); // message 101
    expect((await t.cards.apply({ kind: "attention", id: 1, action: "snooze" }, web)).ok).toBe(true);
    await tick();
    const edits = t.markupEdits();
    expect(edits.map((e) => e.payload.message_id).sort()).toEqual([100, 101]);
    for (const e of edits) {
      const kb = t.buttons(e.payload);
      expect(kb).toHaveLength(1);
      expect(kb[0]!.every((d: string) => d.startsWith("att:2:"))).toBe(true);
    }
    expect(t.ledger.cardPostRows(ADMIN, 100).find((r) => r.subject === "att:1")?.settledAt).toBeDefined();
    expect(reports).toEqual([]);
  });

  test("→ todo in the console redraws that row with its new stamp", async () => {
    const t = rig();
    reconcile(t.ledger, "engine", "gold", [mk(1)], 100);
    await t.say("/attention");
    await t.cards.apply({ kind: "attention", id: 1, action: "todo" }, web);
    await tick();
    const edit = t.markupEdits().at(-1)!;
    const kb = t.buttons(edit.payload);
    expect(kb[0]).toEqual(["att:1:todo:ot9.1", "att:1:snooze:ot9.1", "att:1:dismiss:ot9.1"]);
  });

  test("only the newest postsPerSubject messages are edited", async () => {
    const t = rig({ postsPerSubject: 2 });
    reconcile(t.ledger, "engine", "gold", [mk(1)], 100);
    for (let i = 0; i < 3; i++) await t.say("/attention"); // messages 100, 101, 102
    await t.cards.apply({ kind: "attention", id: 1, action: "snooze" }, web);
    await tick();
    expect(t.markupEdits().map((e) => e.payload.message_id).sort()).toEqual([101, 102]);
  });

  test("the digest's rows follow too", async () => {
    const t = rig();
    reconcile(t.ledger, "engine", "gold", [mk(1), mk(2)], 100);
    const buttons = [1, 2].map((id) => ({ id, actions: attentionActions(t.ledger.attentionById(id)!) }));
    t.ledger.recordCardPosts({ chatId: ADMIN, messageId: 900, kind: "digest", rows: digestPostRows(buttons), at: Date.now() });
    await t.cards.apply({ kind: "attention", id: 2, action: "snooze" }, web);
    await tick();
    const edit = t.markupEdits().find((e) => e.payload.message_id === 900)!;
    expect(t.buttons(edit.payload).map((r) => r[0]!.split(":")[1])).toEqual(["1"]);
  });

  test("an inbox view follows an edit made in the console: new text and buttons", async () => {
    const t = rig();
    const item = t.inbox.record({ from: "c@example.com", text: "hello" });
    await t.press(`inbox:${item.id}`);
    await t.cards.apply({ kind: "inbox", id: item.id, action: "edit", text: "My revised reply" }, web);
    t.inbox.setStatus(item.id, "drafted");
    await t.cards.apply({ kind: "inbox", id: item.id, action: "edit", text: "My revised reply" }, web);
    await tick();
    const e = t.calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(e.payload.message_id).toBe(100);
    expect(e.payload.text).toContain("My revised reply");
    expect(t.buttons(e.payload).flat().map((d: string) => d.split(":")[0])).toEqual(["inbox-edit", "inbox-send", "inbox-draft"]);
    expect(reports).toEqual([]);
  });
});
