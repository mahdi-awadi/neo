// W5 T26 (AC 5.5.4 surface half, S.2; spec §10.1): the deploy card on Telegram and the console, and its taps.
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { createTelegramBot } from "../src/frontends/telegram";
import { createWebApp } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger, type DeployRow, type Ledger, type NewDeploy } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { createDeployRunner, type CardAnswer, type DeployRunner } from "../src/engine/deploy-runner";
import { DEFAULT_DEPLOY_CFG } from "../src/engine/deploy-cfg";
import { createDeployCards, handleDeployTap, type CardApi } from "../src/engine/deploy-taps";
import { textAnswerRefusal } from "../src/engine/decision-settle";
import type { DeployManifest } from "../src/engine/deploy-types";
import { csrfOf } from "./helpers/console-headers";

const ADMIN = 42;
const HASH = "ab12cd34ef56".repeat(5).slice(0, 64);
const NOW = 1_800_000_000_000;
const manifest = (over: Partial<DeployManifest> = {}): DeployManifest => ({
  v: 1, kind: "deploy", project: "shop", env: "prod", host: "prod-1", services: ["api"], images: { api: "r/api@sha256:" + "a".repeat(64) },
  sha: "9f8e7d6a".repeat(5), migrations: [], compat: "none", backup: false, autoRollback: true, evidence: { pending: "revision_check" },
  verify: { windows: 2, windowMs: 60_000, sampleMs: 1000 }, prodConfigChanged: [], firstNeoDeploy: false, reason: "fix", ...over,
});
const nd = (over: Partial<NewDeploy> = {}): NewDeploy => ({
  project: "shop", folder: "/work/shop", env: "prod", host: "prod-1", kind: "deploy", breakGlass: false, manifest: manifest(), manifestHash: HASH,
  proposalKey: "k1", sha: "9f8e7d6a".repeat(5), digests: { api: "sha256:" + "a".repeat(64) }, migrationCompat: "none", proposedBy: "operator", ...over,
});
function proposed(ledger: Ledger, over: Partial<NewDeploy> = {}): DeployRow {
  const ins = ledger.insertProposal(nd(over), NOW);
  if (!("row" in ins)) throw new Error("expected row");
  ledger.transitionDeploy(ins.row.id, ["checking"], "proposed", {}, NOW);
  return ledger.deployById(ins.row.id)!;
}

/** A real runner with only what `answer` needs; the card edit can be made to fail. */
function runnerOf(ledger: Ledger, o: { admin?: boolean; editFails?: boolean } = {}): DeployRunner {
  return createDeployRunner({
    ledger, registry: {} as never, transport: {} as never, resolveImage: (async () => ({ error: "x" })) as never, hub: {} as never,
    git: {} as never, cards: { post: async () => undefined, edit: async () => { if (o.editFails) throw new Error("telegram down"); } },
    cfg: () => DEFAULT_DEPLOY_CFG, policyHash: () => undefined, claimsFor: () => [], migrationGlobs: () => [],
    isAdmin: () => o.admin ?? true, now: () => NOW,
  });
}

function fakeApi() {
  const sent: Array<{ chat: number; text: string; other?: any }> = [];
  const edits: Array<{ chat: number; id: number; text: string; other?: any }> = [];
  let failEdit = false;
  const api: CardApi = {
    async sendMessage(chat, text, other) { sent.push({ chat, text, other }); return { message_id: 100 + sent.length, chat: { id: chat } }; },
    async editMessageText(chat, id, text, other) { if (failEdit) throw new Error("boom"); edits.push({ chat, id, text, other }); return true; },
  };
  return { api, sent, edits, fail: (v: boolean) => { failEdit = v; } };
}

// ---------------------------------------------------------------------------------------------- the card

