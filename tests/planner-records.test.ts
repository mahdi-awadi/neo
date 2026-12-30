import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { openPlanner, plannerCommand } from "../src/engine/planner";
import type { PlannerContext, PlannerProjectScope } from "../src/engine/planner-types";
import { portfolioScope } from "../src/engine/workspace-portfolio";
import { createWebApp } from "../src/frontends/web";
import { workspaceFixture } from "./workspace-fixture";

const company = { kind: "company" } as const;
const project = (name = "shop-api", character = "a"): PlannerProjectScope =>
  ({ kind: "project", project: name, stamp: character.repeat(64), environment: "dev" });
const morning = Date.parse("2026-03-01T00:00:00Z");
const before = morning - 1;
const context = (now = morning, ...projects: PlannerProjectScope[]): PlannerContext => ({ now, scopes: projects });
const schedule = (scope = company as PlannerProjectScope | typeof company) => ({
  action: "schedule", id: crypto.randomUUID(), scope, kind: "server-renewal", title: "fixture-private-renewal",
  due: "2026-04-01", followup: "2026-03-01", resource: "server-01",
});
const write = (store: ReturnType<typeof openPlanner>, cmd: object, ctx = context()) =>
  store.apply(plannerCommand.parse(cmd), ctx);

test("migrates the legacy database without changing local-calendar reminders or cents", () => {
  const f = workspaceFixture();
  const path = f.folder("planner.db");
  const legacy = new Database(path);
  const old = crypto.randomUUID();
  legacy.run("CREATE TABLE planner (id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT NOT NULL, kind TEXT NOT NULL, cents INTEGER, currency TEXT, completed INTEGER)");
  legacy.run("INSERT INTO planner VALUES (?, 'legacy', '2026-02-01', 'payable', 1234, 'EUR', NULL)", [old]);
  legacy.close();
  chmodSync(path, 0o600);
  const store = openPlanner(path, { followupsEnabled: true });
  try {
    expect(store.tick(context())).toBe(0);
    expect(store.list(context())).toMatchObject({
      today: "2026-03-01", items: [{ id: old, due: "2026-02-01", cents: 1234 }], obligations: [],
      notices: [], financial: [], totals: { EUR: { payable: 1234, receivable: 0 } },
    });
    expect(store.facts(context()).money).toEqual([]);
  } finally { store.close(); f.stop(); }
});

test("persistent local inbox yields one UTC notice per due occurrence, with scope reuse held", () => {
  const f = workspaceFixture();
  const path = f.folder("planner.db");
  const bound = project(), replacement = project("shop-api", "b");
  const scoped = schedule(bound), shared = schedule();
  const store = openPlanner(path);
  try {
    expect(write(store, scoped, context(before, bound))).toBe(true);
    expect(write(store, shared, context(before))).toBe(true);
    expect(write(store, { ...scoped, title: "changed" }, context(before, bound))).toBe(false);
    expect(write(store, scoped, context(before, bound))).toBe(true);
    expect(store.tick(context(morning, bound))).toBe(0);
    expect(store.list(context(morning, bound)).notices).toEqual([]);
  } finally { store.close(); }
  const enabled = openPlanner(path, { followupsEnabled: true });
  const peer = openPlanner(path, { followupsEnabled: true });
  try {
    expect(enabled.hasDueFollowups(before)).toBe(false);
    expect(enabled.hasDueFollowups(morning)).toBe(true);
    expect(enabled.tick(context(before, bound))).toBe(0);
    expect(peer.list(context(morning, bound)).notices).toEqual([]); // GET does not poll due rows.
    expect(enabled.tick(context(morning, replacement))).toBe(1);
    expect(peer.tick(context(morning, replacement))).toBe(0);
    expect(enabled.list(context(morning, replacement)).obligations.map(x => x.id)).toEqual([shared.id]);
    expect(write(enabled, scoped, context(morning, replacement))).toBe(false);
    expect(peer.tick(context(morning, bound))).toBe(1);
    expect(enabled.hasDueFollowups(morning)).toBe(false);
    const notice = enabled.list(context(morning, bound)).notices.find(x => x.obligationId === scoped.id)!;
    expect(notice).toMatchObject({ scope: bound, date: "2026-03-01", revision: 1, createdAt: morning });
    const postpone = {
      action: "reschedule", opId: crypto.randomUUID(), id: scoped.id, scope: bound, revision: 1, followup: "2026-03-03",
    };
    expect(write(enabled, postpone, context(morning, bound))).toBe(true);
    expect(write(peer, postpone, context(morning, bound))).toBe(true);
    expect(write(peer, { ...postpone, opId: crypto.randomUUID() }, context(morning, bound))).toBe(false);
    expect(write(peer, { ...postpone, followup: "2026-03-04" }, context(morning, bound))).toBe(false);
    expect(enabled.list(context(morning, bound)).notices.map(x => x.obligationId)).toEqual([shared.id]);
    const next = context(Date.parse("2026-03-06"), bound); // Downtime catches up to the saved UTC date.
    expect(peer.tick(next)).toBe(1);
    const second = peer.list(next).notices.find(x => x.obligationId === scoped.id)!;
    expect(second.id).not.toBe(notice.id);
    expect(second).toMatchObject({ date: "2026-03-03", revision: 2 });
    const complete = { action: "complete-obligation", opId: crypto.randomUUID(), id: scoped.id, scope: bound, revision: 2 };
    expect(write(peer, complete, next)).toBe(true);
    expect(write(enabled, complete, next)).toBe(true);
    expect(enabled.tick(next)).toBe(0);
    expect(enabled.list(next).notices.map(x => x.obligationId)).toEqual([shared.id]);
    expect(enabled.facts(next).money).toEqual([]);
  } finally { peer.close(); enabled.close(); f.stop(); }
});

