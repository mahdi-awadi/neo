// Task 2.2 (ADR-0019) on Telegram: the plan poster, its buttons, and the plan:<id>:<action> taps.
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Api } from "grammy";
import { createTelegramBot, createPlanEditor, createPlanPoster, installFloodGate, planKeyboard } from "../src/frontends/telegram";
import { exactPlanHash, reviewHash, planActions, PLAN_LABELS, recordPlanReview, type EditPlanCard } from "../src/engine/plans";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";

const ADMIN = 42;
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;

const callbacks = (kb: ReturnType<typeof planKeyboard>) => kb.inline_keyboard.flat().map((b) => [b.text, (b as { callback_data: string }).callback_data]);

test("planKeyboard: the engine's actions, each a plan:<id>:<version>:<action> callback with the shared label", () => {
  expect(callbacks(planKeyboard(3, 1, planActions({ status: "sent", gate: "approval" })))).toEqual([["Approve & build", "plan:3:1:approve"], ["Changes", "plan:3:1:changes"], ["Cancel plan", "plan:3:1:drop"]]);
  expect(callbacks(planKeyboard(3, 1, planActions({ status: "sent", gate: "info" })))).toEqual([["Stop", "plan:3:1:stop"]]);
  expect(callbacks(planKeyboard(3, 2, planActions({ status: "executing" })))).toEqual([["Done", "plan:3:2:done"], ["Cancel plan", "plan:3:2:drop"]]);
  expect(callbacks(planKeyboard(3, 2, planActions({ status: "done" })))).toEqual([]);
});

// ADR-0036: each button means one thing, and Telegram shows the console's English label for it.
test("PLAN_LABELS equal the console's English catalogue (one label per action, everywhere)", () => {
  expect(en.threads.planAction).toEqual(PLAN_LABELS);
  expect(Object.keys(ar.threads.planAction).sort()).toEqual(Object.keys(PLAN_LABELS).sort());
  expect(Object.keys(en.threads.planState).sort()).toEqual(["approved", "awaiting", "building", "candidate", "dismissed", "done", "draft", "dropped", "info", "reconciliation", "reconciliation-blocked", "verification-blocked"]);
  expect(Object.keys(ar.threads.planState).sort()).toEqual(Object.keys(en.threads.planState).sort());
});

test("createPlanEditor: edits the card's caption and buttons in place; 'not modified' is fine, other failures are false", async () => {
  const calls: unknown[][] = [];
  const api = { editMessageCaption: async (...a: unknown[]) => (calls.push(a), true) } as unknown as Api;
  expect(await createPlanEditor(api)({ chatId: -100, messageId: 7 }, { planId: 5, version: 2, caption: "c", actions: ["done", "drop"], state: "building" })).toBe(true);
  expect(calls[0]!.slice(0, 2)).toEqual([-100, 7]);
  expect(callbacks((calls[0]![2] as { reply_markup: ReturnType<typeof planKeyboard> }).reply_markup)).toEqual([["Done", "plan:5:2:done:building"], ["Cancel plan", "plan:5:2:drop:building"]]);
  const failing = { editMessageCaption: async () => Promise.reject(new Error("boom")) } as unknown as Api;
  expect(await createPlanEditor(failing)({ chatId: 1, messageId: 1 }, { planId: 5, version: 1, caption: "c", actions: [], state: "done" })).toBe(false);
});