test("post sends the card with its buttons to the Decisions channel and opens a decision a typed reply cannot close", async () => {
  const ledger = openLedger(":memory:");
  const f = fakeApi();
  const cards = createDeployCards({ api: f.api, chatId: () => -1001, ledger, now: () => NOW });
  const row = proposed(ledger);
  const at = await cards.post(row);
  expect(at).toEqual({ chatId: -1001, messageId: 101 });
  expect(f.sent[0]!.chat).toBe(-1001);
  const kb = f.sent[0]!.other.reply_markup.inline_keyboard[0];
  expect(kb.map((b: any) => b.callback_data)).toEqual([`dep:a:${row.id}:${HASH.slice(0, 12)}`, `dep:r:${row.id}:${HASH.slice(0, 12)}`]);
  const dec = ledger.decisionById(ledger.deployById(row.id)!.decisionId!)!;
  expect(dec.status).toBe("open");
  expect(dec.decisionMessageId).toBe(101);
  expect(textAnswerRefusal(dec, ledger)).toBe("approval"); // a typed reply to the card is refused as an approval
});

test("no channel yet: nothing is posted", async () => {
  const ledger = openLedger(":memory:");
  const f = fakeApi();
  const cards = createDeployCards({ api: f.api, chatId: () => undefined, ledger, now: () => NOW });
  expect(await cards.post(proposed(ledger))).toBeUndefined();
  expect(f.sent).toEqual([]);
});

test("the card is edited at each state and step change, not per sample; a final card has no buttons and closes its decision", async () => {
  const ledger = openLedger(":memory:");
  const f = fakeApi();
  const cards = createDeployCards({ api: f.api, chatId: () => -1001, ledger, now: () => NOW });
  let row = proposed(ledger);
  const at = (await cards.post(row))!;
  ledger.patchDeploy(row.id, "proposed", { cardChatId: at.chatId, cardMessageId: at.messageId }, NOW);
  row = ledger.deployById(row.id)!;
  ledger.transitionDeploy(row.id, ["proposed"], "approved", { approvedBy: "telegram:42" }, NOW);
  await cards.edit(ledger.deployById(row.id)!);
  await cards.edit(ledger.deployById(row.id)!); // same state: no second edit
  expect(f.edits.length).toBe(1);
  ledger.transitionDeploy(row.id, ["approved"], "deploying", { step: "pull" } as never, NOW);
  await cards.edit(ledger.deployById(row.id)!);
  ledger.patchDeploy(row.id, "deploying", { step: "up" }, NOW);
  await cards.edit(ledger.deployById(row.id)!);
  await cards.edit(ledger.deployById(row.id)!); // a health sample: same state and step
  expect(f.edits.length).toBe(3);
  ledger.transitionDeploy(row.id, ["deploying"], "live", { endedAt: NOW }, NOW);
  await cards.edit(ledger.deployById(row.id)!);
  const last = f.edits.at(-1)!;
  expect(last.other.reply_markup.inline_keyboard).toEqual([]);
  expect(ledger.decisionById(ledger.deployById(row.id)!.decisionId!)!.status).toBe("answered");
});

test("a failed edit is retried by the next one", async () => {
  const ledger = openLedger(":memory:");
  const f = fakeApi();
  const cards = createDeployCards({ api: f.api, chatId: () => -1001, ledger, now: () => NOW });
  const row = proposed(ledger);
  const at = (await cards.post(row))!;
  ledger.patchDeploy(row.id, "proposed", { cardChatId: at.chatId, cardMessageId: at.messageId }, NOW);
  ledger.transitionDeploy(row.id, ["proposed"], "rejected", { endedAt: NOW }, NOW);
  f.fail(true);
  await expect(cards.edit(ledger.deployById(row.id)!)).rejects.toThrow();
  f.fail(false);
  await cards.edit(ledger.deployById(row.id)!);
  expect(f.edits.length).toBe(1);
});

// ---------------------------------------------------------------------------------------------- the tap adapter

test("handleDeployTap passes the callback's id and hash to answer, as the telegram surface", async () => {
  const seen: Array<{ id: number; a: CardAnswer }> = [];
  const runner = { answer: async (id: number, a: CardAnswer) => { seen.push({ id, a }); return { ok: true, text: "done" }; } };
  const out = await handleDeployTap(`dep:a:7:${HASH.slice(0, 12)}`, { id: 42, chatId: -1001, messageId: 9 }, { runner, ledger: { deployById: () => undefined } });
  expect(out).toEqual({ ok: true, text: "done" });
  expect(seen).toEqual([{ id: 7, a: { action: "approve", hash: HASH.slice(0, 12), by: "42", surface: "telegram", ref: "-1001:9" } }]);
  const r2 = await handleDeployTap(`dep:t:7:${HASH.slice(0, 12)}`, { id: 42, chatId: 1, messageId: 1 }, { runner, ledger: { deployById: () => undefined } });
  expect(seen[1]!.a.action).toBe("retry_rollback");
  expect(r2.ok).toBe(true);
});

