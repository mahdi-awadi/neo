// ADR-0127 S6: the first Telegram message of an answer is pinned in the operator's DM, silently.
import { test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTelegramBot } from "../src/frontends/telegram";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createOperatorBus } from "../src/engine/operator-bus";
import { createAnswerPins } from "../src/engine/answer-pins";
import { configureFaults, createFaultReporter } from "../src/engine/fault";

const ADMIN = 42;
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false } as never;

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

function rig(over: Record<string, unknown> = {}, pinFails = false) {
  const ledger = openLedger(":memory:");
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-tg-pin-"))), telegramToken: "123456:TESTTOKEN", telegramAllowFrom: [], decisionsChatId: undefined, ...over } as never;
  const calls: Array<{ method: string; payload: any }> = [];
  let nextId = 100;
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    const payload = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    if (method === "pinChatMessage" && pinFails) return new Response(JSON.stringify({ ok: false, error_code: 400, description: "not enough rights" }), { status: 400, headers: { "content-type": "application/json" } });
    const result = method === "sendMessage" ? { message_id: nextId++, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const bus = createOperatorBus();
  createTelegramBot(cfg, ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, {}, bus, { botInfo, client: { fetch } });
  // The answer tool claims the question; the pins state lives in the ledger, shared by every instance.
  const claim = (asked: number) => createAnswerPins({ ledger, cfg: () => ({ pin: true, pinMax: 1 }), now: Date.now }).claim(asked);
  const answer = async (extra: Record<string, unknown> = {}, text = "the answer") => {
    bus.mirror("web", { kind: "reply", text, priority: "progress", answerTo: 5, ...extra } as never);
    await Bun.sleep(30);
  };
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { claim, answer, of };
}

test("an answer line is pinned in the DM, silently (AC1, AC8)", async () => {
  const r = rig();
  r.claim(5);
  await r.answer();
  expect(r.of("pinChatMessage")).toEqual([{ method: "pinChatMessage", payload: { chat_id: ADMIN, message_id: 100, disable_notification: true } }]);
});

test("a 9000-character answer is sent in chunks and only the first message is pinned (AC2)", async () => {
  const r = rig();
  r.claim(5);
  await r.answer({}, "word ".repeat(1800));
  expect(r.of("sendMessage").length).toBeGreaterThanOrEqual(3);
  expect(r.of("pinChatMessage").map((c) => c.payload.message_id)).toEqual([100]);
});

test("a line without answerTo is not pinned (AC3)", async () => {
  const r = rig();
  r.claim(5);
  await r.answer({ answerTo: undefined });
  expect(r.of("sendMessage").length).toBe(1);
  expect(r.of("pinChatMessage")).toEqual([]);
});

test("a pin refused by Telegram still leaves the message sent and logs a telegram.answerPin fault (AC7)", async () => {
  const r = rig({}, true);
  r.claim(5);
  await r.answer();
  expect(r.of("sendMessage").length).toBe(1);
  expect(reports).toContain("telegram.answerPin");
});

test("quiet hours holding the line means no pin (AC9)", async () => {
  const r = rig({ quietHours: { enabled: true, timeZone: "UTC", start: "00:00", end: "23:59", hold: ["progress"], maxHeld: 10, onChangeOnly: false, digestLines: 5 } });
  r.claim(5);
  await r.answer();
  expect(r.of("sendMessage")).toEqual([]);
  expect(r.of("pinChatMessage")).toEqual([]);
});
