import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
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
  expect(s.note).toContain("W3");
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
  expect(s.note).toContain("mergedAgentPrsPerWeek");
  expect(s.note).toContain("W3");
  expect(s.note).not.toContain("W2");
  const text = renderText(s);
  expect(text).toContain("reopenedIncidents: 2");
  expect(text).toContain("W3");
});