test("review focus 4: a tap on a card whose edit failed after a supersede is refused by the row's state and hash", async () => {
  const ledger = openLedger(":memory:");
  const runner = runnerOf(ledger, { editFails: true });
  const old = proposed(ledger);
  const old12 = old.manifestHash.slice(0, 12);
  // A newer proposal supersedes it; the old card's edit failed, so its buttons still show.
  const newer = ledger.insertProposal(nd({ proposalKey: "k2", manifestHash: "cd".repeat(32), sha: "1a2b3c4d".repeat(5) }), NOW + 1);
  if (!("row" in newer)) throw new Error("expected row");
  ledger.transitionDeploy(newer.row.id, ["checking"], "proposed", {}, NOW + 1);
  expect(ledger.deployById(old.id)!.state).toBe("superseded");
  const healed: number[] = [];
  const out = await handleDeployTap(`dep:a:${old.id}:${old12}`, { id: ADMIN, chatId: 5, messageId: 6 }, { runner, ledger, cards: { heal: async (r) => void healed.push(r.id) } });
  expect(out.ok).toBe(false);
  expect(out.text).toMatch(/superseded|nothing to approve/);
  expect(ledger.deployById(old.id)!.state).toBe("superseded");
  expect(ledger.deployById(newer.row.id)!.state).toBe("proposed");
  // The newer card with the OLD hash is refused as out of date.
  const wrong = await handleDeployTap(`dep:a:${newer.row.id}:${old12}`, { id: ADMIN, chatId: 5, messageId: 6 }, { runner, ledger });
  expect(wrong.ok).toBe(false);
  expect(wrong.text).toContain("out of date");
  expect(ledger.deployById(newer.row.id)!.state).toBe("proposed");
  // garbage data is out of date too
  expect((await handleDeployTap("dep:zz", { id: 1, chatId: 1, messageId: 1 }, { runner, ledger })).text).toContain("out of date");
});

test("a refused tap redraws the tapped card when it is the row's card", async () => {
  const ledger = openLedger(":memory:");
  const runner = runnerOf(ledger);
  const row = proposed(ledger);
  ledger.patchDeploy(row.id, "proposed", { cardChatId: 5, cardMessageId: 6 }, NOW);
  ledger.transitionDeploy(row.id, ["proposed"], "cancelled", { endedAt: NOW }, NOW);
  const healed: number[] = [];
  const out = await handleDeployTap(`dep:a:${row.id}:${HASH.slice(0, 12)}`, { id: ADMIN, chatId: 5, messageId: 6 }, { runner, ledger, cards: { heal: async (r) => void healed.push(r.id) } });
  expect(out.ok).toBe(false);
  expect(healed).toEqual([row.id]);
});

// ---------------------------------------------------------------------------------------------- Telegram

