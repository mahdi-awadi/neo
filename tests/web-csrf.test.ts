// ADR-0102, spec §7: every console state change needs an admin session, a same-origin request, the session's CSRF
// token and the right body type. A refusal changes nothing and leaves one event without the token or the body.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { createWebApp } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { consoleHeaders, csrfOf } from "./helpers/console-headers";

const BOT = "123456:CSRF";

function webFixture(o: { ingress?: boolean } = {}) {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const sessions = createSessionStore({ secret: "csrf-secret", ttlSec: 100000 });
  const admin = openAdminStore(":memory:");
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: BOT };
  let clock = 1000;
  const app = createWebApp({
    engine: { cfg, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: BOT, botUsername: "neo_bot", sessions, admin, now: () => clock,
    ...(o.ingress ? { ingressSecret: "ingress-" + crypto.randomUUID() } : {}),
  });
  const fetch = (req: Request): Promise<Response> => app.fetch(req);
  const login = async (id = 555): Promise<string> => {
    const data: Record<string, string> = { id: String(id), auth_date: String(clock) };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(BOT).digest()).update(dcs).digest("hex");
    const r = await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`));
    return r.headers.get("set-cookie")!.split(";")[0]!;
  };
  const refused = () => ledger.listEvents({ kind: "web_action_refused" });
  const snapshot = () => ({ sessions: registry.list().length, events: ledger.listEvents().filter((e) => e.kind !== "web_action_refused").length });
  return { fetch, login, ledger, sessions, admin, refused, snapshot, tick: (s: number) => { clock += s; } };
}

const NON_GET: Array<[string, string, unknown]> = [
  ["POST", "/msg", { text: "hi" }], ["POST", "/api/pin", { ref: "att:1", state: "pinned" }], ["POST", "/select", { id: "x" }],
  ["POST", "/kill", { id: "x" }], ["POST", "/api/sdk", { provider: "claude" }], ["POST", "/api/open", { folder: "/tmp/x", task: "t" }],
  ["POST", "/api/loop", { name: "x" }], ["POST", "/api/loop/create", {}], ["POST", "/api/loop/update", { name: "x" }],
  ["POST", "/api/loop/delete", { name: "x" }], ["POST", "/api/loop/enable", { name: "x", on: true }],
  ["POST", "/api/loop/observe", { name: "x", on: true }], ["POST", "/api/todo", { action: "cancel", id: 1 }],
  ["POST", "/api/thread/close", { id: 1 }], ["POST", "/api/history/remember", { text: "x" }],
  ["POST", "/api/history/forget", { ref: "h1", reason: "r" }], ["POST", "/upload/discard", { token: "t" }],
  ["POST", "/approve", { id: "x", decision: "allow" }], ["POST", "/api/decision/answer", { id: "x", answer: "y" }],
  ["POST", "/api/plan", { id: 1, action: "approve", version: 1 }], ["POST", "/api/attention", { id: 1, action: "dismiss" }],
  ["POST", "/api/tool/stop", { session: "s", toolUseId: "t" }], ["POST", "/api/tool/background", { session: "s", toolUseId: "t" }],
  ["POST", "/api/inbox/draft", { id: "i" }], ["POST", "/api/inbox/send", { id: "i", reply: "r" }], ["DELETE", "/api/inbox/i", undefined],
  ["POST", "/api/memory/tidy", { project: "x" }], ["POST", "/api/memory/forget", { project: "x" }],
  ["POST", "/api/deploy/answer", { id: 1, action: "approve", hash: "h" }], ["POST", "/api/hosts/acknowledge", { name: "h" }],
  ["POST", "/api/changesets/1/cancel", {}], ["POST", "/api/catalog/accept", { project: "p", hash: "h" }], ["POST", "/api/compat/check", { api: "a" }],
  ["POST", "/api/card-action", { kind: "tool", sessionId: "s", toolUseId: "t", action: "stop" }],
];

describe("a state change without the CSRF header", () => {
  test.each(NON_GET)("%s %s is 403 csrf and changes nothing", async (method, path, body) => {
    const a = webFixture();
    const cookie = await a.login();
    const before = a.snapshot();
    const r = await a.fetch(new Request(`http://neo.test${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ ok: false, error: "csrf" });
    expect(a.snapshot()).toEqual(before);
  });
});