const financial = (patch: Record<string, unknown> = {}) => ({
  action: "record-financial", id: crypto.randomUUID(), scope: company, kind: "infrastructure-cost",
  currency: "BHD", amount: "12.345", sourceId: "fixture-invoice", sourceLine: "line-1", resource: "server-01",
  effective: "2026-02-28", observed: "2026-03-01", period: { start: "2026-02-01", end: "2026-03-01" }, ...patch,
});

test("confirmed figures require exact saved evidence, preserve currency precision and replace without double counting", () => {
  const store = openPlanner(":memory:", { currencies: ["USD", "JPY", "BHD"] });
  const p = project(), ctx = context(morning, p);
  try {
    const draft = financial({ scope: p });
    expect(write(store, draft, ctx)).toBe(true);
    expect(write(store, draft, ctx)).toBe(true);
    expect(write(store, { ...draft, amount: "99" }, ctx)).toBe(false);
    expect(write(store, financial({ sourceLine: "line-1" }), ctx)).toBe(false);
    expect(store.facts(ctx).money).toEqual([]);
    const recorded = store.list(ctx).financial[0]!;
    expect(recorded).toMatchObject({ money: { currency: "BHD", minor: 12345, exponent: 3 }, revision: 1 });
    const confirmation = {
      action: "confirm-financial", opId: crypto.randomUUID(), id: recorded.id, scope: p,
      revision: recorded.revision, digest: recorded.digest,
    };
    expect(write(store, { ...confirmation, scope: company }, ctx)).toBe(false);
    expect(write(store, { ...confirmation, revision: 2 }, ctx)).toBe(false);
    expect(write(store, { ...confirmation, digest: "0".repeat(64) }, ctx)).toBe(false);
    expect(write(store, confirmation, ctx)).toBe(true);
    expect(write(store, confirmation, ctx)).toBe(true);
    expect(store.facts(ctx).money).toMatchObject([{ id: draft.id, confirmedAt: morning }]);
    expect(store.facts(context()).money).toEqual([]);

    const correction = financial({ scope: p, replaces: draft.id, amount: "0" });
    expect(write(store, correction, ctx)).toBe(true);
    expect(store.facts(ctx).money.map(f => f.id)).toEqual([draft.id]);
    const saved = store.list(ctx).financial.find(f => f.id === correction.id)!;
    expect(write(store, { ...confirmation, id: saved.id, opId: crypto.randomUUID(), digest: saved.digest, revision: saved.revision }, ctx)).toBe(true);
    expect(store.facts(ctx).money).toMatchObject([{ id: correction.id, money: { minor: 0 } }]);
    expect(write(store, financial({ scope: p, replaces: draft.id }), ctx)).toBe(false);
    expect(store.list(ctx).totals).toEqual({});

    for (const [currency, amount] of [["JPY", "1.1"], ["USD", "1.001"], ["BHD", "1.2345"], ["CHF", "1"]]) {
      expect(write(store, financial({ currency, amount, sourceLine: "invalid" }), ctx)).toBe(false);
    }
    for (const amount of ["01", "1e2", "-1", "123456789", "Infinity"]) {
      expect(plannerCommand.safeParse(financial({ amount })).success).toBe(false);
    }
    expect(write(store, financial({ currency: "JPY", amount: "415", sourceLine: "yen" }), ctx)).toBe(true);
    expect(write(store, financial({ currency: "USD", amount: "99.99", sourceLine: "usd" }), ctx)).toBe(true);
    expect(plannerCommand.safeParse(financial({ verified: true })).success).toBe(false);
    expect(plannerCommand.safeParse(financial({ action: "transfer" })).success).toBe(false);
    expect(plannerCommand.safeParse(financial({ sourceId: "https://private.invalid" })).success).toBe(false);
    expect(plannerCommand.safeParse(financial({ sourceId: "password:fixture-secret-canary" })).success).toBe(false);
    expect(write(store, financial({ observed: "2026-03-02", sourceLine: "future" }), ctx)).toBe(false);

    const abandoned = store.list(ctx).financial.find(f => f.sourceLine === "yen")!;
    const discard = { ...confirmation, action: "discard-financial", opId: crypto.randomUUID(), id: abandoned.id, scope: company,
      digest: abandoned.digest, revision: abandoned.revision };
    expect(write(store, discard, ctx)).toBe(true);
    expect(write(store, discard, ctx)).toBe(true);
    expect(store.list(ctx).financial.some(f => f.id === abandoned.id)).toBe(false);
    expect(write(store, financial({ currency: "JPY", amount: "729", sourceLine: "yen" }), ctx)).toBe(true);
  } finally { store.close(); }
});