test("createPlanEditor: a transient Telegram gateway response retries the idempotent caption edit", async () => {
  let calls = 0;
  const api = installFloodGate(new Api("123456:TESTTOKEN", {
    fetch: (async () => {
      calls++;
      const response = calls === 1
        ? { ok: false, error_code: 502, description: "Bad Gateway" }
        : { ok: true, result: true };
      return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch,
  }));
  expect(await createPlanEditor(api)({ chatId: -100, messageId: 7 }, { planId: 5, version: 2, caption: "c", actions: ["done"], state: "building" })).toBe(true);
  expect(calls).toBe(2);
});

test("createPlanEditor: an ambiguous transient edit is successful when Telegram already applied it", async () => {
  let calls = 0;
  const api = installFloodGate(new Api("123456:TESTTOKEN", {
    fetch: (async () => {
      calls++;
      const response = calls === 1
        ? { ok: false, error_code: 502, description: "Bad Gateway" }
        : { ok: false, error_code: 400, description: "Bad Request: message is not modified" };
      return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch,
  }));
  expect(await createPlanEditor(api)({ chatId: -100, messageId: 7 }, { planId: 5, version: 2, caption: "c", actions: ["done"], state: "building" })).toBe(true);
  expect(calls).toBe(2);
});

test("createPlanPoster sends the reviewed text as a document with its caption and buttons", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "neo-plan-poster-")), "a.md");
  const reviewed = "# Reviewed plan\n\n- [ ] Write the introduction.\n";
  writeFileSync(path, reviewed.replace("[ ]", "[x]"));
  const sent: FormData[] = [];
  const api = new Api("123:TEST", {
    fetch: (async (_url, init) => {
      const stream = init?.body as unknown as AsyncIterable<Uint8Array>;
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      sent.push(await new Response(Uint8Array.from(Buffer.concat(chunks)), { headers: init?.headers }).formData());
      return Response.json({ ok: true, result: { message_id: 77 } });
    }) as typeof globalThis.fetch,
  });
  let target: number | undefined = -100;
  const post = createPlanPoster(api, () => target);
  const rec = { planId: 5, project: "gold", folder: "/home/gold", status: "sent" as const, version: 1, actions: planActions({ status: "sent" }), state: "awaiting" as const };
  expect(await post(rec, path, "📄 plan · gold · A", reviewed)).toEqual({ chatId: -100, messageId: 77 });
  const form = sent[0]!;
  expect(form.get("chat_id")).toBe("-100");
  expect(form.get("caption")).toBe("📄 plan · gold · A");
  expect(callbacks(JSON.parse(String(form.get("reply_markup"))))[0]).toEqual(["Approve & build", "plan:5:1:approve:awaiting"]);
  const document = form.get(String(form.get("document")).replace("attach://", ""));
  expect(document).toBeInstanceOf(File);
  expect((document as File).name).toBe("a.md");
  expect(await (document as File).text()).toBe(reviewed);
  target = undefined;
  expect(await post(rec, path, "c", reviewed)).toBeUndefined();
  expect(sent).toHaveLength(1);
  const failing = createPlanPoster({ sendDocument: async () => Promise.reject(new Error("400")) } as unknown as Api, () => 1);
  expect(await failing(rec, path, "c", reviewed)).toBeUndefined();
});

function rig(o: { held?: boolean } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "neo-held-plan-"));
  const content = "# A\nBuild a widget.\n";
  mkdirSync(join(folder, "plans"));
  writeFileSync(join(folder, "plans/a.md"), content);
  const ledger = openLedger(":memory:");
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-tg-plans-"))), telegramToken: "123456:TESTTOKEN", telegramAllowFrom: [], decisionsChatId: undefined };
  const calls: Array<{ method: string; payload: any }> = [];
  let nextId = 100;
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    const payload = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    const result = method === "sendMessage" ? { message_id: nextId++, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const registry = createRegistry();
  if (o.held) {
    // The writer is still held on the plan (a resume needs that, see applyPlanAction).
    const s = registry.add({ id: "o-writer", source: "neo", folder, task: "write the plan", chatId: ADMIN, createdAt: 0 }, 0);
    registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, held: () => "plans/a.md" });
    registry.setStatus(s.id, "running");
  }
  const edits: Array<{ messageId: number; caption: string; actions: string[] }> = [];
  const editPlan: EditPlanCard = async (at, card) => (edits.push({ messageId: at.messageId, caption: card.caption, actions: card.actions }), true);
  // Draining: a resumed pipeline refuses instead of starting a real worker in the test.
  const reload = { editPlan, lifecycle: { draining: () => true } };
  const bot = createTelegramBot(cfg, ledger, admin, registry, createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, reload, undefined, { botInfo, client: { fetch } });
  let updateId = 1;
  const chat = { id: ADMIN, type: "private" as const, first_name: "Neo" };
  const from = { id: ADMIN, is_bot: false, first_name: "Neo" };
  const press = async (data: string) => {
    await bot.handleUpdate({ update_id: updateId++, callback_query: { id: String(updateId), from, chat_instance: "c", data, message: { message_id: 1, date: 0, chat, text: "x" } } } as never);
    await Bun.sleep(10);
  };
  const text = async (t: string) => {
    await bot.handleUpdate({ update_id: updateId++, message: { message_id: updateId, date: 0, chat, from, text: t } } as never);
    await Bun.sleep(10);
  };
  /** A sent plan with its open review decision. */
  const plan = () => {
    const p = ledger.upsertPlan({ project: "gold", folder, path: "plans/a.md", title: "A",
      sha256: reviewHash(content), sentSha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "neo",
      status: "sent", stepsTotal: 0, stepsDone: 0, version: 1, gate: "approval", cardChatId: -100, cardMessageId: 9,
      ...(o.held ? { heldAt: 1, orderId: "o-writer" } : {}) });
    const decisionId = ledger.openDecision({ kind: "decision", project: "gold", folder, chatId: ADMIN,
      ...(o.held ? { orderId: "o-writer" } : {}),
      question: "Plan waiting for your approval: plans/a.md — A", options: ["Approve & build", "Changes", "Drop"] });
    const sent = ledger.upsertPlan({ ...p, decisionId });
    recordPlanReview(ledger, sent, content);
    return sent;
  };
  return { ledger, calls, press, plan, edits, text };
}

