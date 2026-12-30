import { expect, test } from "bun:test";
import { createCompanion } from "../src/engine/companion";
import { createCardActions } from "../src/engine/card-actions";
import { openLedger } from "../src/engine/ledger";
import { createEscalationDesk } from "../src/engine/escalation";
import { createRegistry } from "../src/engine/registry";
import { createSessionStore } from "../src/engine/web-session";
import type { MobileProject } from "../contracts/ui";

function fixture(ttlSec = 3600) {
  let clock = 2_000_000, active = true;
  const now = () => clock;
  const sessions = createSessionStore({ secret: crypto.randomUUID(), ttlSec });
  const cookie = sessions.issue(27, clock / 1000);
  const ledger = openLedger(":memory:");
  const desk = createEscalationDesk({ ledger, announce() {}, consoleLive: () => true });
  const cards = createCardActions({ ledger, desk, registry: createRegistry(), answers: { worker: "subscription" }, now });
  const project: MobileProject = { name: "P01", revision: "a".repeat(40), health: "attention", failed: 1, passed: 5, queued: 2, clients: ["web"] };
  const source = { project: "P01", kind: "decision" as const, orderId: "own", question: "Pick a layout", options: ["List", "Grid"] };
  ledger.recordOrder({ id: "own", task: "task", folder: "/tmp/P01", source: "neo", createdAt: 1, chatId: 1 });
  ledger.recordOutcome("own", "done", "fixture", clock - 1);
  ledger.setOrderEnd("own", { verdict: "failed", headSha: project.revision });
  const id = ledger.openDecision(source, clock);
  const other = ledger.openDecision({ ...source, project: "P02", question: "private" }, clock);
  for (const extra of [{ kind: "alert" as const }, { folder: "/tmp/P01" }, { orderId: undefined }, { tainted: true },
    { orderId: "not-a-real-order" }, { options: ["one"] }]) ledger.openDecision({ ...source, question: "sensitive", ...extra }, clock);
  const deps = { ledger, cards, admin: { isAdmin: (id: number) => active && id === 27 }, sessions, now,
    projects: () => [{ folder: "/tmp/P01", ...project, decisions: ledger.listOpenDecisions(), secret: "private" }, { folder: "/tmp/P02", ...project, name: "P02", decisions: [] }] };
  const api = createCompanion(deps);
  function req(path: string, body?: unknown, token?: string, extras = {}) {
    return new Request("https://neo.invalid" + path, { method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...extras },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const admin = (op: string, body: unknown, csrf = sessions.csrf(cookie)) =>
    api.admin(req("/api/companion/" + op, body, undefined, { "x-neo-csrf": csrf }), 27, cookie);
  const send = (op: string, token?: string, body?: unknown) => api.device(req("/companion/" + op, body, token));
  const unpack = async (r: Response) => { expect(r.status).toBe(200); expect(r.headers.get("cache-control")).toContain("no-store"); return await r.json() as any; };
  const code = async () => (await unpack(await admin("code", { project: "P01" }))).code;
  const pair = async () => (await unpack(await send("pair", undefined, { code: await code() }))).token;
  const view = async (t: string) => unpack(await send("view", t));
  async function challenge(token: string) {
    const { id, stamp } = (await view(token)).decisions[0];
    return unpack(await send("challenge", token, { id, stamp, option: 0 }));
  }
  return { api, deps, ledger, project, id, other, req, admin, send, code, pair, view, challenge,
    advance: (ms: number) => { clock += ms; }, disable: () => { active = false; } };
}

test("one project, one code, one ordinary answer through the existing claim", async () => {
  const f = fixture();
  const code = await f.code();
  expect(code).toHaveLength(24);
  const results = await Promise.all([1,2].map(() => f.send("pair", undefined, { code })));
  expect(results.map(r => r.status).sort()).toEqual([200,401]);
  const { token } = await results.find(r => r.ok)!.json() as any;
  const view = await f.view(token);
  expect(view.project).toEqual(f.project);
  expect(view.v).toBe(2);
  expect(view.evidence).toEqual({ target: "dev", result: "unavailable", failedChecks: [] });
  expect(view.decisions).toHaveLength(1);
  expect(JSON.stringify(view)).not.toMatch(/P02|private|sensitive|tmp|own/);
  const c = await f.challenge(token);
  expect(c).toMatchObject({ answer: "List", failed: 1, revision: f.project.revision, project: "P01" });
  const reply = () => f.send("answer", token, { challenge: c.challenge });
  expect((await Promise.all([reply(), reply()])).map(r => r.status).sort()).toEqual([200,409]);
  expect(f.ledger.decisionById(f.id)).toMatchObject({ answer: "List", answeredBy: 27 });
  expect(f.ledger.decisionById(f.other)?.status).toBe("open");
  expect((await f.view(token)).decisions).toEqual([]);
  const audit = f.ledger.listEvents({kind: "companion", limit:1})[0]!.data;
  expect(audit).toMatchObject({ event:"answered", scope:"answer", decisionHash:expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(audit)).not.toContain(c.challenge);
  expect(JSON.stringify(audit)).not.toContain(token);
  expect(JSON.stringify(audit)).not.toContain("List");
});

test("an approval cannot survive stale evidence, expiry, revocation, restart or a second surface", async () => {
  for (const reason of ["revision", "checks", "expire", "admin", "revoke", "logout", "disconnect", "answered", "restart"]) {
    const f = fixture(reason === "logout" ? 12 : 3600);
    const token = await f.pair();
    const { challenge } = await f.challenge(token);
    if (reason === "revision") f.project.revision = "b".repeat(40);
    if (reason === "checks") f.project.failed++;
    if (reason === "expire") f.advance(60_000);
    if (reason === "logout") f.advance(12_000);
    if (reason === "admin") f.disable();
    if (reason === "revoke") expect((await f.admin("revoke", {})).ok).toBe(true);
    if (reason === "disconnect") expect((await f.send("disconnect", token, {})).ok).toBe(true);
    if (reason === "answered") f.ledger.claimDecision(f.id, "Grid", { via: "telegram", operatorId: 27 });
    const api = reason === "restart" ? createCompanion(f.deps) : f.api;
    const res = await api.device(f.req("/companion/answer", { challenge }, token));
    expect([401,409]).toContain(res.status);
    expect(f.ledger.decisionById(f.id)?.answer).not.toBe("List");
  }
});

test("device grants cannot reach other projects, arbitrary actions or web endpoints", async () => {
  const f = fixture();
  expect((await f.admin("code", { project: "P01" }, "wrong")).status).toBe(403);
  expect((await f.admin("code", { project: "P03" })).status).toBe(404);
  const c = await f.code();
  f.advance(90_000);
  expect((await f.send("pair", undefined, { code: c })).status).toBe(401);
  const token = await f.pair();
  const first = (await f.view(token)).decisions[0];
  for (const data of [{ id: f.other }, { option: -1 }, { option: 2 }, { option: 0.5 }, { stamp: "forged" }, { action: "deploy" }]) {
    expect((await f.send("challenge", token, { id: f.id, stamp: first.stamp, option: 0, ...data })).ok).toBe(false);
  }
  expect((await f.send("answer", token, { challenge: "x".repeat(4100) })).status).toBe(413);
  expect((await f.send("view?token=" + token, token)).ok).toBe(false);
  expect((await f.api.device(f.req("/companion/view", undefined, token, {origin:"https://external.invalid"}))).ok).toBe(false);
  expect((await f.send("publish", token, {})).ok).toBe(false);
  const { challenge } = await f.challenge(token);
  expect((await f.send("answer", await f.pair(), { challenge })).ok).toBe(false);
  f.advance(900_000);
  expect((await f.send("view", token)).status).toBe(401);
});

test("hidden questions and answers with credentials, control text or duplicate options are excluded", async () => {
  const f = fixture();
  for (const options of [["List", "List"], ["Left", "\u2066Right"], ["Yes", "password=" + crypto.randomUUID()]]) {
    f.ledger.openDecision({ kind: "decision", question: "Should I save this?", project: "P01", orderId: "own", options });
  }
  expect((await f.view(await f.pair())).decisions).toHaveLength(1);
});

test("web CSRF, project boundaries and operator revocation also apply at the HTTP boundary", async () => {
  const { workspaceFixture, revision } = await import("./workspace-fixture");
  const f = workspaceFixture("en", true, true);
  const disabled = workspaceFixture("en", false, false);
  try {
    const op = (name: string, body: object, csrf = f.deps.sessions.csrf(f.token)) =>
      f.app.fetch(new Request("https://console.invalid/api/companion/" + name, { method: "POST",
        headers: { "content-type": "application/json", "x-neo-csrf": csrf, cookie: "neo_session=" + f.token }, body: JSON.stringify(body) }));
    const device = (path: string, token?: string, payload?: object) => f.app.fetch(new Request("https://console.invalid/companion/" + path,
      { method: payload ? "POST" : "GET", body: payload && JSON.stringify(payload),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) } }));
    expect((await disabled.request("/companion/view")).status).toBe(404);
    expect((await op("code", { project: "shop-api" }, "")).status).toBe(403);
    const { code } = await (await op("code", { project: "shop-api" })).json() as any;
    const { token } = await (await device("pair", undefined, { code })).json() as any;
    const view = await (await device("view", token)).json() as any;
    expect(view.project).toMatchObject({ name: "shop-api", failed: 1, revision: revision("shop-api") });
    expect(view.evidence).toMatchObject({ target: "dev", result: "fail", failedChecks: ["Legacy price field"] });
    expect(view.decisions).toEqual([]); // this answer would otherwise resume a worker
    expect(JSON.stringify(view)).not.toMatch(/private raw|neo-workspace-|market-api/);
    expect((await f.app.fetch(new Request("https://console.invalid/api/workspace", { headers: {authorization: "Bearer " + token} }))).status).toBe(401);
    const question = f.ledger.openDecision({ kind: "decision", project: "shop-api", orderId: "shop-api",
      question: "How should results appear?", options: ["List", "Grid"] });
    const { decisions } = await (await device("view", token)).json() as any;
    expect(decisions).toHaveLength(1);
    const { challenge } = await (await device("challenge", token, { id: question, stamp: decisions[0].stamp, option: 1 })).json() as any;
    f.deps.companionReadOnly = true;
    expect((await device("answer", token, { challenge })).status).toBe(403);
    expect((await (await device("view", token)).json() as any).decisions).toEqual([]);
    f.deps.companionReadOnly = false;
    expect((await device("answer", token, { challenge })).status).toBe(409);
    const next = await (await device("challenge", token, { id: question, stamp: decisions[0].stamp, option: 1 })).json() as any;
    expect((await device("answer", token, { challenge: next.challenge })).status).toBe(200);
    expect(f.ledger.decisionById(question)?.answer).toBe("Grid");
    expect((await op("revoke", {})).status).toBe(200);
    expect((await device("view", token)).status).toBe(401);
  } finally { f.stop(); disabled.stop(); }
});

test("read-only mode hides choices, blocks existing challenges and still permits disconnect", async () => {
  const f = fixture();
  const token = await f.pair(), { id, stamp } = (await f.view(token)).decisions[0];
  const { challenge } = await f.challenge(token);
  Object.assign(f.deps, { readOnly: () => true });
  expect((await f.view(token)).decisions).toEqual([]);
  expect((await f.send("answer", token, { challenge })).status).toBe(403);
  expect((await f.send("challenge", token, { id, stamp, option: 0 })).status).toBe(403);
  expect(f.ledger.decisionById(id)?.status).toBe("open");
  expect((await f.send("disconnect", token, {})).status).toBe(200);
});

test("a grant never transfers to a different checkout with the same name", async () => {
  const f = fixture();
  const token = await f.pair();
  const { challenge } = await f.challenge(token);
  const pending = await f.code();
  Object.assign(f.project, { folder: "/other/P01" });
  expect((await f.send("view", token)).ok).toBe(false);
  expect((await f.send("answer", token, { challenge })).ok).toBe(false);
  expect((await f.send("pair", undefined, { code: pending })).ok).toBe(false);
  expect(f.ledger.decisionById(f.id)?.status).toBe("open");
});

test("a different order or missing checkout head cannot obtain an answer challenge", async () => {
  const f = fixture();
  const token = await f.pair();
  const { challenge } = await f.challenge(token);
  f.ledger.setOrderEnd("own", { verdict:"stale", headSha:"f".repeat(40) });
  expect((await f.view(token)).decisions).toHaveLength(0);
  expect((await f.send("answer", token, { challenge })).status).toBe(409);
  delete f.project.revision;
  expect((await f.view(token)).decisions).toHaveLength(0);
});

test("only projected check names and exact ledger-bound diff counts survive revalidation", async () => {
  const f = fixture();
  const base = "b".repeat(40);
  const record = {
    project:"P01", orderId:"own", folder:"/tmp/P01", baseSha:base, headSha:f.project.revision!,
    workKind:"feature" as const, trigger:"settle" as const, required:[], result:"fail" as const,
    reason:"internal", envId:"dev", findings:[], startedAt:100, endedAt:500,
    evidence: [
      ...["Legacy totals", "password=" + crypto.randomUUID(), "/private/checkout.ts", "hint\u2066", "https://example.invalid"].map(name => ({
        kind:"check" as const, source:"engine" as const, name, ok:false, excerpt:"internal" })),
      { kind:"check" as const, source:"engine" as const, name:"private test", ok:false, private:true as const },
    ],
  };
  const id=f.ledger.recordVerification(record);
  f.ledger.setOrderEnd("own", { verdict: "failed", headSha:f.project.revision, verificationId:id });
  Object.assign(f.project, { verification:{id}, failed:5, passed:0 });
  const token = await f.pair();
  const view = await f.view(token);
  expect(view.evidence).toEqual({ target:"dev", result:"fail", failedChecks:["Legacy totals"], verification:id, checkedAt:500 });
  expect(JSON.stringify(view)).not.toMatch(/private test|password=|internal|checkout.ts|https:|hint/);
  const c = await f.challenge(token);
  expect(c).toMatchObject({ scope:"answer", evidence: view.evidence, stamp:view.decisions[0].stamp, id:f.id, option:0 });
  const diff={ files:3, added:56, removed:2, binary:1, base };
  f.ledger.recordEvent("companion_diff",{ orderId:"own",data:{verification:id, head:f.project.revision, ...diff} });
  expect((await f.view(token)).evidence.diff).toEqual(diff);
  expect((await f.send("answer",token, { challenge:c.challenge })).status).toBe(409);
  const next=await f.challenge(token);
  expect(next.evidence.diff).toEqual(diff);
  const replacement = f.ledger.recordVerification({...record, result:"blocked"});
  f.ledger.setOrderEnd("own", { verdict:"blocked", headSha:f.project.revision, verificationId:replacement });
  expect((await f.send("answer", token, {challenge:next.challenge})).status).toBe(409);
  expect(f.ledger.decisionById(f.id)?.status).toBe("open");
});

test("operator diff collection binds local Git counts to the exact checked revision and omits filenames", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "neo-companion-"));
  const folder = join(root, "dev"), db = join(root, "ledger.db");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: folder });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    mkdirSync(folder);
    git("init", "-q");
    writeFileSync(join(folder, "internal"), "before\n");
    git("add", "internal"); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(folder, "internal"), "after\nsecond\n");
    writeFileSync(join(folder, "private-name"), Buffer.from([0, 0, 1]));
    git("add", "."); git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const ledger = openLedger(db);
    chmodSync(db, 0o600);
    ledger.recordOrder({ id: "order", task:"private", source:"neo", folder, chatId:1, createdAt:1 });
    ledger.setOrderStart("order", { baseSha:base });
    ledger.recordOutcome("order", "done", "private", 123);
    const id = ledger.recordVerification({
      orderId:"order", project:"dev", folder, baseSha:base, headSha:head,
      trigger:"settle", workKind:"feature", required:[], result:"pass", reason:"private",
      envId:"trial", evidence:[], findings:[], startedAt:100, endedAt:120,
    });
    ledger.setOrderEnd("order", { headSha:head, verificationId:id });
    const collect = (path:string, target:string, verification:number) => {
      const cli = join(import.meta.dir, "../tools/companion/diff.ts");
      return Bun.spawnSync([process.execPath, "--no-env-file", cli, path, target, String(verification)], { timeout: 12_000 });
    };
    const result = collect(db, folder, id);
    expect(result.exitCode).toBe(0);
    const expected = { base, head, verification:id, files:2, binary:1, added:2, removed:1 };
    expect(result.stdout.toString()).not.toMatch(/internal|private|tmp|ledger\.db/);
    expect(ledger.listEvents({kind:"companion_diff",orderId:"order"}).map(e => e.data)).toEqual([expected]);
    expect(collect(db,folder,id+1).exitCode).toBe(2);
    symlinkSync(folder,join(root,"alias"));
    expect(collect(db,join(root,"alias"),id).exitCode).toBe(2);
    git("commit","--allow-empty","-qm","new revision");
    const stale=collect(db,folder,id);
    expect(stale.exitCode).toBe(2);
    expect(stale.stderr.toString()).not.toContain(folder);
    expect(ledger.countEvents({kind:"companion_diff",since:0})).toBe(1);
  } finally { rmSync(root,{recursive:true,force:true}); }
}, 60_000); // Four separate CLI runs with a 12 s deadline each, plus Git setup.