test("project intervals reject cross-project overlap, duplicate sources and future duration", () => {
  const store = openPlanner(":memory:", { reportDays: 2 });
  const a = project(), b = project("shop-web");
  const ctx = context(morning, a, b);
  const interval = { action: "record-interval", id: crypto.randomUUID(), scope: a, sourceId: "clock-a", start: morning - 1000, end: morning };
  try {
    expect(write(store, interval, ctx)).toBe(true);
    expect(write(store, interval, ctx)).toBe(true);
    expect(write(store, { ...interval, id: crypto.randomUUID(), scope: b, sourceId: "clock-b" }, ctx)).toBe(false);
    expect(write(store, { ...interval, id: crypto.randomUUID(), start: interval.start - 1000, end: interval.start }, ctx)).toBe(false);
    expect(write(store, { ...interval, id: crypto.randomUUID(), sourceId: "clock-b", end: morning + 1 }, ctx)).toBe(false);
    expect(write(store, { ...interval, id: crypto.randomUUID(), scope: b, sourceId: "clock-b", start: interval.start - 1000, end: interval.start }, ctx)).toBe(true);
    expect(write(store, { ...interval, id: crypto.randomUUID(), sourceId: "clock-old", start: morning - 180_000_001, end: morning - 180_000_000 }, ctx)).toBe(true);
    expect(store.facts(ctx).intervals).toMatchObject([{ scope: a }, { scope: b }]);
    expect(store.facts(context(morning, a)).intervals).toMatchObject([{ scope: a }]);
  } finally { store.close(); }
});

test("authenticated Planner binds checkout identities, final session and private response", async () => {
  const f = workspaceFixture();
  const planner = openPlanner(":memory:");
  try {
    const folder = f.folder("shop-api");
    mkdirSync(folder + "/.git");
    writeFileSync(folder + "/.git/HEAD", "ref: refs/heads/main\n");
    const scope = { ...project(), stamp: portfolioScope("shop-api", folder)!.stamp };
    const app = createWebApp({ ...f.deps, planner });
    const url = "https://console.invalid/api/workspace/planner";
    const headers = { cookie: "neo_session=" + f.token, "content-type": "application/json", "x-neo-csrf": f.deps.sessions.csrf(f.token) };
    const post = (body: object, extra = {}) => app.fetch(new Request(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) }));
    const item = schedule(scope);
    expect((await post(item, { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await post(item, { origin: "https://sibling.console.invalid" })).status).toBe(403);
    expect((await post({ ...item, scope: { ...scope, environment: "prod" } })).status).toBe(400);
    expect((await post({ ...item, scope: { ...scope, folder } })).status).toBe(400);
    expect((await post({ ...item, scope: project() })).status).toBe(409);
    expect((await post(item)).status).toBe(200);
    expect(await (await app.fetch(new Request(url, { headers }))).json()).toMatchObject({ obligations: [{ id: item.id, scope }] });
    const workspace = await app.fetch(new Request("https://console.invalid/api/workspace", { headers }));
    expect(await workspace.text()).not.toContain(item.title);
    renameSync(folder + "/.git", folder + "/.git.previous");
    mkdirSync(folder + "/.git");
    expect((await post(item)).status).toBe(409);
    expect(await (await app.fetch(new Request(url, { headers }))).json()).toMatchObject({ obligations: [] });

    let seconds = Math.floor(f.now / 1000);
    const expiring = createWebApp({ ...f.deps, planner, now: () => seconds });
    const pending = schedule();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = expiring.fetch(new Request(url, {
      method: "POST", headers, body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }));
    seconds += 3601;
    stream.enqueue(new TextEncoder().encode(JSON.stringify(pending)));
    stream.close();
    expect((await response).status).toBe(403);
    expect(planner.list().obligations).toEqual([]);
  } finally { planner.close(); f.stop(); }
});

