import { test, expect } from "bun:test";
import { totalTokens } from "../src/engine/session-runner";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { verifiedStats, verifiedLine } from "../src/engine/verify-metrics";
import type { Claim, OrderVerdict, Verification } from "../src/engine/verdict";

const tok = (n: number) => ({ input: n, output: n, cacheRead: 0, cacheCreation: 0 }); // totalTokens = 2n (cache counted: see the totalTokens test)
const claim = (status: Claim["status"]): Claim => ({ status, summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] });

function add(
  led: Ledger, id: string, o: { todo?: number; created?: number; ended?: number; verdict?: OrderVerdict; claim?: Claim["status"]; n?: number },
) {
  led.recordOrder({ id, source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: o.created ?? 100 });
  led.recordOutcome(id, "done", "s", o.ended ?? 200);
  if (o.todo !== undefined) led.setOrderStart(id, { todoId: o.todo });
  led.setOrderEnd(id, {
    ...(o.claim ? { claim: claim(o.claim) } : {}), ...(o.verdict ? { verdict: o.verdict } : {}),
    ...(o.n !== undefined ? { tokens: tok(o.n) } : {}),
  });
}
const review = (led: Ledger, orderId: string, todoId: number, n: number) => {
  const v: Verification & { folder: string; project: string; todoId?: number } = {
    orderId, folder: "/f", project: "p", todoId, trigger: "settle", workKind: "feature", required: ["checks"],
    headSha: "h", envId: "e", result: "pass", reason: "ok", evidence: [], findings: [], tokens: tok(n), startedAt: 1, endedAt: 2,
  };
  led.recordVerification(v);
};

// Tokens counted with totalTokens (input + output + cache read + cache creation); tok(n) = 2n.
// A (todo 1): a1 failed (claimed ready) 2*10=20; a2 ready 2*15=30 + its review 2*5=10  -> 60
// B (todo 2): b1 unreported, 2*25=50                                                    -> 50
// C (todo 3): c1 ready 2*20=40                                                          -> 40
// total 150; solved A + C = 2; tokensPerSolved 75; solved-only (60+40)/2 = 50.
function fixture(led: Ledger) {
  add(led, "a1", { todo: 1, verdict: "failed", claim: "ready", n: 10 });
  add(led, "a2", { todo: 1, verdict: "ready", claim: "ready", n: 15 });
  review(led, "a2", 1, 5);
  add(led, "b1", { todo: 2, verdict: "unreported", n: 25 });
  add(led, "c1", { todo: 3, verdict: "ready", claim: "ready", n: 20 });
}

test("AC 1.12.1 the fixture, by hand", () => {
  const led = openLedger(":memory:");
  fixture(led);
  expect(verifiedStats(led, { since: 0, until: 1000 })).toEqual({
    todos: 3, solved: 2, unreported: 1, claimMismatch: 1, orders: 4,
    totalTokens: 150, tokensPerSolved: 75, solvedOnlyTokensPerSolved: 50,
  });
});

test("AC 1.12.2 retries count once, no-todo orders and other windows/folders are outside", () => {
  const led = openLedger(":memory:");
  fixture(led);
  add(led, "x1", { verdict: "ready", claim: "ready", n: 1000 }); // no todo
  add(led, "x2", { todo: 9, created: 5000, ended: 5100, verdict: "ready", claim: "ready", n: 1000 }); // created after the window
  const s = verifiedStats(led, { since: 0, until: 1000 });
  expect(s.todos).toBe(3);
  expect(s.totalTokens).toBe(150);
  expect(verifiedStats(led, { folder: "/other", since: 0, until: 1000 }).todos).toBe(0);
});

test("cohort is by order creation: created in the window, ended after it, still counts", () => {
  const led = openLedger(":memory:");
  add(led, "l1", { todo: 4, created: 900, ended: 5000, verdict: "ready", claim: "ready", n: 10 });
  expect(verifiedStats(led, { since: 0, until: 1000 }).solved).toBe(1);
});

test("claimMismatch counts a ready claim with another verdict, not a missing claim", () => {
  const led = openLedger(":memory:");
  add(led, "m1", { todo: 1, verdict: "stale", claim: "ready", n: 1 });
  add(led, "m2", { todo: 2, verdict: "unreported" });
  add(led, "m3", { todo: 3, verdict: "no_change_needed", claim: "no_change_needed", n: 1 });
  const s = verifiedStats(led, { since: 0, until: 1000 });
  expect(s.claimMismatch).toBe(1);
  expect(s.solved).toBe(1); // no_change_needed solves
  expect(s.unreported).toBe(1);
});

