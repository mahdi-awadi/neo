import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import { servicePlan } from "../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const end of cleanup.splice(0)) end(); });
const now = Date.UTC(2026, 0, 10, 12);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-service-"));
  const directory = join(root, "connections");
  const selection = { project: "shop", environment: "staging", name: "release", account: "demo",
    credentialRef: "SHOP_READ", scope: "fixture.read", revision: "a".repeat(40),
    target: { service: "sentry", projectSlug: "checkout", issueId: "74", shortId: "SHOP-7" } };
  const db = openConnectionStore(directory);
  cleanup.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const plan = servicePlan(selection);
  expect(db.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
  const receipt = { ...plan.identity, url: plan.url, account: selection.account, revision: selection.revision, observedAt: now - 100 };
  const response = { id: "74", shortId: "SHOP-7", count: "87", status: "unresolved", project: { slug: "checkout" },
    lastRelease: { version: selection.revision }, title: "person@example.invalid", culprit: "private example" };
  const options = { root, directory, selection, revision: 1 };
  const summary = (project = "shop") => readServiceSummary(root, project, now, directory);
  return { db, root, directory, plan, options, summary, receipt, response };
}

test("offline imports need no key in Solo, replace only older observations and do not leak raw incident fields", async () => {
  const { root, directory, options, summary, receipt, response } = fixture();
  writeFileSync(join(root, "config.json"), JSON.stringify({ solo: { enabled: true } }));
  const deps = { now: () => now, read: async () => { throw Error("must never run"); } };
  expect(summary()).toEqual([]);
  for (let i = 0; i < 3; i++) await captureService(options, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  expect(summary()[0]).toMatchObject({ count: 87, state: "open", issue: "SHOP-7", source: "import" });
  expect(summary("foreign")).toEqual([]);
  expect(readServiceSummary(join(root, "other"), "shop", now, directory)).toEqual([]);
  expect(readServiceSummary(root, "shop", now + 86_400_000, directory)).toEqual([]);
  const newer = { receipt: { ...receipt, observedAt: now }, response: { ...response, status: "resolved" } };
  await captureService(options, newer, deps);
  await expect(captureService(options, { receipt, response }, deps)).rejects.toThrow("older");
  await expect(captureService(options, { receipt: newer.receipt, response }, deps)).rejects.toThrow("conflict");
  await expect(captureService(options, { live: true }, deps)).rejects.toThrow("Solo");
  expect(summary()[0]!.state).toBe("resolved");
  for (const file of readdirSync(directory)) expect(readFileSync(join(directory, file), "utf8")).not.toMatch(/person@|private example/);
});

test("revocation, selection edits, scope changes and stale revisions invalidate evidence before any transport", async () => {
  const { db, options, plan, summary, receipt, response } = fixture();
  const deps = { now: () => now, read: async () => { throw Error("must never run"); } };
  await captureService(options, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  const wrong = { ...options.selection, target: { ...options.selection.target, issueId: "75" } };
  await expect(captureService({ ...options, selection: wrong }, { live: true }, deps)).rejects.toThrow("pin");
  expect(db.configure(plan.connection).ok).toBe(true);
  expect(summary()).toEqual([]);
  await expect(captureService(options, { receipt, response }, deps)).rejects.toThrow("pin");
  await captureService({ ...options, revision: 2 }, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  db.revoke(plan.identity);
  expect(summary()).toEqual([]);
  await expect(captureService({ ...options, revision: 2 }, { live: true }, deps)).rejects.toThrow("pin");
});

test("one explicit read uses the pinned shared request and a concurrent revocation cancels persistence", async () => {
  const { db, options, plan, summary, response } = fixture();
  let calls = 0;
  await captureService(options, { live: true }, { now: () => now, read: async (_, request, flags) => {
    expect(flags.solo).toBe(false);
    expect(request).toEqual({ ...plan.request, revision: 1 });
    calls++;
    return { ok: true as const, body: response };
  } });
  expect(calls).toBe(1);
  expect(summary()[0]?.source).toBe("read");
  await expect(captureService(options, { live: true }, { now: () => now, read: async () => {
    db.revoke(plan.identity);
    return { ok: true as const, body: response };
  } })).rejects.toThrow("pin");
  expect(summary()).toEqual([]);
});

test("web read never initializes missing storage and hides evidence in unsafe files", async () => {
  const { options, summary, root, directory, receipt, response } = fixture();
  expect(readServiceSummary(root, "shop", now, join(root, "missing"))).toEqual([]);
  expect(readdirSync(root)).not.toContain("missing");
  await captureService(options, { receipt, response }, { now: () => now });
  chmodSync(join(directory, "services.sqlite"), 0o644);
  expect(summary()).toEqual([]);
});

test("enabling Solo while a read is in flight blocks further admission and persistence", async () => {
  const { root, options, response, summary } = fixture();
  let admitted: boolean | undefined;
  await expect(captureService(options, { live: true }, { now: () => now, read: async (_, __, flags) => {
    writeFileSync(join(root, "config.json"), JSON.stringify({ solo: { enabled: true } }));
    admitted = flags.admitted?.();
    return { ok: true as const, body: response };
  } })).rejects.toThrow("Solo");
  expect(admitted).toBe(false);
  expect(summary()).toEqual([]);
});

test("a delayed read cannot replace evidence collected by a newer request", async () => {
  const { options, response, summary } = fixture();
  let clock = now - 2;
  await expect(captureService(options, { live: true }, { now: () => clock, read: async () => {
    clock++;
    await captureService(options, { live: true }, { now: () => clock, read: async () =>
      ({ ok: true as const, body: { ...response, status: "resolved" } }) });
    clock++;
    return { ok: true as const, body: response };
  } })).rejects.toThrow("older");
  expect(summary()[0]).toMatchObject({ state: "resolved", observedAt: now - 1 });
});

test("expire an observation that goes stale before the storage transaction", async () => {
  const { options, receipt, response, summary } = fixture();
  let at = receipt.observedAt + 86_400_000 - 1;
  await expect(captureService(options, { receipt, response }, { now: () => at++ })).rejects.toThrow("stale");
  expect(summary()).toEqual([]);
});

test("Sentry aliases show one fresh incident per account, environment and revision, with open winning ties", async () => {
  const { db, options, summary, receipt, response } = fixture();
  const deps = { now: () => now };
  await captureService(options, { receipt, response }, deps);
  const alias = async (name: string, patch: Partial<typeof options.selection>, observedAt: number, status: string) => {
    const selection = { ...options.selection, ...patch, name, credentialRef: "READ_" + name.toUpperCase() };
    const plan = servicePlan(selection);
    expect(db.configure(plan.connection).ok).toBe(true);
    await captureService({ ...options, selection }, {
      receipt: { ...receipt, ...plan.identity, account: selection.account, revision: selection.revision, observedAt },
      response: { ...response, status, lastRelease: { version: selection.revision } },
    }, deps);
    return plan.identity;
  };
  await alias("alias", {}, receipt.observedAt, "resolved");
  expect(summary().map(s => s.state)).toEqual(["open"]);
  const latest = await alias("current", {}, now, "resolved");
  expect(summary().map(s => s.state)).toEqual(["resolved"]);
  expect(db.revoke(latest).ok).toBe(true);
  expect(summary().map(s => s.state)).toEqual(["open"]);
  await alias("dev", { environment: "dev" }, now, "unresolved");
  await alias("other", { account: "second" }, now, "unresolved");
  await alias("newhead", { revision: "b".repeat(40) }, now, "unresolved");
  expect(summary()).toHaveLength(4);
  expect(JSON.stringify(summary())).not.toMatch(/second|demo|alias|READ_|api\/0\/issues/);
});

test("invalid or unconfigured rows cannot crowd current service evidence out of the display limit", async () => {
  const { directory, options, summary, receipt, response } = fixture();
  await captureService(options, { receipt, response }, { now: () => now });
  const db = new Database(join(directory, "services.sqlite"));
  try {
    db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<64)
      INSERT INTO facts SELECT project_key,'missing'||i,env,version,observed,stamp,summary FROM facts,seq WHERE name='release'`);
    expect(summary()).toHaveLength(1);
    db.exec("UPDATE facts SET summary='{' WHERE name='missing1'");
    expect(summary()).toHaveLength(1);
  } finally { db.close(); }
});

test("GitHub run aliases show one latest attempt per pull, revision, account and environment", async () => {
  const { db, options, summary } = fixture();
  const repo = { id: 21, full_name: "demo/shop" };
  const capture = async (name: string, ago: number, attempt: number | undefined, conclusion: string | null,
    patch: { pull?: number; account?: string; environment?: string; revision?: string; run?: number } = {}) => {
    const { pull = 17, run = 24, ...scope } = patch;
    const selection = { ...options.selection, ...scope, name, credentialRef: "SHOP_READ_" + name.toUpperCase(),
      target: { service: "github", repository: repo.full_name, run: String(run), pull } };
    const plan = servicePlan(selection);
    if (!db.get(plan.identity)) expect(db.configure(plan.connection).ok).toBe(true);
    const receipt = { ...plan.identity, account: selection.account, revision: selection.revision,
      observedAt: now - ago, url: plan.url };
    const response = { id: run, repository: repo, head_repository: repo, head_sha: selection.revision,
      run_attempt: attempt, status: conclusion ? "completed" : "in_progress", conclusion,
      pull_requests: [{ number: pull, head: { sha: selection.revision, repo } }] };
    return captureService({ ...options, selection }, { receipt, response }, { now: () => now });
  };
  await capture("first", 200, 1, "success");
  await capture("second", 200, 1, "failure");
  expect(summary().map(item => item.state)).toEqual(["failed"]);
  await capture("retry", 160, 2, null);
  await capture("late", 130, 1, "failure");
  expect(summary()).toMatchObject([{ state: "pending", runAttempt: 2 }]);
  await capture("retry", 120, 2, "success");
  await expect(capture("retry", 100, 1, "failure")).rejects.toThrow("older");
  await expect(capture("retry", 100, undefined, "failure")).rejects.toThrow("older");
  expect(summary().map(item => item.state)).toEqual(["healthy"]);
  expect(db.revoke({project:"shop",environment:"staging",name:"retry"}).ok).toBe(true);
  expect(summary().map(item => item.state)).toEqual(["failed"]);
  await capture("another", 100, 1, "failure", { pull:18 });
  await capture("other", 100, 1, "failure", { account:"other" });
  await capture("dev", 100, 1, "failure", { environment:"dev" });
  await capture("head", 100, 1, "failure", { revision:"b".repeat(40) });
  await capture("workflow", 100, 1, "failure", { run:25 });
  expect(summary()).toHaveLength(6);
  expect(JSON.stringify(summary())).not.toMatch(/demo|other|SHOP_READ/);
});

test("Meta shows one Graph review date without hiding separate subscription results", async () => {
  const { db, options, summary } = fixture();
  const pin = async (name:string, object:string, active:boolean, patch: { app?:string; account?:string; graph?:string; environment?:string } = {}) => {
    const {app = "1472",graph = "v23.0",...scope} = patch;
    const selection = {...options.selection,...scope,name,credentialRef:"READ_" + name.toUpperCase(),
      target:{service:"meta",graph,app,object,renewAt:new Date(now).toISOString()}};
    const plan = servicePlan(selection);
    expect(db.configure(plan.connection).ok).toBe(true);
    const receipt = {...plan.identity,account:selection.account,revision:selection.revision,observedAt:now,url:plan.url};
    await captureService({...options,selection},{receipt,response:{data:[{object,active}]}},{now:()=>now});
    return plan.identity;
  };
  const page = await pin("pages","page",true);
  await pin("users","user",false);
  expect(summary().map(row => row.subscriptionActive)).toEqual([true,false]);
  expect(summary().filter(row => row.renewAt === now)).toHaveLength(1);
  expect(db.revoke(page).ok).toBe(true);
  expect(summary()).toMatchObject([{subscriptionActive:false,renewAt:now}]);
  await pin("other","page",true,{app:"1742"});
  await pin("account","page",false,{account:"separate"});
  await pin("version","page",true,{graph:"v24.0"});
  await pin("env","page",false,{environment:"dev"});
  expect(summary().filter(row => row.renewAt === now)).toHaveLength(5);
  expect(JSON.stringify(summary())).not.toMatch(/1472|1742|separate|subscriptions/);
});
