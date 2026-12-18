import { strict as assert } from "node:assert";
import test from "node:test";
import { Phone } from "../src/phone.ts";

const host = "https://neo.example";
const code = "r".repeat(24);
const token = "T".repeat(43);
const challenge = "C".repeat(43);
const stamp = "a".repeat(64);
const row = { id: "decision-1", question: "Which storage?", options: ["Local", "Remote"], stamp };
const project = { name: "api", health: "attention", revision: "e".repeat(40), queued: 2, passed: 8, failed: 1, clients: ["android", "ios"] };

const evidence = { target: "dev", result: "fail", verification: 12, checkedAt: 1_799_999_000_000,
  failedChecks: ["Currency rounding"], diff: { base: "b".repeat(40), files: 2, added: 18, removed: 4, binary: 0 } };

function rig() {
  let now = 1_800_000_000_000;
  const expiresAt = now + 900_000;
  let saved: string | null = null;
  const log: Array<{ path: string, body: unknown, bearer?: string }> = [];
  const api = {
    pair: { token, expiresAt },
    view: { v: 2, evidence, project, decisions: [row], expiresAt },
    challenge: { scope: "answer", stamp, id: row.id, option: 1, evidence, project: "api", revision: project.revision, question: row.question, answer: "Remote", failed: 1, expiresAt: now + 60_000, challenge },
    answer: { ok: true }, disconnect: { ok: true },
  };
  const sim = {
    api, log, expiresAt, status: 200, redirects: false, authenticated: true, failSave: false, authCount: 0,
    beforeRemoval: async () => {}, beforeSave: async () => {},
    saved: () => saved, advance: (ms: number) => { now += ms; },
    async authenticate() { sim.authCount++; return sim.authenticated; },
    async request(url: string, init: RequestInit) {
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      const path = url.split("/").pop()! as keyof typeof api;
      assert.equal(url, host + "/companion/" + path);
      assert.equal(init.method, path === "view" ? "GET" : "POST");
      const bearer = new Headers(init.headers).get("Authorization") ?? undefined;
      assert.equal(bearer, path === "pair" ? undefined : "Bearer " + token);
      log.push({ path, body: init.body && JSON.parse(String(init.body)), bearer });
      const status = sim.status;
      return { status, redirected: sim.redirects, url, headers: new Headers({"Content-Type": "application/json"}),
        text: async () => JSON.stringify(status === 200 ? api[path] : { error: "never expose this" }) };
    },
  };
  function create() {
    return new Phone({
      now: () => now, authenticate: () => sim.authenticate(),
      fetch: (url, init) => sim.request(url, init),
      store: { get: async () => saved, set: async s => { await sim.beforeSave(); if (sim.failSave) throw Error(token); saved = s; }, remove: async () => { await sim.beforeRemoval(); saved = null; } },
    });
  }
  const phone = create();
  return { sim, phone, create, start: async () => { await phone.resume(true); await phone.pair(host, code); } };
}

test("pair, read, review, verify device and revalidate, then submit the exact challenge once", async () => {
  const { sim, phone, start } = rig();
  await start();
  assert.deepEqual(sim.log[0], { path: "pair", body: { code }, bearer: undefined });
  assert.equal(phone.state().inbox?.project.name, project.name);
  assert.deepEqual(JSON.parse(sim.saved()!), { origin: host, token, expiresAt: sim.expiresAt });
  assert.equal(sim.log.length, 2);
  await phone.review(row, 1);
  assert.deepEqual(sim.log.at(-1)?.body, { id: row.id, stamp, option: 1 });
  assert.equal(phone.state().review?.answer, "Remote");
  const exposed = JSON.stringify(phone.state());
  for (const secret of [token, code, challenge]) assert(!exposed.includes(secret));
  await Promise.all([phone.confirm(), phone.confirm()]);
  assert.equal(sim.authCount, 1);
  assert.deepEqual(sim.log.map(r => r.path), ["pair", "view", "challenge", "view", "answer", "view"]);
  assert.deepEqual(sim.log.find(r => r.path === "answer")?.body, { challenge });
  assert.equal(phone.state().review, null);
  await phone.confirm();
  assert.equal(sim.log.length, 6);
  await phone.disconnect();
  assert.equal(sim.log.at(-1)?.path, "disconnect");
  assert.equal(sim.saved(), null);
  assert.equal(phone.state().paired, false);
});

