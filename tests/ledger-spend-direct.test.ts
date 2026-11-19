// P0 T2: ledger v32, direct rows in the one journal (spec §3.1, §4).
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openLedger } from "../src/engine/ledger";
import type { SpendInput } from "../src/engine/ledger";
import { migrate, MIGRATIONS, LATEST_LEDGER_VERSION } from "../src/engine/ledger-migrations";
import type { Reading } from "../src/engine/spend";

const rd = (input: number): Reading => ({ input, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} });
const row = (o: Partial<SpendInput> = {}): SpendInput => ({
  at: 1000, provider: "claude", sdkSessionId: "s1", runKey: "r1", seq: 1, rule: "fresh", source: "dispatch", workClass: "background",
  spent: rd(100), booked: rd(100), streamed: false, apiCalls: 1, subagentCalls: 0, ...o,
});

test("LATEST_LEDGER_VERSION is at least 32", () => {
  expect(LATEST_LEDGER_VERSION).toBeGreaterThanOrEqual(32);
});

test("v32 adds agent_kind and agent_type and keeps old rows", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((m) => m.version <= 31) });
  db.run(
    `INSERT INTO spend (at, provider, sdk_session_id, run_key, seq, rule, source, work_class, input, output, cache_read, cache_write,
       cache_write_1h, cache_write_5m, total, cost_usd, reading, by_model, streamed, api_calls, subagent_calls)
     VALUES (1, 'claude', 's', 'r', 1, 'fresh', 'dispatch', 'background', 5, 0, 0, 0, 0, 0, 5, 0, '{}', '{}', 0, 1, 0)`,
  );
  migrate(db, { path: ":memory:" });
  const cols = (db.query("PRAGMA table_info(spend)").all() as Array<{ name: string }>).map((c) => c.name);
  expect(cols).toContain("agent_kind");
  expect(cols).toContain("agent_type");
  const r = db.query("SELECT total, agent_kind FROM spend").get() as { total: number; agent_kind: string | null };
  expect(r).toEqual({ total: 5, agent_kind: null });
  const idx = (db.query("PRAGMA index_list(spend)").all() as Array<{ name: string }>).map((i) => i.name);
  expect(idx).toContain("idx_spend_run_key");
});

test("bookSpend stores agent kind and type", () => {
  const led = openLedger(":memory:");
  led.bookSpend(row({ source: "direct", agentKind: "fork", agentType: "Explore" }));
  led.bookSpend(row({ runKey: "r2", sdkSessionId: "s2" }));
  const rows = led.spendIn({ since: 0, until: 5000 });
  expect(rows[0]).toMatchObject({ agentKind: "fork", agentType: "Explore" });
  expect(rows[1].agentKind).toBeUndefined();
});

test("spendSums excludeSources leaves out direct rows", () => {
  const led = openLedger(":memory:");
  led.bookSpend(row());
  led.bookSpend(row({ runKey: "d", sdkSessionId: "d", source: "direct", agentKind: "main" }));
  const f = { since: 0, until: 5000 };
  expect(led.spendSums(f).map((s) => s.source).sort()).toEqual(["direct", "dispatch"]);
  expect(led.spendSums(f, { excludeSources: ["direct"] }).map((s) => s.source)).toEqual(["dispatch"]);
  expect(led.spendSums({ limitWindow: "five_hour", resetsAt: 9 }, { excludeSources: ["direct"] })).toEqual([]);
});

test("spendTop ranks run keys in a limit window and sums forks", () => {
  const led = openLedger(":memory:");
  const w = { w5hReset: 900 };
  led.bookSpend(row({ runKey: "a", sdkSessionId: "a", project: "pa", spent: rd(100), ...w }));
  led.bookSpend(row({ runKey: "b", seq: 1, sdkSessionId: "b", source: "direct", agentKind: "main", spent: rd(300), ...w }));
  led.bookSpend(row({ runKey: "b", seq: 2, sdkSessionId: "b", source: "direct", agentKind: "fork", spent: rd(50), ...w }));
  led.bookSpend(row({ runKey: "c", sdkSessionId: "c", spent: rd(999), w5hReset: 111 }));
  const top = led.spendTop({ limitWindow: "five_hour", resetsAt: 900 }, 5);
  expect(top.map((t) => t.runKey)).toEqual(["b", "a"]);
  expect(top[0]).toMatchObject({ source: "direct", total: 350, forkTotal: 50 });
  expect(top[1]).toMatchObject({ source: "dispatch", project: "pa", total: 100, forkTotal: 0 });
  expect(led.spendTop({ since: 0, until: 5000 }, 1).map((t) => t.runKey)).toEqual(["c"]);
});

test("latestRateLimitShares returns the newest sample with a number per type", () => {
  const led = openLedger(":memory:");
  expect(led.latestRateLimitShares()).toEqual([]);
  led.recordEvent("rate_limit_sample", { at: 100, data: { type: "five_hour", utilization: 0.1, resetsAt: 500, status: "allowed" } });
  led.recordEvent("rate_limit_sample", { at: 200, data: { type: "five_hour", utilization: null, resetsAt: 600, status: null } });
  led.recordEvent("rate_limit_sample", { at: 150, data: { type: "seven_day", utilization: null, resetsAt: 900, status: null } });
  expect(led.latestRateLimitShares()).toEqual([{ rateLimitType: "five_hour", utilization: 0.1, resetsAt: 500, status: "allowed" }]);
});
