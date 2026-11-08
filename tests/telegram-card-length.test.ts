// Telegram caps one message at 4096 chars. A card with a long variable part (an approval's tool input,
// an inbox email body) must be cut to fit, not rejected with "message is too long" (engine fault 2026-11-07).
import { test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configureFaults, createFaultReporter } from "../src/engine/fault";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { openTrustStore } from "../src/engine/trust";
import { openInbox } from "../src/engine/inbox";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { createOperatorBus } from "../src/engine/operator-bus";
import { createTelegramBot, fitCardText } from "../src/frontends/telegram";

const ADMIN = 42;
const MAX = 4096;
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
const tick = (ms = 10) => Bun.sleep(ms);
const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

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

function rig(failApproval = false) {
  const calls: Array<{ method: string; payload: any }> = [];
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const inbox = openInbox(":memory:");
  const ledger = openLedger(":memory:");
  const bus = createOperatorBus();
  const mirrored: string[] = [];
  bus.register({ id: "web", deliver: (l: any) => void mirrored.push(String(l.kind === "card" ? l.change.reason : l.text)) } as never);
  let id = 100;
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    const payload = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    const tooLong = String(payload.text ?? "").length > MAX;
    const bad = tooLong ? "Bad Request: message is too long" : failApproval && String(payload.text).includes("Approve this action?") ? "Bad Request: injected" : undefined;
    const body = bad
      ? { ok: false, error_code: 400, description: bad }
      : { ok: true, result: method === "sendMessage" ? { message_id: id++, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } : true };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const config = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-card-"))), telegramToken: "123456:TESTTOKEN", telegramAllowFrom: [], decisionsChatId: undefined, workRoot: tmpdir(), agentIngressSecret: "secret" };
  const bot = createTelegramBot(config, ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, inbox, "http://gateway.invalid/send", undefined, bus, { botInfo, client: { fetch } });
  let u = 1;
  const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
  const chat = { id: ADMIN, type: "private" as const, first_name: "Neo" };
  const press = (data: string) => bot.handleUpdate({ update_id: u++, callback_query: { id: String(u), from, chat_instance: "c", data, message: { message_id: 1, date: 0, chat, text: "x" } } } as never);
  const approval = () => calls.find((c) => c.method === "sendMessage" && String(c.payload.text).includes("Approve this action?"));
  return { calls, inbox, ledger, mirrored, press, approval };
}

/** Opens an approval whose reason is the draft (the inbox-send path), and returns the rig. */
async function sendApproval(draft: string, failApproval = false) {
  const t = rig(failApproval);
  const item = t.inbox.record({ from: "c@example.com", text: "hi" });
  t.inbox.setDraft(item.id, draft);
  await t.press(`inbox-send:${item.id}`);
  await tick(30);
  return { ...t, item };
}

test("fitCardText: short text is unchanged", () => {
  expect(fitCardText("head\n", "body")).toBe("head\nbody");
});

test("fitCardText: keeps the head, cuts the body to fit with the note, count is exact", () => {
  const out = fitCardText("HEAD\n", "x".repeat(10_000));
  expect(out.length).toBeLessThanOrEqual(MAX);
  expect(out.startsWith("HEAD\nxxx")).toBe(true);
  const m = out.match(/… \((\d+) chars cut — full text in the console\)$/);
  expect(m).not.toBeNull();
  expect(out.length - m![0].length + Number(m![1])).toBe(10_005);
});

test("fitCardText: an emoji at the cut point never leaves a lone surrogate", () => {
  for (let pad = 0; pad < 4; pad++) {
    const out = fitCardText("H\n", "a".repeat(pad) + "😀".repeat(5000));
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect(lone(out)).toBe(false);
  }
});

test("approval with a reason over 4096: cut card, head and first line kept, keyboard still Allow/Deny", async () => {
  const t = await sendApproval("FIRSTLINE\n" + "y".repeat(9000));
  const ask = t.approval()!;
  expect(ask).toBeDefined();
  const text = String(ask.payload.text);
  expect(text.length).toBeLessThanOrEqual(MAX);
  expect(text).toContain("Approve this action?\n");
  expect(text).toContain("FIRSTLINE");
  expect(text.endsWith("chars cut — full text in the console)")).toBe(true);
  const kb = ask.payload.reply_markup.inline_keyboard[0];
  expect(kb.map((b: any) => b.text)).toEqual(["Allow", "Deny"]);
  expect(reports).toEqual([]);
});

test("approval: an emoji at the cut point leaves no lone surrogate", async () => {
  const t = await sendApproval("😀".repeat(5000));
  expect(lone(String(t.approval()!.payload.text))).toBe(false);
});

test("approval: a short reason is sent unchanged", async () => {
  const t = await sendApproval("Thanks.");
  const text = String(t.approval()!.payload.text);
  expect(text).toContain("Thanks.");
  expect(text).not.toContain("chars cut");
});

test("approval: when the post is rejected the gate denies and the decision row is resolved", async () => {
  const t = await sendApproval("Thanks.", true);
  expect(reports).toContain("escalation.post");
  expect(t.ledger.listOpenDecisions()).toEqual([]);
});

test("approval: the console mirror still gets the full, uncut reason", async () => {
  const draft = "z".repeat(9000);
  const t = await sendApproval(draft);
  const note = t.mirrored.find((x) => x.includes(draft));
  expect(note).toBeDefined(); // the opened card line carries the whole reason
  expect(note!).toContain(draft);
  expect(note!).not.toContain("chars cut");
});

test("inbox item view over 4096 is cut, header kept, buttons kept", async () => {
  const t = rig();
  const item = t.inbox.record({ from: "c@example.com", text: "BODY" + "w".repeat(9000), subject: "Subj" });
  await t.press(`inbox:${item.id}`);
  await tick(30);
  const sent = t.calls.filter((c) => c.method === "sendMessage").pop()!;
  const text = String(sent.payload.text);
  expect(text.length).toBeLessThanOrEqual(MAX);
  expect(text).toContain("Subject: Subj");
  expect(text.endsWith("chars cut — full text in the console)")).toBe(true);
});