test("a revoked, expired or malformed session erases the local credential and the inbox", async () => {
  for (const state of [401, 403, "expired"]) {
    const { sim, phone, start } = rig();
    await start();
    if (typeof state === "number") { sim.status = state; await phone.refresh(); }
    else { sim.advance(900_001); await phone.checkExpiry(); }
    assert.equal(sim.saved(), null);
    assert.equal(phone.state().paired, false);
    assert.equal(phone.state().inbox, null);
    assert(!JSON.stringify(phone.state()).includes("never expose"));
  }
});

test("offline is read-only, expires pending challenges and never queues answers", async () => {
  const { sim, phone, start } = rig();
  await start();
  await phone.review(row, 1);
  await phone.network(false);
  assert.equal(phone.state().inbox?.project.name, "api");
  assert.equal(phone.state().review, null);
  await phone.confirm();
  await phone.review(row, 1);
  assert.equal(sim.log.length, 3);
  await phone.network(true);
  await phone.confirm();
  assert.deepEqual(sim.log.map(r => r.path), ["pair","view","challenge","view"]);
  await phone.network(false);
  await phone.disconnect();
  assert.equal(sim.saved(), null);
  assert.equal(sim.log.length, 4);
});

test("malformed views and a mismatched or expired server challenge fail closed", async () => {
  for (const patch of [{ answer: "Local" }, { project: "other" }, { revision: "9".repeat(40) }, { question: "Approve release" }, { failed: 2 }, { expiresAt: 10 }, { challenge: "bad" }]) {
    const { sim, phone, start } = rig();
    await start();
    Object.assign(sim.api.challenge, patch);
    await phone.review(row, 1);
    assert.equal(phone.state().review, null);
    await phone.confirm();
    assert.equal(sim.authCount, 0);
    assert(!sim.log.some(r => r.path === "answer"));
  }
  for (const patch of [{v: 1}, {decisions:[{...row, kind:"release"}]}, {decisions:[{...row, stamp:""}]}, { decisions: [row,row] }]) {
    const { sim, phone, start } = rig();
    Object.assign(sim.api.view, patch);
    await start();
    assert.equal(phone.state().inbox, null);
  }
});

test("on a failed device check, expiry, offline transition, revision change or a desktop answer, never send", async () => {
  for (const change of ["auth", "expiry", "network", "revision", "answered", "stamp", "background"]) {
    const { sim, phone, start } = rig();
    await start();
    await phone.review(row, 1);
    sim.authenticate = async () => {
      if (change === "expiry") sim.advance(60_001);
      if (change === "network") await phone.network(false);
      if (change === "revision") sim.api.view.project = { ...project, revision: "d".repeat(40) };
      if (change === "answered") sim.api.view.decisions = [];
      if (change === "stamp") sim.api.view.decisions = [{ ...row, stamp: "b".repeat(64) }];
      if (change === "background") phone.suspend();
      return change !== "auth";
    };
    await phone.confirm();
    assert.equal(phone.state().review, null);
    assert(!sim.log.some(r => r.path === "answer"), change);
  }
});

test("late views are discarded after locking, resume always revalidates and a desktop race refuses reuse", async () => {
  const { sim, phone, start, create } = rig();
  await start();
  const pending = phone.refresh();
  phone.suspend();
  await pending;
  assert.equal(phone.state().inbox, null);
  const next = create();
  await next.resume(false);
  assert.equal(next.state().paired, true);
  assert.equal(next.state().inbox, null);
  await next.network(true);
  assert.equal(next.state().inbox?.project.name, "api");
  await next.review(row, 1);
  const request = sim.request;
  sim.request = async (url, init) => {
    if (url.endsWith("/answer")) sim.status = 409;
    return request(url, init);
  };
  await next.confirm();
  await next.confirm();
  assert.equal(next.state().notice, "stale");
  assert.equal(sim.log.filter(r => r.path === "answer").length, 1);
});

