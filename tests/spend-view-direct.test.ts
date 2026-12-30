// P0 T8 (ADR-0113 §5 0.3, A6): the spend view with direct rows: cache figures leave them out, the split and the pace.
import { expect, test } from "bun:test";
import { openLedger, type SpendInput } from "../src/engine/ledger";
import { createSpendBook } from "../src/engine/spend-book";
import { spendView } from "../src/engine/dashboard";
import type { Reading } from "../src/engine/spend";
import type { Pace } from "../src/engine/pace";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const R = NOW / 1000 + 3 * 86_400;
const rd = (input: number, cacheRead = 0): Reading => ({ input, output: 0, cacheRead, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} });
const row = (o: Partial<SpendInput>): SpendInput => ({
  at: NOW - 1000, provider: "claude", sdkSessionId: "s", runKey: "r", seq: 1, rule: "fresh", source: "dispatch", workClass: "background",
  spent: rd(20, 80), booked: rd(20, 80), streamed: false, apiCalls: 1, subagentCalls: 0, w7dReset: R, ...o,
});
const limits = [{ rateLimitType: "seven_day", resetsAt: R, utilization: 0.5 }];

function rig() {
  const ledger = openLedger(":memory:");
  const book = createSpendBook({ ledger, limits: () => [], now: () => NOW });
  return { ledger, book };
}
const view = (b: ReturnType<typeof rig>, pace?: Pace[]) => spendView({ book: b.book, limits, now: NOW, days: 7, ...(pace ? { pace } : {}) });

test("cache shares ignore direct rows (A6)", () => {
  const r = rig();
  r.ledger.bookSpend(row({}));
  r.ledger.bookSpend(row({ runKey: "d", sdkSessionId: "direct:d", source: "direct", workClass: "interactive", agentKind: "main", spent: rd(1, 9000), booked: rd(1, 9000) }));
  expect(view(r)!.cache!.readShare).toBeCloseTo(0.8, 5);
});

test("split gives Neo and direct parts and top three run keys", () => {
  const r = rig();
  r.ledger.bookSpend(row({ spent: rd(100), booked: rd(100) }));
  for (const [k, n, kind] of [["direct:a", 500, "main"], ["direct:b", 900, "fork"], ["direct:c", 300, "main"], ["direct:d", 100, "main"]] as const) {
    r.ledger.bookSpend(row({ runKey: k, sdkSessionId: k, source: "direct", workClass: "interactive", agentKind: kind, project: "eticket-v3", spent: rd(n), booked: rd(n) }));
  }
  const v = view(r)!;
  expect(v.split).toBeDefined();
  expect(v.split!.neo).toBe(100);
  expect(v.split!.direct).toBe(1800);
  expect(v.split!.top.map((t) => t.runKey)).toEqual(["direct:b", "direct:a", "direct:c"]);
  expect(v.split!.top[0]).toMatchObject({ total: 900, forkTotal: 900, source: "direct", project: "eticket-v3" });
});

test("no split without direct rows", () => {
  const r = rig();
  r.ledger.bookSpend(row({}));
  expect(view(r)!.split).toBeUndefined();
});

test("pace in the view only when a share is known", () => {
  const r = rig();
  r.ledger.bookSpend(row({}));
  const p: Pace = { type: "seven_day", share: 0.58, resetsAt: R, sampledAt: NOW, elapsed: 0.5, daysLeft: 2.4, gained24h: 0.18, projected: 1.012 };
  expect(view(r, [p])!.pace).toEqual([p]);
  expect(view(r, [])!.pace).toBeUndefined();
  expect(view(r)!.pace).toBeUndefined();
});

test("provider and origin totals use one bounded interval even without a plan reset", () => {
  const r = rig();
  const hour = 3_600_000;
  const add = (n: number, opts: Partial<SpendInput>) =>
    r.ledger.bookSpend(row({ spent: rd(n), booked: rd(n), w7dReset: undefined, ...opts }));
  add(11, { subagentCalls: 2 });
  add(2, { source: "review", rule: "partial" });
  add(17, { provider: "codex", at: NOW - 2 * hour });
  add(19, { source: "direct", agentKind: "main", at: NOW - 24 * hour });
  add(23, { source: "direct", agentKind: "fork", at: NOW - hour });
  add(5, { source: "direct", agentKind: "helper", at: NOW });
  add(7, { source: "unlabelled" });
  add(1000, { at: NOW - 24 * hour - 1 });
  add(1000, { at: NOW + 1 });
  const observed = spendView({ book: r.book, now: NOW, limits: [], days: 1, maxAgeMs: hour })!.observed!;
  expect(observed).toMatchObject({ since: NOW - 24 * hour, until: NOW });
  expect(observed.rows).toContainEqual(expect.objectContaining({ provider: "claude", source: "neo", tokens: 13, helperCalls: 2, partial: true }));
  expect(observed.rows).toContainEqual(expect.objectContaining({ provider: "claude", source: "direct", tokens: 19, status: "stale" }));
  expect(observed.rows).toContainEqual(expect.objectContaining({ provider: "claude", source: "helper", tokens: 28, lastAt: NOW, status: "recent" }));
  expect(observed.rows).toContainEqual(expect.objectContaining({ provider: "codex", source: "neo", tokens: 17, status: "stale" }));
  expect(observed.rows).toContainEqual(expect.objectContaining({ provider: "claude", source: "unknown", tokens: 7 }));
  expect(observed.rows.reduce((total, s) => total + (s.tokens ?? 0), 0)).toBe(84);
});

test("absent readings and unsupported direct Codex sessions never become a zero or a spend estimate", () => {
  const r = rig();
  const v = view(r)!;
  expect(v.observed!.rows).toContainEqual({ provider: "codex", source: "direct", status: "unsupported" });
  expect(v.observed!.rows).toContainEqual({ provider: "claude", source: "direct", status: "missing" });
  expect(v.observed!.rows.every(s => s.tokens === undefined && s.lastAt === undefined)).toBe(true);
});

test("unattributed rows never inflate the weekly Neo share, and bookkeeping cannot refresh an old reading", () => {
  const r = rig();
  r.ledger.bookSpend(row({ source: "direct", agentKind: "main" }));
  r.ledger.bookSpend(row({ source: "future-source" }));
  r.ledger.bookSpend(row({ source: "dispatch", at: NOW - 4 * 3_600_000 }));
  r.ledger.bookSpend(row({ source: "dispatch", rule: "zeroed", spent: rd(0), at: NOW }));
  const v = view(r)!;
  expect(v.split).toBeUndefined();
  expect(v.observed!.rows).toContainEqual(expect.objectContaining({ source: "unknown", tokens: 100 }));
  expect(v.observed!.rows).toContainEqual(expect.objectContaining({ source: "neo", tokens: 100, status: "stale" }));
});
