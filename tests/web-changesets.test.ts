// W6 T19 (spec §10.3): the console's change-set, catalogue and compatibility routes. Admin session only, the CSRF fence on every
// POST, the hash checked on the server, and the taps ride the runner, answerCatalog and the decision answer path.
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { createWebApp } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { raiseEngineDecision, registerEngineHandler, type EngineCard } from "../src/engine/engine-decisions";
import { approvalRef } from "../src/engine/changeset-runner";
import type { CsFacts } from "../src/engine/changeset-text";
import type { ChangesetPlan } from "../src/engine/changeset-types";
import type { CatalogEntry } from "../src/engine/catalog";
import type { ChangesetsWeb } from "../src/frontends/web-changesets";
import { csrfOf } from "./helpers/console-headers";

const TOKEN = "123456:TEST";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const entry = (name: string, type: CatalogEntry["type"], o: Partial<CatalogEntry> = {}): CatalogEntry =>
  ({ v: 1, name, type, lifecycle: "production", provides: [], consumes: [], dependsOn: [], ...o });
const API = { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } as const;
const accepted: AcceptedCatalog[] = [
  { project: "shop", folder: "/w/shop", hash: HASH_A, acceptedAt: 1, entry: entry("shop", "service", { provides: [API] }) },
  { project: "shop-web", folder: "/w/web", hash: HASH_B, acceptedAt: 1, entry: entry("shop-web", "website", { consumes: ["shop-api"] }) },
];
const plan = (): ChangesetPlan => ({ v: 1, title: "price to amount", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["dev"], legs: [], catalog: {}, policies: {} });
const factsOf = (id: number, planHash: string, state: CsFacts["state"] = "proposed"): CsFacts => ({
  id, title: "price to amount", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["dev"], state, planHash,
  legs: [{ key: "provider", seq: 1, project: "shop", role: "provider", state: "held", live: [{ env: "dev", state: "unknown" }] }],
});