const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
function tgRig(answer: DeployRunner["answer"]) {
  const ledger = openLedger(":memory:");
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(ADMIN);
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-tg-dep-"))), telegramToken: "123456:TESTTOKEN", telegramAllowFrom: [], decisionsChatId: undefined };
  const calls: Array<{ method: string; payload: any }> = [];
  const fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split("/").pop()!;
    calls.push({ method, payload: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
    return new Response(JSON.stringify({ ok: true, result: true }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const bot = createTelegramBot(cfg, ledger, admin, createRegistry(), createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, { deploy: { runner: { answer } } }, undefined, { botInfo, client: { fetch } });
  let updateId = 1;
  const press = async (userId: number, data: string) => {
    const chat = { id: userId, type: "private" as const, first_name: "X" };
    await bot.handleUpdate({ update_id: updateId++, callback_query: { id: String(updateId), from: { id: userId, is_bot: false, first_name: "X" }, chat_instance: "c", data, message: { message_id: 9, date: 0, chat, text: "x" } } } as never);
    await Bun.sleep(10);
  };
  return { calls, press };
}

test("telegram: a non-admin tap is acknowledged and does nothing", async () => {
  let called = 0;
  const r = tgRig(async () => { called++; return { ok: true, text: "x" }; });
  await r.press(999, `dep:a:1:${HASH.slice(0, 12)}`);
  expect(called).toBe(0);
  expect(r.calls.filter((c) => c.method === "answerCallbackQuery").length).toBe(1);
  expect(r.calls.some((c) => c.method === "sendMessage")).toBe(false);
});

test("telegram: an admin Approve calls answer with the hash from the callback and toasts the result", async () => {
  const seen: Array<{ id: number; a: CardAnswer }> = [];
  const r = tgRig(async (id, a) => { seen.push({ id, a }); return { ok: true, text: "Deploy #3 is approved." }; });
  await r.press(ADMIN, `dep:a:3:${HASH.slice(0, 12)}`);
  expect(seen.length).toBe(1);
  expect(seen[0]!.id).toBe(3);
  expect(seen[0]!.a).toMatchObject({ action: "approve", hash: HASH.slice(0, 12), by: String(ADMIN), surface: "telegram" });
  expect(r.calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("Deploy #3 is approved.");
});

test("telegram: a refused tap toasts and replies that the card is out of date", async () => {
  const r = tgRig(async () => ({ ok: false, text: "This card for deploy #3 is out of date. Use the newest card." }));
  await r.press(ADMIN, `dep:a:3:${HASH.slice(0, 12)}`);
  expect(r.calls.find((c) => c.method === "sendMessage")?.payload.text).toContain("out of date");
});

// ---------------------------------------------------------------------------------------------- the console

const TOKEN = "123456:TESTTOKEN";
function webRig(over: { answer?: DeployRunner["answer"] } = {}) {
  const ledger = openLedger(":memory:");
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: TOKEN };
  const answers: Array<{ id: number; a: CardAnswer }> = [];
  const runner = {
    answer: over.answer ?? (async (id: number, a: CardAnswer) => { answers.push({ id, a }); return { ok: true, text: "approved" }; }),
    status: () => ({ frozen: false, targets: [] }),
  };
  const admin = openAdminStore(":memory:");
  const sessions = createSessionStore({ secret: "s", ttlSec: 100000 });
  const acked: string[] = [];
  const app = createWebApp({
    engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: TOKEN, botUsername: "neo_bot", sessions, admin, now: () => 1000,
    deploy: { runner, hosts: { acknowledge: (n, by) => { acked.push(`${n}:${by}`); return "acked"; } } },
  });
  let cookie: string | undefined;
  const login = async (): Promise<string> => {
    const data: Record<string, string> = { id: "555", auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update(dcs).digest("hex");
    const r = await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`));
    return r.headers.get("set-cookie")!.split(";")[0]!;
  };
  const fetch = async (path: string, init: RequestInit & { session?: boolean } = {}): Promise<Response> => {
    const { session = true, ...rest } = init;
    cookie ??= await login();
    const headers = new Headers(rest.headers);
    if (session) {
      headers.set("cookie", cookie);
      if (!headers.has("x-neo-csrf")) headers.set("x-neo-csrf", csrfOf(sessions, cookie));
    }
    return app.fetch(new Request(`http://neo.test${path}`, { ...rest, headers }));
  };
  const post = (path: string, body: unknown, o: { session?: boolean; headers?: Record<string, string> } = {}) =>
    fetch(path, { method: "POST", body: JSON.stringify(body), session: o.session ?? true, headers: { "content-type": "application/json", ...o.headers } });
  return { ledger, answers, acked, fetch, post };
}

test("console: POST /api/deploy/answer needs the admin session", async () => {
  const w = webRig();
  const row = proposed(w.ledger);
  const r = await w.post("/api/deploy/answer", { id: row.id, action: "approve", hash: row.manifestHash }, { session: false });
  expect(r.status).toBe(401);
  expect(w.answers).toEqual([]);
});

test("console: a cross-site POST is refused", async () => {
  const w = webRig();
  const row = proposed(w.ledger);
  const r = await w.post("/api/deploy/answer", { id: row.id, action: "approve", hash: row.manifestHash }, { headers: { "sec-fetch-site": "cross-site" } });
  expect(r.status).toBe(403);
  expect(w.answers).toEqual([]);
});

test("console: the answer needs the full hash; a short or wrong hash is out of date and never reaches the runner", async () => {
  const w = webRig();
  const row = proposed(w.ledger);
  for (const hash of [row.manifestHash.slice(0, 12), "0".repeat(64), undefined]) {
    const r = await w.post("/api/deploy/answer", { id: row.id, action: "approve", ...(hash ? { hash } : {}) });
    expect(r.status).toBeGreaterThanOrEqual(400);
  }
  expect(w.answers).toEqual([]);
  const ok = await w.post("/api/deploy/answer", { id: row.id, action: "approve", hash: row.manifestHash }, { headers: { "sec-fetch-site": "same-origin" } });
  expect(ok.status).toBe(200);
  expect(w.answers.length).toBe(1);
  expect(w.answers[0]!.a).toMatchObject({ action: "approve", hash: row.manifestHash, surface: "web", by: "555" });
});

test("console: an unknown action or deploy is refused; a runner refusal is a 409 with its text", async () => {
  const w = webRig({ answer: async () => ({ ok: false, text: "Deploy #1 is superseded; nothing to approve." }) });
  const row = proposed(w.ledger);
  expect((await w.post("/api/deploy/answer", { id: row.id, action: "explode", hash: row.manifestHash })).status).toBe(400);
  expect((await w.post("/api/deploy/answer", { id: 9999, action: "approve", hash: row.manifestHash })).status).toBe(404);
  const r = await w.post("/api/deploy/answer", { id: row.id, action: "approve", hash: row.manifestHash });
  expect(r.status).toBe(409);
  expect((await r.json() as any).text).toContain("superseded");
});

test("console: the card's own action names reach the runner under the runner's names (rollback, rollbackConfirm, keep, retry)", async () => {
  const w = webRig();
  const row = proposed(w.ledger);
  for (const [sent, got] of [["rollback", "rollback_app"], ["rollbackConfirm", "rollback_confirm"], ["keep", "keep_live"], ["retry", "retry_rollback"], ["handled", "handled"]] as const) {
    w.answers.length = 0;
    const r = await w.post("/api/deploy/answer", { id: row.id, action: sent, hash: row.manifestHash });
    expect(r.status).toBe(200);
    expect(w.answers[0]!.a.action).toBe(got);
  }
  expect((await w.post("/api/deploy/answer", { id: row.id, action: "toString", hash: row.manifestHash })).status).toBe(400);
});

test("console: GET /api/deploys/:id returns the card view with the full hash; bad ids are refused", async () => {
  const w = webRig();
  const row = proposed(w.ledger);
  const r = await w.fetch(`/api/deploys/${row.id}`);
  expect(r.status).toBe(200);
  const b = await r.json() as any;
  expect(b.hash).toBe(row.manifestHash);
  expect(b.card.buttons.map((x: any) => x.action)).toEqual(["approve", "reject"]);
  expect((await w.fetch("/api/deploys/abc")).status).toBe(404);
  expect((await w.fetch("/api/deploys/9999")).status).toBe(404);
  expect((await w.fetch("/api/deploys", { session: false })).status).toBe(401);
  expect((await w.fetch("/api/deploys")).status).toBe(400);
  expect((await w.fetch("/api/deploys?project=shop&env=nowhere")).status).toBe(400);
  expect((await w.fetch("/api/deploys?project=shop")).status).toBe(200);
});

test("console: hosts list carries no status blob; acknowledge takes a known host only", async () => {
  const w = webRig();
  w.ledger.ensureHostRow("prod-1", "prod", NOW);
  const list = await (await w.fetch("/api/hosts")).json() as any;
  expect(list.hosts.map((h: any) => h.name)).toEqual(["prod-1"]);
  expect(JSON.stringify(list)).not.toContain("status");
  expect((await w.post("/api/hosts/acknowledge", { name: "nope" })).status).toBe(400);
  expect((await w.post("/api/hosts/acknowledge", { name: "prod-1" })).status).toBe(200);
  expect(w.acked).toEqual(["prod-1:web:555"]);
});
