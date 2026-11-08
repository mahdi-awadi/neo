// (hardening copy) ADR-0102, spec §7: every console state change needs an admin session, a same-origin request, the session's CSRF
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


const get = (a: ReturnType<typeof webFixture>, cookie?: string, extra: Record<string, string> = {}) =>
  a.fetch(new Request("http://neo.test/", { headers: { ...(cookie ? { cookie } : {}), ...extra } }));

describe("page hardening", () => {
  test("every HTML page (login and console) refuses to be framed", async () => {
    const a = webFixture();
    const cookie = await a.login();
    for (const r of [await get(a), await get(a, cookie)]) {
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
    const off = await a.fetch(new Request("http://neo.test/offline.html"));
    expect(off.headers.get("x-frame-options")).toBe("DENY");
  });

  test("a bad percent-encoded cookie of the same name does not lock the operator out", async () => {
    const a = webFixture();
    const good = await a.login();
    expect((await get(a, `neo_session=%E0%A4%A; ${good}`)).status).toBe(200);
    expect((await get(a, `neo_session=%E0%A4%A`)).status).toBe(200); // login page, not a 500
    expect((await get(a, `neo_session=deadbeef.fake; ${good}`)).headers.get("content-type")).toContain("html");
    const page = await (await get(a, `neo_session=deadbeef.fake; ${good}`)).text();
    expect(page).toContain("neo-csrf");
    const post = await a.fetch(new Request("http://neo.test/select", { method: "POST", headers: consoleHeaders(`neo_session=%E0%A4%A; ${good}`, csrfOf(a.sessions, good)), body: JSON.stringify({ id: "x" }) }));
    expect(post.status).not.toBe(401);
    expect(post.status).not.toBe(500);
  });

  test("over https the cookie takes the __Host- prefix and is read back; plain http keeps the plain name", async () => {
    const a = webFixture();
    const data: Record<string, string> = { id: "555", auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(BOT).digest()).update(dcs).digest("hex");
    const r = await a.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`, { headers: { "x-forwarded-proto": "https" } }));
    const pair = r.headers.get("set-cookie")!.split(";")[0]!;
    expect(pair.startsWith("__Host-neo_session=")).toBe(true);
    expect(r.headers.get("set-cookie")).toContain("Secure");
    expect(r.headers.get("set-cookie")).not.toContain("Domain");
    expect((await get(a, pair, { "x-forwarded-proto": "https" })).headers.get("content-type")).toContain("html");
    expect(await (await get(a, pair)).text()).toContain("neo-csrf");
    expect((await a.login()).startsWith("neo_session=")).toBe(true);
  });

  test("a csrf refusal carries words in the page language, for an old bundle", async () => {
    const a = webFixture();
    const cookie = await a.login();
    const send = (extra: Record<string, string> = {}) => a.fetch(new Request("http://neo.test/select", { method: "POST", headers: { ...consoleHeaders(cookie, "wrong"), ...extra }, body: "{}" }));
    const en = await (await send()).json() as { error: string; text: string };
    expect(en.error).toBe("csrf");
    expect(en.text).toBe("Your console session changed. Open the page again.");
    const ar = await (await send({ cookie: `${cookie}; neo_lang=ar` })).json() as { text: string };
    expect(ar.text).not.toBe(en.text);
    expect(ar.text).toMatch(/[\u0600-\u06FF]/);
  });
});