describe("the checks", () => {
  test("a token from another session is 403 csrf", async () => {
    const a = webFixture();
    const mine = await a.login();
    a.tick(5);
    const other = await a.login();
    expect(csrfOf(a.sessions, other)).not.toBe(csrfOf(a.sessions, mine));
    const r = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(mine, csrfOf(a.sessions, other)), body: "{}" }));
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "csrf" });
  });

  test("the session's own token passes the checks", async () => {
    const a = webFixture();
    const cookie = await a.login();
    const r = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(cookie, csrfOf(a.sessions, cookie)), body: JSON.stringify({ id: "x" }) }));
    expect(r.status).not.toBe(403);
    expect(r.status).not.toBe(415);
    expect(a.refused()).toEqual([]);
  });

  test.each(["same-site", "cross-site", "none"])("Sec-Fetch-Site %s is 403 cross_site, even with the token (AC5.3)", async (site) => {
    const a = webFixture();
    const cookie = await a.login();
    const r = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(cookie, csrfOf(a.sessions, cookie), { "sec-fetch-site": site }), body: "{}" }));
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "cross_site" });
  });

  test("a text/plain body on a JSON route is 415 content_type; /upload takes multipart with the token (AC5.4)", async () => {
    const a = webFixture();
    const cookie = await a.login();
    const token = csrfOf(a.sessions, cookie);
    const plain = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(cookie, token, { "content-type": "text/plain" }), body: "{}" }));
    expect(plain.status).toBe(415);
    expect(await plain.json()).toMatchObject({ error: "content_type" });
    const lookalike = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(cookie, token, { "content-type": "application/jsonx" }), body: "{}" }));
    expect(lookalike.status).toBe(415);
    const charset = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(cookie, token, { "content-type": "application/json; charset=utf-8" }), body: "{}" }));
    expect(charset.status).not.toBe(415);
    const json = await a.fetch(new Request("http://neo.test/upload", { method: "POST", headers: consoleHeaders(cookie, token), body: "{}" }));
    expect(json.status).toBe(415);
    const fd = new FormData();
    fd.append("file", new File(["hello"], "a.txt", { type: "text/plain" }));
    const ok = await a.fetch(new Request("http://neo.test/upload", { method: "POST", headers: { cookie, "x-neo-csrf": token }, body: fd }));
    expect(ok.status).not.toBe(403);
    expect(ok.status).not.toBe(415);
  });

  test("a session for a non-admin id is 403 on GET and on POST; no session is 401 (AC5.2)", async () => {
    const a = webFixture();
    await a.login(); // 555 is the admin
    const stranger = `neo_session=${encodeURIComponent(a.sessions.issue(999, 1000))}`;
    const get = await a.fetch(new Request("http://neo.test/api/state", { headers: { cookie: stranger } }));
    expect(get.status).toBe(403);
    expect(await get.json()).toMatchObject({ error: "not_admin" });
    const post = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(stranger, csrfOf(a.sessions, stranger)), body: "{}" }));
    expect(post.status).toBe(403);
    expect(await post.json()).toMatchObject({ error: "not_admin" });
    expect((await a.fetch(new Request("http://neo.test/api/state"))).status).toBe(401);
    expect((await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))).status).toBe(401);
  });

  test("the console page carries the token of its session; a new login gives a new token", async () => {
    const a = webFixture();
    const first = await a.login();
    const page = async (cookie: string): Promise<string> => (await (await a.fetch(new Request("http://neo.test/", { headers: { cookie } }))).text());
    const meta = (html: string): string | undefined => html.match(/<meta name="neo-csrf" content="([0-9a-f]+)">/)?.[1];
    expect(meta(await page(first))).toBe(csrfOf(a.sessions, first));
    a.tick(5);
    const second = await a.login();
    expect(meta(await page(second))).toBe(csrfOf(a.sessions, second));
    expect(meta(await page(second))).not.toBe(meta(await page(first)));
    const anon = await (await a.fetch(new Request("http://neo.test/"))).text();
    expect(anon).not.toContain("neo-csrf");
  });

  test("GET routes and /stream need no token; the machine routes keep their bearer checks and ignore cookies", async () => {
    const a = webFixture({ ingress: true });
    const cookie = await a.login();
    expect((await a.fetch(new Request("http://neo.test/api/state", { headers: { cookie } }))).status).toBe(200);
    const stream = await a.fetch(new Request("http://neo.test/stream", { headers: { cookie } }));
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
    for (const path of ["/agent/ingress", "/inbox"]) {
      const r = await a.fetch(new Request(`http://neo.test${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ brief: "x", from: "a" }) }));
      expect(r.status).toBe(401);
    }
    expect(a.refused()).toEqual([]);
  });

  test("one web_action_refused event per refusal, without the token or the body (AC5.5)", async () => {
    const a = webFixture();
    const cookie = await a.login();
    const secretText = "body-" + crypto.randomUUID();
    const wrong = csrfOf(a.sessions, cookie).replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    await a.fetch(new Request("http://neo.test/msg", { method: "POST", headers: consoleHeaders(cookie, wrong, { "sec-fetch-site": "same-origin" }), body: JSON.stringify({ text: secretText }) }));
    const events = a.refused();
    expect(events.length).toBe(1);
    const dump = JSON.stringify(events[0]);
    expect(dump).toContain("/msg");
    expect(dump).toContain("csrf");
    expect(dump).not.toContain(secretText);
    expect(dump).not.toContain(wrong);
    expect(dump).not.toContain(csrfOf(a.sessions, cookie));
    expect(dump).not.toContain(decodeURIComponent(cookie.split("=")[1]!));
  });
});