function rig(o: { graph?: boolean; compat?: boolean } = {}) {
  const ledger: Ledger = openLedger(":memory:");
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: TOKEN };
  const cancelled: Array<[number, string]> = [];
  const checks: Array<[string, string | undefined, string]> = [];
  const ins = ledger.insertChangeset(
    { title: "price to amount", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["dev"], plan: plan(), planHash: HASH_A, proposedBy: "company" },
    [{ key: "provider", seq: 1, project: "shop", folder: "/w/shop", role: "provider", after: [] }], 100,
  );
  const id = "id" in ins ? ins.id : ins.existing;
  const cs: ChangesetsWeb = {
    runner: {
      status: (want) => {
        const row = ledger.changesetById(id)!;
        const f = factsOf(id, row.planHash, row.state);
        return want === undefined ? { list: [f] } : want === id ? { list: [f], sheet: f, legs: ledger.legsOf(id) } : { list: [] };
      },
      cancel: (n, by) => { cancelled.push([n, by]); return { ok: true, text: "cancelled" }; },
    },
    ...(o.graph === false ? {} : { graph: () => buildGraph(accepted, { projectExists: () => true }) }),
    ...(o.compat === false ? {} : { compat: { check: async (api, env, by) => { checks.push([api, env, by]); return { text: "ok" }; } } }),
  };
  const admin = openAdminStore(":memory:");
  const sessions = createSessionStore({ secret: "s", ttlSec: 100000 });
  const app = createWebApp({
    engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: TOKEN, botUsername: "neo_bot", sessions, admin, now: () => 1000,
    changesets: cs,
  });
  let cookie: string | undefined;
  let cookieName = "";
  const login = async (): Promise<string> => {
    const data: Record<string, string> = { id: "555", auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update(dcs).digest("hex");
    const r = await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`));
    const c = r.headers.get("set-cookie")!.split(";")[0]!;
    cookieName = c.split("=")[0]!;
    return c;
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
  return { ledger, id, cancelled, checks, fetch, post, admin, sessions, get cookieName() { return cookieName; } };
}

const seedCatalog = (ledger: Ledger): void => {
  ledger.saveCatalogVersion({ project: "shop", hash: HASH_A, folder: "/w/shop", entry: entry("shop", "service", { provides: [API] }), branch: "main", sourceSha: "s1", seenAt: 1 });
  ledger.acceptCatalog("shop", HASH_A, "t", 2);
  ledger.saveCatalogVersion({ project: "shop", hash: HASH_B, folder: "/w/shop", entry: entry("shop", "service", { provides: [API], consumes: ["pay-api"] }), branch: "main", sourceSha: "s2", seenAt: 3 });
};

test("every route needs the session: no cookie is 401", async () => {
  const w = rig();
  for (const p of ["/api/changesets?state=open", `/api/changesets/${w.id}`, "/api/catalog", "/api/catalog/shop", "/api/compat?api=shop-api"]) {
    expect((await w.fetch(p, { session: false })).status, p).toBe(401);
  }
  expect((await w.post(`/api/changesets/${w.id}/cancel`, {}, { session: false })).status).toBe(401);
  expect((await w.post("/api/catalog/accept", { project: "shop", hash: HASH_B }, { session: false })).status).toBe(401);
});

test("a valid session of a user who is not the admin is refused (403) on every route and changes nothing", async () => {
  const w = rig();
  await w.fetch("/api/changesets?state=open"); // the login claims the admin seat for 555
  const other = `${w.cookieName}=${encodeURIComponent(w.sessions.issue(999, 1000))}`;
  const get = (p: string) => w.fetch(p, { session: false, headers: { cookie: other } });
  for (const p of ["/api/changesets?state=open", `/api/changesets/${w.id}`, "/api/catalog", "/api/catalog/shop", "/api/compat?api=shop-api"]) expect((await get(p)).status, p).toBe(403);
  seedCatalog(w.ledger);
  const post = (p: string, body: unknown) => w.fetch(p, { method: "POST", session: false, body: JSON.stringify(body), headers: { cookie: other, "content-type": "application/json" } });
  expect((await post(`/api/changesets/${w.id}/cancel`, {})).status).toBe(403);
  expect((await post("/api/catalog/accept", { project: "shop", hash: HASH_B })).status).toBe(403);
  expect((await post("/api/compat/check", { api: "shop-api" })).status).toBe(403);
  expect(w.cancelled).toEqual([]);
  expect(w.checks).toEqual([]);
  expect(w.ledger.catalogVersions("shop")[0]!.acceptedAt).toBeUndefined();
});

test("a cross-site POST is refused and nothing happens", async () => {
  const w = rig();
  const r = await w.post(`/api/changesets/${w.id}/cancel`, {}, { headers: { "sec-fetch-site": "cross-site" } });
  expect(r.status).toBe(403);
  expect(w.cancelled).toEqual([]);
  seedCatalog(w.ledger);
  const c = await w.post("/api/catalog/accept", { project: "shop", hash: HASH_B }, { headers: { "sec-fetch-site": "cross-site" } });
  expect(c.status).toBe(403);
  expect(w.ledger.catalogVersions("shop")[0]!.acceptedAt).toBeUndefined();
});

test("GET /api/changesets?state=open lists the open change-sets with the card; any other state is refused", async () => {
  const w = rig();
  const r = await w.fetch("/api/changesets?state=open");
  expect(r.status).toBe(200);
  const d = await r.json() as any;
  expect(d.items).toHaveLength(1);
  expect(d.items[0]).toMatchObject({ id: w.id, state: "proposed", provider: "shop", total: 1 });
  expect(d.items[0].card.hash).toBe(HASH_A.slice(0, 12));
  expect(d.items[0].card.buttons.map((b: any) => b.action)).toEqual(["approve", "reject"]);
  expect((await w.fetch("/api/changesets")).status).toBe(400);
  expect((await w.fetch("/api/changesets?state=all")).status).toBe(400);
});

test("GET /api/changesets/:id returns the sheet with the steps and the matrix of its APIs; bad ids are 404", async () => {
  const w = rig();
  w.ledger.cellPut({ consumer: "shop-web", consumerSha: "9f8e7d6aaaa", api: "shop-api", contractHash: "c", env: "dev", policyHash: "p", provider: "shop", providerSha: "x", result: "pass", at: 5 });
  const d = await (await w.fetch(`/api/changesets/${w.id}`)).json() as any;
  expect(d.ok).toBe(true);
  expect(d.steps[0]).toMatchObject({ key: "provider", seq: 1, project: "shop", role: "provider", state: "held" });
  expect(d.matrices).toHaveLength(1);
  expect(d.matrices[0].rows[0]).toMatchObject({ consumer: "shop-web" });
  expect(d.matrices[0].rows[0].cells.find((c: any) => c.env === "dev")).toMatchObject({ result: "pass", sha: "9f8e7d6aaaa" });
  expect(d.matrices[0].rows[0].cells.find((c: any) => c.env === "prod")).toEqual({ env: "prod", result: "not_checked" });
  expect((await w.fetch("/api/changesets/9999")).status).toBe(404);
  expect((await w.fetch("/api/changesets/abc")).status).toBe(404);
  expect((await w.fetch("/api/changesets/0")).status).toBe(404);
});

test("cancel goes through the runner with the web identity", async () => {
  const w = rig();
  const r = await w.post(`/api/changesets/${w.id}/cancel`, {});
  expect(r.status).toBe(200);
  expect(w.cancelled).toEqual([[w.id, "web:555"]]);
});

test("the Approve tap answers the open approval card through the decision path; a stale hash is 409 and nothing is answered", async () => {
  const w = rig();
  const answers: string[] = [];
  registerEngineHandler("changeset", async (ref, a) => { answers.push(`${ref}|${"optionId" in a ? a.optionId : "typed"}`); return ""; });
  const row = w.ledger.changesetById(w.id)!;
  const card: EngineCard = {
    kind: "changeset", ref: approvalRef(row), titleKey: "cs.card.title", contextKey: "cs.card.context",
    facts: { id: w.id, title: "price", kind: "breaking", provider: "shop" },
    options: [
      { id: "approve", labelKey: "cs.card.button.approve", explanationKey: "cs.card.explain.approve" },
      { id: "reject", labelKey: "cs.card.button.reject", explanationKey: "cs.card.explain.reject" },
    ],
    recommended: { id: "approve", reasonKey: "cs.card.reason.approve" },
    expand: () => ({ lines: "plan" }),
  };
  await raiseEngineDecision({ ledger: w.ledger, chatId: 7, raise: (p) => raiseOperatorDecision({ ledger: w.ledger }, p) }, card);
  for (const hash of ["0".repeat(12), HASH_A.slice(0, 8)]) expect((await w.post(`/api/changesets/${w.id}/answer`, { action: "approve", hash })).status, hash).toBe(409);
  expect((await w.post(`/api/changesets/${w.id}/answer`, { action: "explode", hash: HASH_A.slice(0, 12) })).status).toBe(400);
  expect((await w.post(`/api/changesets/9999/answer`, { action: "approve", hash: HASH_A.slice(0, 12) })).status).toBe(404);
  expect(answers).toEqual([]);
  // Without the engine wiring on the channel the decision path may only mark it answered; what matters here is that the
  // route found the card and picked the right option. A second tap on an answered card is refused.
  const decId = w.ledger.listOpenDecisions()[0]!.id;
  const ok = await w.post(`/api/changesets/${w.id}/answer`, { action: "reject", hash: HASH_A.slice(0, 12) });
  expect(ok.status).toBe(200);
  expect(w.ledger.listOpenDecisions().length).toBe(0);
  expect(w.ledger.decisionById(decId)?.answer).toBe("Reject"); // option 2 of the card: the picks index maps to the "reject" id
});

test("an answer with no open card is 409", async () => {
  const w = rig();
  const r = await w.post(`/api/changesets/${w.id}/answer`, { action: "approve", hash: HASH_A.slice(0, 12) });
  expect(r.status).toBe(409);
});

test("catalogue: the list shows accepted projects with the waiting hash; the block shows the diff lines", async () => {
  const w = rig();
  seedCatalog(w.ledger);
  const list = await (await w.fetch("/api/catalog")).json() as any;
  expect(list.projects).toEqual([{ project: "shop", type: "service", lifecycle: "production", hash: HASH_A, waiting: HASH_B }]);
  const d = await (await w.fetch("/api/catalog/shop")).json() as any;
  expect(d.accepted).toMatchObject({ hash: HASH_A, type: "service", provides: [{ name: "shop-api", contract: "openapi.yaml" }] });
  expect(d.accepted.blast.direct).toEqual(["shop-web"]);
  expect(d.waiting.hash).toBe(HASH_B);
  expect(d.waiting.lines.join(" ")).toContain("pay-api");
  expect((await w.fetch("/api/catalog/nobody")).status).toBe(404);
  expect((await w.fetch("/api/catalog/..%2Fx")).status).toBe(400);
});

test("catalogue Accept and Reject use answerCatalog; a stale or malformed hash never changes anything", async () => {
  const w = rig();
  seedCatalog(w.ledger);
  for (const body of [{ project: "shop", hash: HASH_A }, { project: "shop", hash: "xyz" }, { project: "../x", hash: HASH_B }, { hash: HASH_B }]) {
    expect((await w.post("/api/catalog/accept", body)).status).toBeGreaterThanOrEqual(400);
  }
  expect(w.ledger.catalogVersions("shop")[0]!.acceptedAt).toBeUndefined();
  const ok = await w.post("/api/catalog/accept", { project: "shop", hash: HASH_B });
  expect(ok.status).toBe(200);
  const v = w.ledger.catalogVersions("shop")[0]!;
  expect(v.acceptedBy).toBe("web:555");
  const again = await w.post("/api/catalog/reject", { project: "shop", hash: HASH_B });
  expect(again.status).toBe(409);
});

test("catalogue Reject records the web identity", async () => {
  const w = rig();
  seedCatalog(w.ledger);
  expect((await w.post("/api/catalog/reject", { project: "shop", hash: HASH_B.slice(0, 12) })).status).toBe(200);
  expect(w.ledger.catalogVersions("shop")[0]!.rejectedBy).toBe("web:555");
});

test("compat: GET returns the matrix; check starts the run in the background with the web identity", async () => {
  const w = rig();
  const m = await (await w.fetch("/api/compat?api=shop-api")).json() as any;
  expect(m).toMatchObject({ ok: true, api: "shop-api", provider: "shop" });
  expect(m.rows).toHaveLength(1);
  expect((await w.fetch("/api/compat?api=shop-api&env=nowhere")).status).toBe(400);
  expect((await w.fetch("/api/compat?api=nobody")).status).toBe(404);
  const c = await w.post("/api/compat/check", { api: "shop-api", env: "prod" });
  expect(c.status).toBe(202);
  await Bun.sleep(5);
  expect(w.checks).toEqual([["shop-api", "prod", "web:555"]]);
  expect((await w.post("/api/compat/check", { api: "shop-api", env: "nowhere" })).status).toBe(400);
  expect((await w.post("/api/compat/check", { api: "nobody" })).status).toBe(404);
});

test("without the wiring the routes answer 503; without a graph the catalogue and matrix do", async () => {
  const w = rig({ graph: false, compat: false });
  expect((await w.fetch("/api/catalog")).status).toBe(503);
  expect((await w.fetch("/api/catalog/shop")).status).toBe(503);
  expect((await w.fetch("/api/compat?api=shop-api")).status).toBe(503);
  expect((await w.post("/api/compat/check", { api: "shop-api" })).status).toBe(503);
});