test("redirects, insecure origins, malformed codes and secure-store failures never open an inbox", async () => {
  const { sim, phone } = rig();
  await phone.resume(true);
  await phone.pair("http://insecure.example", code);
  await phone.pair(host, "bad");
  assert.equal(sim.log.length, 0);
  sim.redirects = true;
  await phone.pair(host, code);
  assert.equal(sim.saved(), null);
  sim.redirects = false;
  sim.failSave = true;
  await phone.pair(host, code);
  assert.equal(phone.state().paired, false);
  assert.equal(phone.state().inbox, null);
  assert(!JSON.stringify(phone.state()).includes(token));
});

test("losing the network during secure storage restore preserves the session but permits no work until refresh", async () => {
  const { start, phone, create, sim } = rig();
  await start();
  phone.suspend();
  const next = create();
  const restoring = next.resume(true);
  await next.network(false);
  await restoring;
  assert.equal(next.state().paired, true);
  assert.equal(next.state().inbox, null);
  assert.equal(sim.log.length, 2);
  await next.network(true);
  assert.equal(next.state().inbox?.project.name, project.name);
});


test("a challenge binds scope, option, stamp and every evidence field, even when counts match", async () => {
  for (const patch of [{ scope: "deploy" }, { option: 0 }, { id: "other" }, { stamp: "b".repeat(64) },
    { evidence: { ...evidence, target: "production" } }, { evidence: { ...evidence, verification: 13 } },
    { evidence: { ...evidence, failedChecks: ["New title"] } },
    { evidence: { ...evidence, diff: { ...evidence.diff, added: 20 } } }]) {
    const { sim, start, phone } = rig();
    await start();
    Object.assign(sim.api.challenge, patch);
    await phone.review(row, 1);
    assert.equal(phone.state().review, null);
    assert.equal(phone.state().notice, "stale");
    assert.equal(sim.authCount, 0);
    assert(!sim.log.some(r => r.path === "answer"));
  }
});

test("private fields, untrusted failures and inconsistent proof cannot open the inbox", async () => {
  for (const patch of [{ target: "prod" }, { action: "run" }, { verification: -1 }, { result: "ok" },
    { failedChecks: ["one", "two"] }, { failedChecks: ["/secrets"] }, { failedChecks: ["unsafe\u2066"] },
    { diff: { ...evidence.diff, path: "private" } }, { diff: { ...evidence.diff, binary: 3 } },
    { diff: { ...evidence.diff, added: -2 } }]) {
    const { sim, start, phone } = rig();
    sim.api.view.evidence = { ...evidence, ...patch };
    await start();
    assert.equal(phone.state().inbox, null);
    assert.equal(phone.state().notice, "unavailable");
  }
});

test("a changed check after device authentication prevents the answer even if a server repeats the prior stamp", async () => {
  const { sim, start, phone } = rig();
  await start();
  await phone.review(row, 1);
  assert.deepEqual(phone.state().review?.evidence, evidence);
  sim.api.view.evidence = { ...evidence, failedChecks: ["Replaced check"] };
  await phone.confirm();
  assert.equal(phone.state().notice, "stale");
  assert(!sim.log.some(r => r.path === "answer"));
});

test("disconnect clears the phone even if connectivity or focus is lost during remote revocation", async () => {
  for (const transition of ["offline", "background"]) {
    const { sim, phone, start } = rig();
    await start();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const request = sim.request;
    sim.request = async (url, init) => {
      if (url.endsWith("/disconnect")) {
        started.resolve();
        await finish.promise;
      }
      return request(url, init);
    };
    const pending = phone.disconnect();
    await started.promise;
    if (transition === "offline") await phone.network(false);
    else phone.suspend();
    finish.resolve();
    await pending;
    assert.equal(sim.saved() === null, true);
    assert.equal(phone.state().paired, false);
    assert.equal(phone.state().inbox, null);
    await phone.resume(true);
    assert.equal(phone.state().paired, false);
    assert.equal(sim.log.filter(r => r.path === "view").length, 1);
  }
});

test("returning to the foreground waits for credential removal before attempting a restore", async () => {
  const { sim, start, phone } = rig();
  await start();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  sim.beforeRemoval = async () => { started.resolve(); await finish.promise; };
  const disconnect = phone.disconnect();
  await started.promise;
  phone.suspend();
  const resume = phone.resume(true);
  finish.resolve();
  await Promise.all([disconnect, resume]);
  assert.equal(phone.state().paired, false);
  assert.equal(phone.state().inbox, null);
  assert.equal(phone.state().busy, false);
  assert.equal(sim.log.filter(r => r.path === "view").length, 1);
});