test("Approve & build on a held plan answers its decision, resumes the worker, and the card shows building", async () => {
  const r = rig({ held: true });
  const p = r.plan();
  await r.press(`plan:${p.id}:1:approve`);
  expect(r.ledger.planById(p.id)!.status).toBe("executing");
  expect(r.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("Approved — the worker that wrote it builds it now");
  // The same path as any decision answer: resolved with the approval brief, then the resume.
  expect(r.ledger.decisionById(p.decisionId!)).toMatchObject({ status: "answered", answer: expect.stringContaining("Approved by the operator. Execute the plan at plans/a.md") });
  // The separate "answered — resuming" message is gone (ADR-0102): the card's answer line says it (Task 5).
  expect(r.edits).toEqual([{ messageId: 9, actions: ["done", "drop"], caption: expect.stringContaining("🔨 building") }]);
});

test("a held plan changed after Telegram showed it cannot resume the worker", async () => {
  const r = rig({ held: true });
  const p = r.plan();
  writeFileSync(join(p.folder, p.path), "# A\nBuild something else.\n");
  await r.press(`plan:${p.id}:1:approve:awaiting`);
  expect(r.ledger.planById(p.id)!.status).toBe("sent");
  expect(r.ledger.decisionById(p.decisionId!)!.status).toBe("open");
  expect(r.calls.find(c => c.method === "answerCallbackQuery")?.payload.text).toContain("plan changed");
  expect(r.edits).toEqual([]);
});

test("Cancel plan requires confirmation and then redraws the card", async () => {
  const r = rig();
  const p = r.plan();
  await r.press(`plan:${p.id}:1:drop`);
  expect(r.ledger.planById(p.id)!.status).toBe("sent");
  expect(r.calls.find(c => c.method === "sendMessage")?.payload).toMatchObject({
    text: en.item.plan.confirmDrop,
    reply_markup: { inline_keyboard: [[{ text: PLAN_LABELS.drop, callback_data: `plan:${p.id}:1:drop:awaiting:yes` }]] },
  });
  await r.press(`plan:${p.id}:1:drop:awaiting:yes`);
  expect(r.ledger.planById(p.id)!.status).toBe("abandoned");
  expect(r.edits).toEqual([{ messageId: 9, actions: [], caption: expect.stringContaining("✖ Dropped on Telegram") }]);
});

test("Telegram confirms candidate dismissal for the current version and keeps the file", async () => {
  const r = rig();
  const plan = r.ledger.upsertPlan({ ...r.plan(), source: "external" });
  const file = join(plan.folder, plan.path);
  const original = readFileSync(file, "utf8");
  await r.press(`plan:${plan.id}:1:drop:candidate`);
  expect(r.calls.some((c) => c.method === "sendMessage")).toBe(false);
  await r.press(`plan:${plan.id}:1:dismiss:candidate`);
  expect(r.calls.find(c => c.method === "sendMessage")?.payload).toMatchObject({
    text: en.item.plan.confirmDismiss,
    reply_markup: { inline_keyboard: [[{ text: PLAN_LABELS.dismiss, callback_data: `plan:${plan.id}:1:dismiss:candidate:yes` }]] },
  });
  expect(r.ledger.planById(plan.id)!.status).toBe("sent");
  r.ledger.upsertPlan({ ...plan, version: 2 });
  await r.press(`plan:${plan.id}:1:dismiss:candidate:yes`);
  expect(r.ledger.planById(plan.id)).toMatchObject({ status: "sent", version: 2 });
  expect(r.calls.filter(c => c.method === "answerCallbackQuery").at(-1)?.payload.text).toBe("this card is v1 — the newest is v2; use that card");
  await r.press(`plan:${plan.id}:2:dismiss:candidate`);
  const confirmation = r.calls.filter(c => c.method === "sendMessage").at(-1)?.payload;
  expect(confirmation?.reply_markup.inline_keyboard[0][0].callback_data).toBe(`plan:${plan.id}:2:dismiss:candidate:yes`);
  await r.press(confirmation!.reply_markup.inline_keyboard[0][0].callback_data);
  expect(r.ledger.planById(plan.id)).toMatchObject({ status: "abandoned", version: 2 });
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("tapping Execute without a todo queue is refused in the tap's answer, the plan unchanged", async () => {
  const r = rig();
  const p = r.plan();
  await r.press(`plan:${p.id}:1:execute`);
  expect(r.ledger.planById(p.id)!.status).toBe("sent");
  expect(r.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("the todo queue is unavailable — Execute needs it");
});

test("tapping Changes asks for the changes as the next message (the review decision stays open)", async () => {
  const r = rig();
  const p = r.plan();
  await r.press(`plan:${p.id}:1:changes`);
  expect(r.calls.some((c) => c.method === "sendMessage" && String(c.payload.text).includes("Send your changes"))).toBe(true);
  expect(r.ledger.decisionById(p.decisionId!)!.status).toBe("open");
});

test("a tap on an older version's card is refused in the tap's answer", async () => {
  const r = rig();
  const p = r.ledger.upsertPlan({ ...r.plan(), version: 2 });
  await r.press(`plan:${p.id}:1:approve`);
  expect(r.ledger.planById(p.id)!.status).toBe("sent");
  expect(r.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("this card is v1 — the newest is v2; use that card");
});

test("a press on a card drawn for an older state is already, naming what was done (ADR-0102)", async () => {
  const r = rig({ held: true });
  const p = r.plan();
  await r.press(`plan:${p.id}:1:approve:awaiting`);
  expect(r.ledger.planById(p.id)!.status).toBe("executing");
  await r.press(`plan:${p.id}:1:drop:awaiting`); // the old card still says awaiting
  const toast = r.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.payload.text as string;
  expect(toast).toContain("Already answered");
  expect(toast).toContain("Approve & build");
  expect(r.ledger.planById(p.id)!.status).toBe("executing");
});

test("Changes: the next message is the change request, one apply, answered by Telegram", async () => {
  const r = rig({ held: true });
  const p = r.plan();
  await r.press(`plan:${p.id}:1:changes:awaiting`);
  expect(r.calls.some((c) => c.method === "sendMessage" && String(c.payload.text).includes("Send your changes"))).toBe(true);
  await r.text("split step 2 in two");
  expect(r.ledger.decisionById(p.decisionId!)).toMatchObject({ status: "answered", answer: "split step 2 in two", answeredVia: "telegram" });
  // Approve & build on the old card is now already, with the change request.
  await r.press(`plan:${p.id}:1:approve:awaiting`);
  const toast = r.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.payload.text as string;
  expect(toast).toContain("split step 2 in two");
  expect(r.ledger.planById(p.id)!.status).toBe("sent");
});