test("a delayed review cannot replace the phone's newer selection or submit a superseded answer", async () => {
  for (const delayed of ["challenge", "answer"]) {
    const f = fixture();
    const token = await f.pair();
    const { id, stamp } = (await f.view(token)).decisions[0];
    const previous = await f.challenge(token);
    const projects = f.deps.projects;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    Object.assign(f.deps, { projects: async () => {
      f.deps.projects = projects;
      started.resolve();
      await release.promise;
      return projects();
    } });
    const slow = f.send(delayed, token, delayed === "answer"
      ? { challenge: previous.challenge } : { id, stamp, option: 0 });
    await started.promise;
    const latest = await f.send("challenge", token, { id, stamp, option: 1 });
    release.resolve();
    expect((await slow).status).toBe(409);
    expect(f.ledger.decisionById(id)?.status).toBe("open");
    const { challenge } = await latest.json() as { challenge: string };
    expect((await f.send("answer", token, { challenge })).status).toBe(200);
    expect(f.ledger.decisionById(id)?.answer).toBe("Grid");
  }
});

test("an in-flight pairing holds one slot until it succeeds, fails or is revoked", async () => {
  for (const outcome of ["paired", "failed", "revoked"]) {
    const f = fixture();
    const code = await f.code();
    for (let i = 1; i < 32; i++) await f.code();
    const projects = f.deps.projects;
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    Object.assign(f.deps, { projects: async () => {
      f.deps.projects = projects;
      pending.resolve();
      await release.promise;
      if (outcome === "failed") throw Error("unavailable");
      return projects();
    } });
    const slow = f.send("pair", undefined, { code });
    await pending.promise;
    try {
      expect((await f.send("pair", undefined, { code })).status).toBe(401);
      expect((await f.admin("code", { project: "P01" })).status).toBe(429);
      if (outcome === "revoked") {
        expect((await f.admin("revoke", {})).status).toBe(200);
        await f.code();
      }
    } finally { release.resolve(); }
    const result = await slow;
    expect(result.status).toBe(outcome === "paired" ? 200 : outcome === "failed" ? 503 : 401);
    expect((await f.send("pair", undefined, { code })).status).toBe(401);
    if (outcome === "paired") {
      expect((await f.admin("code", { project: "P01" })).status).toBe(429);
      const { token } = await result.json() as { token: string };
      expect((await f.send("disconnect", token, {})).status).toBe(200);
    }
    await f.code();
  }
}, 30000);
