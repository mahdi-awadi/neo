import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { metricsSnapshot, openReadonly, renderText } from "../tools/metrics-snapshot";
import {
  sumModelUsage,
  addTokens,
  codexUsageTokens,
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

test("sumModelUsage sums entries and tolerates bad input", () => {
  expect(
    sumModelUsage({
      a: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 7 },
      b: { inputTokens: 1, outputTokens: 2 },
      bad: "x",
    }),
  ).toEqual({ input: 11, output: 7, cacheRead: 100, cacheCreation: 7 });
  expect(sumModelUsage(undefined)).toBeUndefined();
  expect(sumModelUsage({})).toBeUndefined();
  expect(sumModelUsage({ a: { inputTokens: NaN, outputTokens: "3" } })).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  const t = { input: 1, output: 1, cacheRead: 1, cacheCreation: 1 };
  expect(addTokens(undefined, undefined)).toBeUndefined();
  expect(addTokens(t, t)).toEqual({ input: 2, output: 2, cacheRead: 2, cacheCreation: 2 });
});

test("codexUsageTokens maps cached input to cacheRead", () => {
  expect(codexUsageTokens({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, cache_write_input_tokens: 2 })).toEqual({
    input: 10,
    output: 3,
    cacheRead: 4,
    cacheCreation: 2,
  });
  expect(codexUsageTokens(null)).toBeUndefined();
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