test("returning during pairing waits for the saved credential and loads the inbox once", async () => {
  const { sim, phone } = rig();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  sim.beforeSave = async () => { started.resolve(); await finish.promise; };
  await phone.resume(true);
  const pairing = phone.pair(host, code);
  await started.promise;
  phone.suspend();
  const resumed = phone.resume(true);
  finish.resolve();
  await Promise.all([pairing, resumed]);
  assert.equal(phone.state().paired, true);
  assert.equal(phone.state().fresh, true);
  assert.deepEqual(sim.log.map(r => r.path), ["pair", "view"]);
});

test("secure deletion failure still requests revocation and prevents restoring the old token", async () => {
  const { sim, start, phone } = rig();
  await start();
  sim.beforeRemoval = async () => { throw Error("storage"); };
  await phone.disconnect();
  assert.equal(phone.state().notice, "storage");
  assert.equal(sim.log.at(-1)?.path, "disconnect");
  phone.suspend();
  await phone.resume(true);
  assert.equal(phone.state().paired, false);
  assert.equal(phone.state().notice, "storage");
  assert.equal(sim.log.at(-1)?.path, "disconnect");
});

test("an ambiguous answer response requires a fresh view and never resends", async () => {
  for (const failure of ["server", "redirect", "malformed", "network"]) {
    const { sim, phone, start } = rig();
    await start();
    await phone.review(row, 1);
    const request = sim.request;
    sim.request = async (url, init) => {
      const response = await request(url, init);
      if (!url.endsWith("/answer")) return response;
      if (failure === "network") throw Error("offline");
      if (failure === "malformed") return { ...response, text: async () => "not JSON" };
      return { ...response, status: failure === "server" ? 503 : 200, redirected: failure === "redirect" };
    };
    await phone.confirm();
    assert.equal(phone.state().notice, "unknownResult", failure);
    assert.equal(phone.state().fresh, false);
    await phone.review(row, 1);
    await phone.confirm();
    assert.equal(sim.log.filter(r => r.path === "answer").length, 1);
    assert.equal(sim.log.filter(r => r.path === "challenge").length, 1);
  }
});

test("a confirmed answer remains confirmed when the next inbox refresh fails", async () => {
  for (const status of [503, 401]) {
    const { sim, phone, start } = rig();
    await start();
    await phone.review(row, 1);
    const request = sim.request;
    sim.request = async (url, init) => {
      const response = await request(url, init);
      if (url.endsWith("/answer")) sim.status = status;
      return response;
    };
    await phone.confirm();
    assert.equal(phone.state().notice, status === 401 ? "expired" : "sentRefreshFailed");
    assert.equal(phone.state().paired, status !== 401);
    assert.equal(phone.state().inbox, null);
    assert.equal(phone.state().fresh, false);
    sim.status = 200;
    await phone.refresh();
    assert.equal(phone.state().fresh, status !== 401);
    assert.equal(sim.log.filter(r => r.path === "answer").length, 1);
  }
});

test("failed reconnection cannot erase an unanswered delivery question or replay a write", async () => {
  for (const acknowledged of [false, true]) {
    const { sim, phone, start } = rig();
    await start();
    await phone.review(row, 1);
    const request = sim.request;
    let sent = false;
    sim.request = async (url, init) => {
      const response = await request(url, init);
      if (url.endsWith("/answer")) sent = true;
      if (sent && (!acknowledged || url.endsWith("/view"))) {
        await phone.network(false);
        sim.request = request;
      }
      return response;
    };
    await phone.confirm();
    const expected = acknowledged ? "sentRefreshFailed" : "unknownResult";
    assert.equal(phone.state().notice, expected);
    sim.status = 503;
    await phone.network(true);
    assert.equal(phone.state().notice, expected);
    assert.equal(phone.state().fresh, false);
    await phone.network(false);
    assert.equal(phone.state().notice, expected);
    sim.status = 200;
    await phone.network(true);
    assert.equal(phone.state().fresh, true);
    assert.equal(phone.state().notice, acknowledged ? "sent" : "unknownResult");
    await phone.confirm();
    await phone.refresh();
    assert.equal(phone.state().notice, null);
    assert.equal(sim.log.filter(r => r.path === "answer").length, 1);
  }
});