test("an empty cohort gives nulls, not NaN", () => {
  const s = verifiedStats(openLedger(":memory:"), { since: 0, until: 1000 });
  expect(s).toEqual({ todos: 0, solved: 0, unreported: 0, claimMismatch: 0, orders: 0, totalTokens: 0, tokensPerSolved: null, solvedOnlyTokensPerSolved: null });
  expect(verifiedLine(s)).toContain("0/0");
  expect(verifiedLine(s)).toContain("n/a");
});

test("a todo solved on retry is not unreported even if an earlier order was", () => {
  const led = openLedger(":memory:");
  add(led, "r1", { todo: 1, created: 100, ended: 200, verdict: "unreported", n: 1 });
  add(led, "r2", { todo: 1, created: 300, ended: 400, verdict: "ready", claim: "ready", n: 1 });
  const s = verifiedStats(led, { since: 0, until: 1000 });
  expect(s).toMatchObject({ todos: 1, solved: 1, unreported: 0 });
});

test("verifiedLine is one line with LTR-isolated numbers", () => {
  const led = openLedger(":memory:");
  fixture(led);
  const line = verifiedLine(verifiedStats(led, { since: 0, until: 1000 }));
  expect(line).not.toContain("\n");
  expect(line).toContain("2/3");
  expect(line).toContain("75");
  expect(line).toContain("50");
  expect(line).toMatch(/⁦.*⁩/); // LRI ... PDI around numbers
});

test("totalTokens counts input, output, cache read and cache creation (spec §6.9)", () => {
  expect(totalTokens({ input: 1, output: 2, cacheRead: 30, cacheCreation: 400 })).toBe(433);
  expect(totalTokens(undefined)).toBe(0);
});

// ── W4 T24 (A.14): order tokens from the spend journal ─────────────────────────────────────────────────────────
import type { Reading, Usage } from "../src/engine/spend";

const use = (n: number): Usage => ({ input: n, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0 });
const book = (led: Ledger, orderId: string, n: number, seq = 1) =>
  led.bookSpend({
    at: 150, provider: "claude", sdkSessionId: `s-${orderId}`, runKey: `r-${orderId}`, seq, rule: "fresh", source: "neo", workClass: "background",
    orderId, spent: { ...use(n), byModel: {} } as Reading, booked: { ...use(n), byModel: {} } as Reading, streamed: false, apiCalls: 1, subagentCalls: 0,
  });

test("A.14 an order with journal rows takes its tokens from the journal; the others count as uncorrected", () => {
  const led = openLedger(":memory:");
  fixture(led);
  // a2 is booked (journal 1000, its review included): replaces its outcome 30 + review 10. a1, b1, c1 stay raw.
  book(led, "a2", 600);
  book(led, "a2", 400, 2);
  const s = verifiedStats(led, { since: 0, until: 1000 });
  // A: a1 20 + a2 1000 = 1020; B 50; C 40 -> total 1110
  expect(s.totalTokens).toBe(1110);
  expect(s.tokensPerSolved).toBe(555);
  expect(s.solvedOnlyTokensPerSolved).toBe((1020 + 40) / 2);
  expect(s.uncorrected).toBe(3);
  expect(verifiedLine(s)).toContain("\u20663\u2069 uncorrected");
});

test("A.14 with every order booked there is no uncorrected field and the line does not mention it", () => {
  const led = openLedger(":memory:");
  fixture(led);
  for (const id of ["a1", "a2", "b1", "c1"]) book(led, id, 10);
  const s = verifiedStats(led, { since: 0, until: 1000 });
  expect("uncorrected" in s).toBe(false);
  expect(s.totalTokens).toBe(40);
  expect(verifiedLine(s)).not.toContain("uncorrected");
});

test("A.14 a reader without orderTokens, or a ledger with no journal rows, gives the old figure", () => {
  const led = openLedger(":memory:");
  fixture(led);
  const { orderTokens: _o, ...plain } = led;
  expect(verifiedStats(plain as never, { since: 0, until: 1000 }).totalTokens).toBe(150);
  expect("uncorrected" in verifiedStats(led, { since: 0, until: 1000 })).toBe(false);
});

test("missing verdicts count tasks once and stay separate from a reported failure or an unreported verdict", () => {
  const led = openLedger(":memory:");
  add(led, "no1", { todo: 1 });
  add(led, "no2", { todo: 1 });
  add(led, "try", { todo: 2 });
  add(led, "retry", { todo: 2, verdict: "ready" });
  add(led, "fail", { todo: 3, verdict: "failed" });
  add(led, "missing-report", { todo: 4, verdict: "unreported" });
  add(led, "outside", { todo: 5, created: 1100, ended: 1200 });
  const result = verifiedStats(led, { since: 0, until: 1000 });
  expect(result).toMatchObject({ todos: 4, orders: 6, solved: 1, withoutVerdict: 1, unreported: 1 });
  expect(verifiedLine(result)).toContain("\u20661\u2069 without verdict");
});