test("notice journal keeps local receipts through failed and ambiguous synthetic delivery", () => {
  const f = workspaceFixture();
  const path = f.folder("planner.db");
  let store = openPlanner(path, { followupsEnabled: true });
  const a = schedule(), b = schedule(), c = schedule();
  const received = new Set<string>();
  const attempts = new Map<string, number>();
  try {
    for (const draft of [a, b, c]) expect(write(store, draft)).toBe(true);
    expect(store.tick(context())).toBe(3);
    const [lost, retryable, accepted] = [a, b, c].map(item => store.list(context()).notices.find(n => n.obligationId === item.id)!.id) as [string, string, string];
    const sink = (id: string) => {
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      if (id === retryable && attempts.get(id) === 1) return "retry" as const;
      received.add(id); // Idempotent synthetic delivery keyed by the persisted notice ID.
      if (id === lost) throw new Error("synthetic acknowledgement lost");
      return "acknowledged" as const;
    };
    expect(store.deliverNotices(context(), sink)).toEqual(expect.arrayContaining([
      { id: lost, outcome: "uncertain" }, { id: retryable, outcome: "retry" }, { id: accepted, outcome: "acknowledged" },
    ]));
    expect(received.size).toBe(2);
    store.close();
    store = openPlanner(path, { followupsEnabled: true });
    expect(store.deliverNotices(context(), sink)).toEqual([{ id: retryable, outcome: "acknowledged" }]);
    expect(received.size).toBe(3);
    expect(attempts.get(lost)).toBe(1);
    expect(attempts.get(accepted)).toBe(1);
    expect(store.list(context()).notices).toHaveLength(3);
  } finally { store.close(); f.stop(); }
});

test("two SQLite processes materialize one receipt for the same due occurrence", async () => {
  const f = workspaceFixture();
  const path = f.folder("concurrent-planner.db");
  const seed = openPlanner(path);
  const draft = schedule();
  expect(write(seed, draft, context(before))).toBe(true);
  seed.close();
  try {
    const children = Array.from({ length: 2 }, () => Bun.spawn([
      process.execPath, "--no-env-file", "-e", `
        import { openPlanner } from "./src/engine/planner";
        const db = openPlanner(${JSON.stringify(path)}, { followupsEnabled: true });
        try { console.log(db.tick({ now: ${morning}, scopes: [] })); } finally { db.close(); }
      `,
    ], { cwd: new URL("..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" }));
    const counts = await Promise.all(children.map(async child => {
      const [output, error, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(status, error).toBe(0);
      return Number(output.trim());
    }));
    expect(counts.sort()).toEqual([0, 1]);
    const reopened = openPlanner(path);
    try { expect(reopened.list(context()).notices).toMatchObject([{ obligationId: draft.id }]); }
    finally { reopened.close(); }
  } finally { f.stop(); }
});

test("quote attestation keeps an explicit fee in the quote currency and exact digest", () => {
  const store = openPlanner(":memory:");
  try {
    const quote = financial({ kind: "alternative-quote", currency: "USD", amount: "20.25", fees: "0" });
    expect(plannerCommand.safeParse({ ...quote, kind: "infrastructure-cost" }).success).toBe(false);
    expect(write(store, { ...quote, fees: "30.001" })).toBe(false);
    expect(write(store, quote)).toBe(true);
    expect(write(store, { ...quote, fees: "5" })).toBe(false);
    const saved = store.list(context()).financial[0]!;
    expect(saved).toMatchObject({ fees: { currency: "USD", minor: 0, exponent: 2 } });
    expect(store.facts(context()).money).toEqual([]);
    expect(write(store, {
      action: "confirm-financial", opId: crypto.randomUUID(), id: saved.id, scope: saved.scope, revision: saved.revision, digest: saved.digest,
    })).toBe(true);
    expect(store.facts(context()).money).toMatchObject([{ money: { minor: 2025 }, fees: { minor: 0 } }]);
  } finally { store.close(); }
});
