import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { metricsSnapshot, openReadonly, renderText } from "../tools/metrics-snapshot";
import {
  addTokens,
  takeRateLimitSample,
  resetRateLimitSamples,
  rateLimitSampleEveryMs,
  runOrder,
} from "../src/engine/session-runner";

const D1 = Date.UTC(2026, 10, 1, 12); // 2026-11-01
const D2 = Date.UTC(2026, 10, 2, 12); // 2026-11-02
const NOW = Date.UTC(2026, 10, 3, 12);
const SINCE = Date.UTC(2026, 10, 1);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
/** A real ledger file (real migrations); returns the ledger and a second handle on the same file. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "metrics-"));
  dirs.push(dir);
  const ledger = openLedger(join(dir, "l.db"));
  const db = new Database(join(dir, "l.db"));
  const tok = (n: number) => ({ input: n, output: n / 2, cacheRead: 0, cacheCreation: 0 });
  const end = (at: number, workClass: string, ok: boolean, tokens?: unknown) =>
    ledger.recordEvent("dispatch_end", { at, data: { project: "p", workClass, ok, timedOut: false, costUsd: 1, ...(tokens ? { tokens } : {}) } });
  end(D1, "interactive", true, tok(100));
  end(D1, "background", false, tok(300));
  end(D1, "background", true); // no tokens (old run)
  end(D2, "interactive", true, tok(200));
  ledger.recordEvent("dispatch_end", { at: SINCE - 1000, data: { workClass: "interactive", ok: true, tokens: tok(9999) } }); // before window
  ledger.recordEvent("rate_limit_sample", { at: D1, data: { type: "five_hour", utilization: 0.4 } });
  ledger.recordEvent("rate_limit_sample", { at: D1 + 1000, data: { type: "five_hour", utilization: 0.7 } });
  ledger.recordEvent("rate_limit_sample", { at: D1 + 2000, data: { type: "seven_day", utilization: 0.2 } });
  ledger.recordEvent("rate_limit_sample", { at: D2, data: { type: "five_hour", utilization: null } });
  ledger.recordEvent("approval_timeout", { at: D1 });
  return { ledger, db };
}

test("metricsSnapshot: per day and total numbers", () => {
  const { db } = fixture();
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.days.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02"]);
  const [d1, d2] = s.days;
  expect(d1.dispatches).toBe(3);
  expect(d1.okRate).toBeCloseTo(2 / 3);
  expect(d1.tokensPerDispatch).toBe((150 + 450) / 2); // total = input+output, 2 with tokens
  expect(d1.withTokens).toBe(2);
  expect(d1.withoutTokens).toBe(1);
  expect(d1.byWorkClass.interactive.dispatches).toBe(1);
  expect(d1.byWorkClass.background.dispatches).toBe(2);
  expect(d1.byWorkClass.background.tokensPerDispatch).toBe(450);
  expect(d1.windowShare).toEqual({ five_hour: 0.7, seven_day: 0.2 });
  expect(d1.interventions).toBe(1);
  expect(d1.interventionsPerDispatch).toBeCloseTo(1 / 3);
  expect(d2.dispatches).toBe(1);
  expect(d2.windowShare).toEqual({});
  expect(s.total.dispatches).toBe(4);
  expect(s.total.tokensPerDispatch).toBe((150 + 450 + 300) / 3);
  expect(s.total.windowShare.five_hour).toBe(0.7);
  expect(s.reopenedIncidents).toBe(0);
  expect(s.mergedAgentPrsPerWeek).toBe(0);
  expect(s.note).toBeUndefined(); // a v21 ledger has the PR data: the "until W3" note is gone
  expect(renderText(s)).toContain("2026-11-01");
});

test("metricsSnapshot counts open decision rows as interventions", () => {
  const { db } = fixture();
  db.query(`INSERT INTO decisions (id, kind, question, status, created_at) VALUES ('d1','decision','q','open',?)`).run(D2);
  db.query(`INSERT INTO decisions (id, kind, question, status, created_at) VALUES ('a1','alert','q','open',?)`).run(D2);
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.days[1].interventions).toBe(1);
  expect(s.total.interventions).toBe(2);
});

function fixtureEmpty() {
  const dir = mkdtempSync(join(tmpdir(), "metrics-"));
  dirs.push(dir);
  openLedger(join(dir, "l.db"));
  return { db: new Database(join(dir, "l.db")) };
}

test("empty ledger gives zeros, never NaN", () => {
  const { db } = fixtureEmpty();
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.days).toEqual([]);
  expect(s.total.dispatches).toBe(0);
  expect(s.total.okRate).toBeNull();
  expect(s.total.tokensPerDispatch).toBeNull();
  expect(s.total.interventionsPerDispatch).toBeNull();
});

test("openReadonly refuses writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "metrics-"));
  try {
    const path = join(dir, "l.db");
    openLedger(path);
    const db = openReadonly(path);
    expect(() => db.run("INSERT INTO events (kind, at) VALUES ('x', 1)")).toThrow();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("addTokens adds two totals and tolerates absent ones", () => {
  const t = { input: 1, output: 1, cacheRead: 1, cacheCreation: 1 };
  expect(addTokens(undefined, undefined)).toBeUndefined();
  expect(addTokens(t, t)).toEqual({ input: 2, output: 2, cacheRead: 2, cacheCreation: 2 });
});

test("takeRateLimitSample allows one per window type per interval", () => {
  resetRateLimitSamples();
  expect(takeRateLimitSample("five_hour", 0)).toBe(true);
  expect(takeRateLimitSample("five_hour", rateLimitSampleEveryMs - 1)).toBe(false);
  expect(takeRateLimitSample("seven_day", 1)).toBe(true);
  expect(takeRateLimitSample("five_hour", rateLimitSampleEveryMs)).toBe(true);
});

beforeEach(() => resetRateLimitSamples());

test("runOrder keeps the LATEST cumulative modelUsage (SDK: never sum results) and records a rate_limit_sample once", async () => {
  const q = () =>
    (async function* () {
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.5, resetsAt: 1 } };
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.6, resetsAt: 1 } };
      yield { type: "result", subtype: "success", result: "a", total_cost_usd: 0, session_id: "s", modelUsage: { m: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 0 } } };
      yield { type: "result", subtype: "success", result: "b", total_cost_usd: 0, session_id: "s", modelUsage: { m: { inputTokens: 8, outputTokens: 3, cacheReadInputTokens: 1, cacheCreationInputTokens: 4 } } };
      // a later result with no modelUsage (crash/startup error) keeps the last real total
      yield { type: "result", subtype: "success", result: "c", total_cost_usd: 0, session_id: "s" };
    })();
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  const r = await runOrder(
    { id: "o", source: "neo", folder: "/tmp", task: "t", chatId: 1, createdAt: 1 },
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k, d) => events.push([k, d]) },
    { query: q as never },
  );
  expect(r.tokens).toEqual({ input: 8, output: 3, cacheRead: 1, cacheCreation: 4 });
  const samples = events.filter(([k]) => k === "rate_limit_sample");
  expect(samples).toEqual([["rate_limit_sample", { type: "five_hour", utilization: 0.5, resetsAt: 1, status: "allowed" }]]);
});

test("runOrder leaves tokens absent when the SDK reports none", async () => {
  const q = () => (async function* () { yield { type: "result", subtype: "success", result: "a", total_cost_usd: 0, session_id: "s" }; })();
  const r = await runOrder(
    { id: "o", source: "neo", folder: "/tmp", task: "t", chatId: 1, createdAt: 1 },
    { onMessage: () => {}, onEscalation: async () => "deny" },
    { query: q as never },
  );
  expect("tokens" in r).toBe(false);
});

// ── WCCA W1 T24, AC 1.12.3: the same verified-solved numbers in the tool's text and --json ───────────
test("1.12.3 the snapshot carries the verified-solved numbers (same verifiedStats), in --json and in the text, read-only", () => {
  const { ledger, db } = fixture();
  const mk = (id: string, todo: number, verdict: string, n: number, created: number) => {
    ledger.recordOrder({ id, source: "neo", folder: "/home/gold", task: "t", chatId: 1, createdAt: created });
    ledger.recordOutcome(id, "done", "s", created + 10);
    ledger.setOrderStart(id, { todoId: todo });
    ledger.setOrderEnd(id, { verdict: verdict as never, tokens: { input: n, output: n, cacheRead: 0, cacheCreation: 0 } });
  };
  mk("v1", 1, "ready", 10, D1);
  mk("v2", 2, "unreported", 5, D2);
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.verified).toMatchObject({ todos: 2, solved: 1, unreported: 1, orders: 2, totalTokens: 30, tokensPerSolved: 30, solvedOnlyTokensPerSolved: 20 });
  expect(JSON.parse(JSON.stringify(s)).verified.tokensPerSolved).toBe(30);
  expect(renderText(s)).toContain("verified ");
  expect(renderText(s)).toContain("tokens per solved");
});

test("1.12.3 a ledger without verification data gives verified: zeros, not an error", () => {
  const { db } = fixture();
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.verified).toMatchObject({ todos: 0, solved: 0, tokensPerSolved: null });
});

// ── WCCA W2 T27: reopened incidents are real ──────────────────────────────────────────────────────
test("T27 reopenedIncidents counts incident_reopened events in the window only; text and --json agree", () => {
  const { ledger, db } = fixture();
  ledger.recordEvent("incident_reopened", { at: D1, data: { id: 1 } });
  ledger.recordEvent("incident_reopened", { at: D2, data: { id: 2 } });
  ledger.recordEvent("incident_reopened", { at: SINCE - 1000, data: { id: 3 } }); // before the window
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.reopenedIncidents).toBe(2);
  expect(JSON.parse(JSON.stringify(s)).reopenedIncidents).toBe(2);
  expect(s.note).toBeUndefined(); // W3: the PR data is in the ledger, the "until W3" note is gone
  const text = renderText(s);
  expect(text).toContain("reopenedIncidents: 2");
  expect(text).not.toContain("until W3");
});

test("W3 M.1: the snapshot reports the PR metrics from the ledger, in text and JSON; a ledger below v21 keeps zeros and the old note", () => {
  const { db } = fixture();
  const link = (id: number, mergedAt: number, rounds: number) =>
    db.query(
      `INSERT INTO pr_links (id, repo, number, project, folder, origin, title, url, head_branch, base_branch, state, rounds, created_at, updated_at, merged_at)
       VALUES (?, 'o/r', ?, 'p', '/f', 'agent', 't', 'u', 'h', 'main', 'merged', ?, 1, 1, ?)`,
    ).run(id, id, rounds, mergedAt);
  link(1, D1, 2);
  link(2, D2, 0);
  const s = metricsSnapshot(db, SINCE, NOW); // window: 2.5 days
  expect(s.mergedAgentPrsPerWeek).toBeCloseTo(2 / (2.5 / 7));
  expect(s.roundsPerPr).toBe(1);
  expect(s.mergedWithoutReady).toBe(2);
  expect(s.depOpen).toBe(0);
  expect(s.note).toBeUndefined();
  expect(renderText(s)).toContain("mergedAgentPrsPerWeek: 5.6");
  expect(renderText(s)).not.toContain("until W3");
  const json = JSON.parse(JSON.stringify(s));
  expect(json).toMatchObject({ roundsPerPr: 1, depOpen: 0, medianHoursReadyToMerge: null, interventionsPerPr: 1 });
  // A ledger without pr_links (below v21): zeros and the old note, no throw.
  const old = new Database(":memory:");
  old.run(`CREATE TABLE events (kind TEXT NOT NULL, at INTEGER NOT NULL, order_id TEXT, session_id TEXT, folder TEXT, data TEXT)`);
  old.run(`CREATE TABLE decisions (id TEXT, kind TEXT, created_at INTEGER)`);
  const o = metricsSnapshot(old, SINCE, NOW);
  expect(o.mergedAgentPrsPerWeek).toBe(0);
  expect(o.note).toContain("until W3");
});

// ---- T33 (WCCA W7, spec 11.4): the "index the why" numbers ----
const rc = (folder: string, sha: string, o: Partial<import("../src/engine/ledger").NewRunCommit> = {}) => ({
  folder, sha, orderId: `o-${sha}`, committedAt: D1, at: D1, ...o,
});

test("T33 D.2: why metrics per folder, project, memory index and history kind; windowed; text and JSON agree; never writes", () => {
  const { ledger, db } = fixture();
  ledger.recordRunCommits([
    rc("/f", "a", { todoId: 7, trailers: { trace: [], todo: ["7"], order: [], plan: [] }, trailersOk: true }),
    rc("/f", "b", { trailersOk: false }),
    rc("/f", "c"), // not checked
    rc("/f", "old", { committedAt: SINCE - 1000, trailersOk: true }), // before the window
  ]);
  const c = (kind: "deny" | "typed", project: string, at: number) =>
    ledger.recordCorrection({ kind, project, groupKey: `${kind}:${at}`, at });
  const i1 = c("deny", "p", D1);
  const i2 = c("deny", "p", D1);
  const i3 = c("typed", "p", D2);
  c("typed", "q", D2);
  c("deny", "p", SINCE - 1000); // before the window
  ledger.linkCorrections([i1, i2], "att:1");
  ledger.linkCorrections([i3], "att:2");
  ledger.settleCorrections("att:1", "applied", D2);
  ledger.settleCorrections("att:2", "rejected", D2);

  const hist = new Database(":memory:");
  hist.run(`CREATE TABLE sources (ref TEXT PRIMARY KEY, kind TEXT NOT NULL, gone_at INTEGER)`);
  for (const [ref, kind, gone] of [["incident:1", "incident", null], ["incident:2", "incident", null], ["commit:x", "commit", null], ["commit:y", "commit", 5], ["todo:1", "todo", null]] as const)
    hist.query(`INSERT INTO sources VALUES (?, ?, ?)`).run(ref, kind, gone);
  const mem = mkdtempSync(join(tmpdir(), "metrics-mem-"));
  dirs.push(mem);
  writeFileSync(join(mem, "MEMORY.md"), "- [a](a.md)\n- [b](b.md)\n");

  const s = metricsSnapshot(db, SINCE, NOW, { history: hist, memoryDirs: { p: mem }, memoryLimits: { maxLines: 10, maxBytes: 1000, nearRatio: 0.9 } });
  const why = s.why!;
  expect(why.runCommits["/f"]).toEqual({ total: 3, checked: 2, ok: 1, okShare: 0.5, linkedByRun: 1, linkedByTrailer: 1 });
  expect(why.corrections.p).toEqual({ byKind: { deny: 2, typed: 1 }, proposalsRaised: 2, proposalsApplied: 1, proposalsRejected: 1 });
  expect(why.corrections.q).toEqual({ byKind: { typed: 1 }, proposalsRaised: 0, proposalsApplied: 0, proposalsRejected: 0 });
  expect(why.memoryIndex.p).toMatchObject({ lines: 2, ratio: 0.2, state: "ok" });
  expect(why.historyByKind).toEqual({ incident: 2, commit: 1 }); // new kinds only, gone rows left out
  const text = renderText(s);
  expect(text).toContain("/f");
  expect(text).toContain("trailers ok 50%");
  expect(JSON.parse(JSON.stringify(s)).why.historyByKind.incident).toBe(2);
  // read-only: a write through the readonly handle path still throws; the snapshot itself wrote nothing
  const before = (db.query(`SELECT count(*) AS n FROM corrections`).get() as { n: number }).n;
  metricsSnapshot(db, SINCE, NOW);
  expect((db.query(`SELECT count(*) AS n FROM corrections`).get() as { n: number }).n).toBe(before);
});

test("T33 D.2: without the extras the why block still reports ledger numbers; a ledger below v22 gives why: null", () => {
  const { ledger, db } = fixture();
  ledger.recordRunCommits([rc("/f", "a")]);
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.why!.runCommits["/f"]).toMatchObject({ total: 1, checked: 0, okShare: null });
  expect(s.why!.memoryIndex).toEqual({});
  expect(s.why!.historyByKind).toEqual({});
  const old = new Database(":memory:");
  old.run(`CREATE TABLE events (kind TEXT NOT NULL, at INTEGER NOT NULL, order_id TEXT, session_id TEXT, folder TEXT, data TEXT)`);
  old.run(`CREATE TABLE decisions (id TEXT, kind TEXT, created_at INTEGER)`);
  expect(metricsSnapshot(old, SINCE, NOW).why).toBeNull();
});

// ── W4 T24 (A.15): the spend journal in the snapshot ─────────────────────────────────────────────────────────
import type { Reading } from "../src/engine/spend";

function spendFixture() {
  const { ledger, db } = fixture();
  const use = (input: number, output: number, cacheRead: number, cacheCreation: number): Reading => ({ input, output, cacheRead, cacheCreation, write1h: 0, write5m: 0, costUsd: 0, byModel: {} });
  const book = (at: number, source: string, workClass: string, r: Reading, o: { orderId?: string; firstCall?: unknown; seq?: number } = {}) =>
    ledger.bookSpend({
      at, provider: "claude", sdkSessionId: `s${at}${source}`, runKey: `k${at}${source}${o.seq ?? 1}`, seq: o.seq ?? 1, rule: "fresh", source, workClass,
      spent: r, booked: r, streamed: false, apiCalls: 1, subagentCalls: 0, ...(o.orderId ? { orderId: o.orderId } : {}), ...(o.firstCall ? { firstCall: o.firstCall } : {}),
    });
  // day 1: 1000 tokens (600 neo/background with a fresh first call, 400 review/interactive); day 2: 500 neo/background.
  book(D1, "neo", "background", use(100, 100, 300, 100), { firstCall: { input: 100, cacheRead: 300, cacheWrite: 100 } });
  book(D1 + 1000, "review", "interactive", use(100, 0, 200, 100));
  book(D2, "neo", "background", use(50, 50, 300, 100));
  return { ledger, db };
}

test("A.15 spend: tokens, shares, cache shares per day and total; the existing keys are untouched", () => {
  const { db } = spendFixture();
  const before = metricsSnapshot(fixture().db, SINCE, NOW);
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.spend!.journalStart).toBe("2026-11-01");
  expect(s.spend!.corrected).toBe(false);
  const [d1, d2] = s.spend!.days;
  expect(d1.day).toBe("2026-11-01");
  expect(d1.tokens).toBe(1000);
  expect(d1.spendShare.byClass).toEqual({ background: 600 / 1000, interactive: 400 / 1000 });
  expect(d1.spendShare.bySource).toEqual({ neo: 600 / 1000, review: 400 / 1000 });
  expect(d1.cacheReadShare).toBe(500 / 900); // input side: (100+300+100) + (100+200+100)
  expect(d1.freshStartCacheShare).toBe(300 / 500);
  expect(d2.tokens).toBe(500);
  expect(d2.freshStartCacheShare).toBeNull();
  expect(s.spend!.total.tokens).toBe(1500);
  // the old keys (windowShare included) are the same as on a ledger without the journal
  expect(s.days.map((d) => d.windowShare)).toEqual(before.days.map((d) => d.windowShare));
  expect(s.total.dispatches).toBe(before.total.dispatches);
});

test("A.15 the fresh-start cache share is split per carrier from the order's dispatch_start (review 4)", () => {
  const { ledger, db } = spendFixture();
  const use = (input: number, cacheRead: number): Reading => ({ input, output: 0, cacheRead, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} });
  ledger.recordEvent("dispatch_start", { orderId: "o-sys", at: D1, data: { carrier: "system" } });
  ledger.recordEvent("dispatch_start", { orderId: "o-brief", at: D1, data: { carrier: "brief" } });
  const book = (id: string, orderId: string, fc: { input: number; cacheRead: number; cacheWrite: number }) =>
    ledger.bookSpend({ at: D1 + 5000, provider: "claude", sdkSessionId: id, runKey: id, seq: 1, rule: "fresh", source: "dispatch", workClass: "background",
      spent: use(fc.input, fc.cacheRead), booked: use(fc.input, fc.cacheRead), streamed: false, apiCalls: 1, subagentCalls: 0, orderId, firstCall: fc });
  book("a", "o-sys", { input: 10, cacheRead: 90, cacheWrite: 0 });
  book("b", "o-brief", { input: 90, cacheRead: 10, cacheWrite: 0 });
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.spend!.days[0]!.freshStartByCarrier).toEqual({ brief: 0.1, system: 0.9, unknown: 300 / 500 });
  expect(s.spend!.total.freshStartByCarrier.system).toBe(0.9);
  expect(renderText(s)).toContain("fresh-start by carrier: brief=10% system=90%");
});

test("A.15 a ledger with no journal rows has no spend block", () => {
  expect("spend" in metricsSnapshot(fixture().db, SINCE, NOW)).toBe(false);
});

test("A.15 minutesPerSolved: first order created to last order ended, over the todos solved in the window", () => {
  const { ledger, db } = spendFixture();
  const order = (id: string, todo: number, created: number, ended: number, verdict: string) => {
    ledger.recordOrder({ id, source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: created });
    ledger.recordOutcome(id, "done", "s", ended);
    ledger.setOrderStart(id, { todoId: todo });
    ledger.setOrderEnd(id, { verdict: verdict as never });
  };
  order("t1a", 1, D1, D1 + 10 * 60_000, "failed");
  order("t1b", 1, D1 + 20 * 60_000, D1 + 40 * 60_000, "ready"); // todo 1: 40 minutes
  order("t2a", 2, D2, D2 + 20 * 60_000, "no_change_needed"); // todo 2: 20 minutes
  order("t3a", 3, D2, D2 + 90 * 60_000, "failed"); // unsolved: not counted
  const s = metricsSnapshot(db, SINCE, NOW);
  expect(s.spend!.total.minutesPerSolved).toBe(30);
  expect(s.spend!.days.map((d) => [d.day, d.minutesPerSolved])).toEqual([["2026-11-01", 40], ["2026-11-02", 20]]);
});

test("A.15 --corrected books the old dispatch_end tokens again per session; --json carries the same figures", () => {
  const { ledger, db } = spendFixture();
  const tk = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheCreation: 0 });
  // Before the journal's first row (D1): one session reported 100, then a running total of 250 (so 150 new), then
  // a restart at 30 (below the last: booked whole). A run with no session id is taken as it is.
  const old = D1 - 3_600_000;
  ledger.recordEvent("dispatch_end", { at: old, sessionId: "old1", data: { workClass: "interactive", ok: true, tokens: tk(100) } });
  ledger.recordEvent("dispatch_end", { at: old + 1000, sessionId: "old1", data: { workClass: "interactive", ok: true, tokens: tk(250) } });
  ledger.recordEvent("dispatch_end", { at: old + 2000, sessionId: "old1", data: { workClass: "interactive", ok: true, tokens: tk(30) } });
  ledger.recordEvent("dispatch_end", { at: old + 3000, data: { workClass: "interactive", ok: true, tokens: tk(7) } });
  const since = old - 1000;
  const raw = metricsSnapshot(db, since, NOW);
  const fixed = metricsSnapshot(db, since, NOW, { corrected: true });
  expect(raw.spend!.total.tokens).toBe(1500);
  expect(fixed.spend!.corrected).toBe(true);
  expect(fixed.spend!.total.tokens).toBe(1500 + 100 + 150 + 30 + 7);
  // journal rows alone are never booked twice
  expect(fixed.spend!.days.find((d) => d.day === "2026-11-01")!.tokens).toBe(1000 + 100 + 150 + 30 + 7);
  expect(JSON.parse(JSON.stringify(fixed)).spend.total.tokens).toBe(fixed.spend!.total.tokens);
  expect(renderText(fixed)).toContain("--corrected");
});

test("A.15 the text output carries the spend lines", () => {
  const { db } = spendFixture();
  const text = renderText(metricsSnapshot(db, SINCE, NOW));
  expect(text).toContain("spend journal since 2026-11-01");
  expect(text).toContain("TOTAL: 1500 tokens");
  expect(text).toContain("fresh-start cache");
});

test("A.14 the snapshot's verified numbers take an order's tokens from the journal when it has rows", () => {
  const { ledger, db } = spendFixture();
  for (const [id, todo] of [["j1", 1], ["j2", 2]] as const) {
    ledger.recordOrder({ id, source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: D1 });
    ledger.recordOutcome(id, "done", "s", D1 + 1000);
    ledger.setOrderStart(id, { todoId: todo });
    ledger.setOrderEnd(id, { verdict: "ready" as never, tokens: { input: 5, output: 5, cacheRead: 0, cacheCreation: 0 } });
  }
  ledger.bookSpend({
    at: D1, provider: "claude", sdkSessionId: "sj", runKey: "kj", seq: 1, rule: "fresh", source: "neo", workClass: "background", orderId: "j1",
    spent: { input: 100, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} },
    booked: { input: 100, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} },
    streamed: false, apiCalls: 1, subagentCalls: 0,
  });
  const v = metricsSnapshot(db, SINCE, NOW).verified!;
  expect(v.totalTokens).toBe(100 + 10); // j1 from the journal, j2 from its outcome
  expect(v.uncorrected).toBe(1);
});

// ── W5 T30 (S.6): deploy metrics ─────────────────────────────────────────────────────────────────────────────
import type { DeployManifest } from "../src/engine/deploy-types";

const MIN = 60_000;
function deployFixture() {
  const { ledger, db } = fixture();
  let n = 0;
  const m = { images: {} } as unknown as DeployManifest;
  // Seeds a row at `at`, approved at `appr`, then moves it through `path`, the last step at `end`.
  const seed = (
    at: number,
    path: Array<[string, Record<string, unknown>?]>,
    o: { kind?: "deploy" | "rollback"; appr?: number; end?: number } = {},
  ) => {
    const ins = ledger.insertProposal(
      { project: `shop${n}`, folder: "/f", env: "prod", host: "h", kind: o.kind ?? "deploy", state: "proposed", manifest: m, manifestHash: "h", proposalKey: `k${n++}`, sha: "s", digests: {}, migrationCompat: "expand" as never, breakGlass: false, proposedBy: "neo" },
      at,
    );
    const row = "row" in ins ? ins.row : ins.existing;
    let from = "proposed";
    for (const [to, patch] of path) {
      expect(ledger.transitionDeploy(row.id, [from as never], to as never, { ...(to === "approved" ? { approvedAt: o.appr ?? at } : {}), ...(patch as object) }, o.end ?? at)).toBe(true);
      from = to;
    }
    return row.id;
  };
  const state = (id: number, from: string, to: string, at: number) => ledger.recordEvent("deploy_state", { at, data: { id, from, to } });
  return { ledger, db, seed, state };
}
const WEEK1 = Date.UTC(2026, 9, 26); // Monday 2026-10-26
const WEEK2 = Date.UTC(2026, 10, 2); // Monday 2026-11-02

test("S.6 a ledger with no deploy rows has no deploy block and the text is unchanged", () => {
  const { db } = deployFixture();
  const s = metricsSnapshot(db, WEEK1, NOW);
  expect("deploy" in s).toBe(false);
  expect(renderText(s)).not.toContain("deploys");
});

test("S.6 deploys per week by state, change failure rate, minutes to live", () => {
  const { db, seed } = deployFixture();
  const a = ["approved"] as [string];
  seed(WEEK1 + 1000, [a, ["deploying", { step: "up" }], ["verifying", { step: "window2" }], ["live", { endedAt: WEEK1 + 40 * MIN }]], { appr: WEEK1 + 10 * MIN, end: WEEK1 + 40 * MIN }); // 30 min
  seed(WEEK1 + 2000, [a, ["deploying", { step: "up" }], ["verifying", { step: "window1" }], ["live"]], { appr: WEEK1 + 100 * MIN, end: WEEK1 + 120 * MIN }); // 20 min
  seed(WEEK2 + 1000, [a, ["deploying", { step: "up" }], ["verifying", { step: "window1" }], ["rolling_back"], ["rolled_back"]]); // failed, reached up
  seed(WEEK2 + 2000, [a, ["deploying", { step: "migrate" }], ["needs_operator"]]); // never reached up: not counted
  seed(WEEK2 + 3000, [a, ["deploying", { step: "up" }], ["failed"]]); // failed after up started
  seed(WEEK2 + 4000, [["rejected"]]);
  seed(WEEK2 + 5000, [a, ["deploying", { step: "up" }], ["verifying", { step: "window1" }], ["live"]], { kind: "rollback" }); // a rollback row: not a change
  const d = metricsSnapshot(db, WEEK1, NOW).deploy!;
  expect(d.weeks.map((w) => w.week)).toEqual(["2026-10-26", "2026-11-02"]);
  expect(d.weeks[0]!.byState).toEqual({ live: 2 });
  expect(d.weeks[1]!.byState).toEqual({ failed: 1, needs_operator: 1, rejected: 1, rolled_back: 1 }); // the rollback row is not a deploy
  expect(d.total.byState.live).toBe(2);
  expect(d.reachedUp).toBe(4); // live, live, rolled_back, failed-at-up
  expect(d.failedAfterUp).toBe(2);
  expect(d.changeFailureRate).toBe(0.5);
  expect(d.medianMinutesToLive).toBe(25); // 30 and 20
  expect(d.rollbackRows).toBe(1);
});

test("S.6 no deploy reached up: the rate is null, not 0", () => {
  const { db, seed } = deployFixture();
  seed(WEEK1 + 1000, [["rejected"]]);
  const d = metricsSnapshot(db, WEEK1, NOW).deploy!;
  expect(d.changeFailureRate).toBeNull();
  expect(d.medianMinutesToLive).toBeNull();
  expect(d.meanMinutesNeedsOperatorToResolved).toBeNull();
});

test("S.6 needs_operator to resolved, automatic rollbacks and refusals come from the events", () => {
  const { ledger, db, seed, state } = deployFixture();
  const id1 = seed(WEEK1 + 1000, [["approved"]]);
  const id2 = seed(WEEK1 + 2000, [["approved"]]);
  state(id1, "verifying", "needs_operator", WEEK1 + 10 * MIN);
  state(id1, "needs_operator", "live", WEEK1 + 40 * MIN); // 30
  state(id2, "deploying", "needs_operator", WEEK1 + 100 * MIN);
  state(id2, "needs_operator", "rolling_back", WEEK1 + 110 * MIN); // 10
  state(id1, "verifying", "rolling_back", WEEK1 + 200 * MIN); // automatic
  state(id2, "needs_operator", "rolling_back", WEEK1 + 300 * MIN); // by the operator: not automatic
  state(id2, "deploying", "needs_operator", WEEK1 + 400 * MIN); // still open: not in the mean
  ledger.recordEvent("deploy_refused", { at: WEEK1 + 5, data: { reason: "A deploy is already open." } });
  ledger.recordEvent("deploy_refused", { at: WEEK1 + 6, data: { reason: "A deploy is already open." } });
  ledger.recordEvent("deploy_refused", { at: WEEK1 + 7, data: { reason: "The host is frozen." } });
  ledger.recordEvent("deploy_refused", { at: WEEK1 - 7, data: { reason: "before the window" } });
  const d = metricsSnapshot(db, WEEK1, NOW).deploy!;
  expect(d.meanMinutesNeedsOperatorToResolved).toBe(20);
  expect(d.automaticRollbacks).toBe(1);
  expect(d.refusedByReason).toEqual({ "A deploy is already open.": 2, "The host is frozen.": 1 });
});

test("S.6 the text carries the deploy lines and --json is the same data", () => {
  const { db, seed } = deployFixture();
  seed(WEEK1 + 1000, [["approved"], ["deploying", { step: "up" }], ["verifying", { step: "window1" }], ["live"]], { appr: WEEK1, end: WEEK1 + 12 * MIN });
  const s = metricsSnapshot(db, WEEK1, NOW);
  const text = renderText(s);
  expect(text).toContain("deploys per week");
  expect(text).toContain("2026-10-26");
  expect(text).toContain("change failure rate 0%");
  expect(text).toContain("12.0 min approved to live");
  expect(JSON.parse(JSON.stringify(s)).deploy).toEqual(s.deploy);
});

// ── W6 T21 (S.5): change-set metrics ─────────────────────────────────────────────────────────────────────────
import type { NewChangeset, NewLeg } from "../src/engine/ledger";
import type { ChangesetPlan } from "../src/engine/changeset-types";

const csPlan: ChangesetPlan = { v: 1, title: "t", kind: "breaking", provider: "api", apis: ["orders"], envs: ["dev"], legs: [], catalog: {}, policies: {} };
function csFixture() {
  const { ledger, db } = fixture();
  let n = 0;
  const legSet: NewLeg[] = [
    { key: "expand", seq: 1, project: "api", folder: "/api", role: "expand", after: [] },
    { key: "consumer:web", seq: 2, project: "web", folder: "/web", role: "consumer", after: ["expand"] },
    { key: "contract", seq: 3, project: "api", folder: "/api", role: "contract", after: ["consumer:web"] },
  ];
  const add = (at: number, over: Partial<NewChangeset> = {}) => {
    const r = ledger.insertChangeset({ title: "t", kind: "breaking", provider: "api", apis: [`orders${n}`], envs: ["dev"], plan: csPlan, planHash: `h${n++}`, proposedBy: "company", ...over }, legSet, at);
    if (!("id" in r)) throw new Error("existing");
    return r.id;
  };
  return { ledger, db, add };
}
const HOUR = 3_600_000;

test("S.5 a ledger with no change-set rows has no changesets block and the text is unchanged", () => {
  const { db } = csFixture();
  const s = metricsSnapshot(db, SINCE, NOW);
  expect("changesets" in s).toBe(false);
  expect(renderText(s)).not.toContain("change-sets");
});

test("S.5 per month by state, medians, leg failure by role, skipped contract legs", () => {
  const { ledger, db, add } = csFixture();
  const a = add(D1);
  expect(ledger.transitionChangeset(a, ["proposed"], "done", { approvedAt: D1 + HOUR }, D1 + 5 * HOUR)).toBe(true); // 4 h
  const b = add(D1 + 1000);
  expect(ledger.transitionChangeset(b, ["proposed"], "done", { approvedAt: D1 }, D1 + 2 * HOUR)).toBe(true); // 2 h
  add(D2);
  add(Date.UTC(2025, 0, 1)); // before the window
  const legs = ledger.legsOf(a);
  const leg = (key: string) => legs.find((l) => l.key === key)!.id;
  expect(ledger.transitionLeg(leg("expand"), ["held"], "queued", { startedAt: D1 + 3 * HOUR }, D1 + 3 * HOUR)).toBe(true); // held 3 h
  expect(ledger.transitionLeg(leg("consumer:web"), ["held"], "failed", { startedAt: D1 + 1 * HOUR }, D1 + HOUR)).toBe(true); // held 1 h
  expect(ledger.transitionLeg(leg("contract"), ["held"], "skipped", {}, D1 + HOUR)).toBe(true);

  const c = metricsSnapshot(db, SINCE, NOW).changesets!;
  expect(c.months).toEqual([{ month: "2026-11", byState: { done: 2, proposed: 1 } }]);
  expect(c.total).toEqual({ changesets: 3, byState: { done: 2, proposed: 1 } });
  expect(c.medianHoursApprovedToDone).toBe(3); // 4 and 2
  expect(c.medianHoursLegHeld).toBe(2); // 3 and 1
  expect(c.legFailureByRole.consumer).toEqual({ legs: 3, failed: 1, rate: 1 / 3 });
  expect(c.legFailureByRole.expand!.failed).toBe(0);
  expect(c.skippedContractLegs).toBe(1);
});

test("S.5 compat cells by result and W5 proposals stopped by the compatibility step", () => {
  const { ledger, db, add } = csFixture();
  add(D1);
  const cell = (api: string, result: "pass" | "fail" | "unavailable", at: number) =>
    ledger.cellPut({ consumer: "web", consumerSha: "s", api, contractHash: "c", env: "dev", policyHash: "p", provider: "api", providerSha: "ps", result, at });
  cell("a", "pass", D1);
  cell("b", "pass", D1);
  cell("c", "fail", D1);
  cell("d", "unavailable", D1);
  cell("e", "pass", SINCE - 1000); // before the window
  const st = (from: string, to: string, reason: string, at: number) => ledger.recordEvent("deploy_state", { at, data: { id: 1, from, to, reason } });
  st("checking", "failed", "the compatibility check failed: web (consumer) does not work with orders in dev", D1);
  st("checking", "failed", "the revision check failed", D1);
  st("checking", "failed", "the compatibility check failed (boom)", D2);
  const c = metricsSnapshot(db, SINCE, NOW).changesets!;
  expect(c.cells).toEqual({ total: 4, pass: 2, fail: 1, unavailable: 1 });
  expect(c.deploysRefusedByCompat).toBe(2);
});

test("S.5 the text carries the change-set lines and --json is the same data", () => {
  const { db, add } = csFixture();
  add(D1);
  const s = metricsSnapshot(db, SINCE, NOW);
  const text = renderText(s);
  expect(text).toContain("change-sets per month");
  expect(text).toContain("2026-11");
  expect(text).toContain("leg failure by role");
  expect(JSON.parse(JSON.stringify(s)).changesets).toEqual(s.changesets);
});

test("P0 T8: metrics tokens leave out direct and directTokens has them (A6)", () => {
  const { ledger, db } = spendFixture();
  const before = metricsSnapshot(db, SINCE, NOW).spend!;
  const r: Reading = { input: 700, output: 0, cacheRead: 9000, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
  ledger.bookSpend({ at: D1 + 2000, provider: "claude", sdkSessionId: "direct:x", runKey: "direct:x", seq: 1, rule: "metered", source: "direct", workClass: "interactive", spent: r, booked: r, streamed: false, apiCalls: 1, subagentCalls: 0 });
  const s = metricsSnapshot(db, SINCE, NOW).spend!;
  expect(s.total.tokens).toBe(before.total.tokens);
  expect(s.total.spendShare).toEqual(before.total.spendShare);
  expect(s.total.cacheReadShare).toBe(before.total.cacheReadShare);
  expect(s.days[0]!.tokens).toBe(before.days[0]!.tokens);
  expect(s.total.directTokens).toBe(9700);
  expect(s.days[0]!.directTokens).toBe(9700);
  expect(before.total.directTokens).toBe(0);
});
