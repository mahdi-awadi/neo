// W4 T8 (ADR-0090): the spend book — the ledger sink and the window queries. AC A.16, the sink half of A.12.
import { test, expect, describe, afterEach } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { createSpendBook, configureSpend, spendSink } from "../src/engine/spend-book";
import type { BookInput, SpendLedger } from "../src/engine/spend-book";
import { configureFaults, createFaultReporter } from "../src/engine/fault";
import type { Reading } from "../src/engine/spend";
import { SPEND_DEFAULTS } from "../src/engine/efficiency-cfg";

const NOW = 1_800_000_000_000;
const rd = (input: number, output = 0, cacheRead = 0, cacheCreation = 0, costUsd = 0): Reading => ({
  input, output, cacheRead, cacheCreation, write1h: 0, write5m: 0, costUsd, byModel: {},
});
const span = (streamed = rd(0)) => ({ streamed, apiCalls: 1, subagentCalls: 0 });
const input = (o: Partial<BookInput> = {}): BookInput => ({
  provider: "claude", sessionId: "s1", runKey: "r1", seq: 1, at: NOW, reading: rd(100, 10), span: span(rd(100, 10)),
  first: true, labels: { source: "dispatch", workClass: "background" }, ...o,
});
const mk = (limits: Array<{ rateLimitType?: string; resetsAt?: number }> = [], ledger?: SpendLedger) => {
  const l = openLedger(":memory:");
  const book = createSpendBook({ ledger: ledger ?? l, limits: () => limits, now: () => NOW });
  return { l, book };
};

describe("book", () => {
  test("a fresh first reading books the reading and writes every label", () => {
    const { l, book } = mk();
    const d = book.book(input({ labels: { source: "loop", workClass: "background", folder: "/f", project: "p", orderId: "o1", todoId: 3, loopRunId: 4 } }));
    expect(d.rule).toBe("fresh");
    const rows = l.spendIn({ since: 0, until: NOW });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "loop", workClass: "background", folder: "/f", project: "p", orderId: "o1", todoId: 3, input: 100, output: 10, total: 110 });
    expect(l.loopRunTokens(4)?.input).toBe(100);
  });

  test("the booked-total lookup happens only on a first resumed reading", () => {
    const { l, book } = mk();
    book.book(input({ sessionId: "src", reading: rd(1000, 100), span: span(rd(50)) }));
    let lookups = 0;
    const spy: SpendLedger = { ...l, bookedTotal: (s) => (lookups++, l.bookedTotal(s)) } as SpendLedger;
    const b2 = createSpendBook({ ledger: spy, limits: () => [], now: () => NOW });
    const first = b2.book(input({ sessionId: "s2", resumedFrom: "src", reading: rd(1200, 120), span: span(rd(200, 20)) }));
    expect(lookups).toBe(1);
    expect(first.rule).toBe("continued");
    expect(first.spent.input).toBe(200);
    b2.book(input({ sessionId: "s2", resumedFrom: "src", seq: 2, first: false, previous: first.booked, reading: rd(1300, 130) }));
    b2.book(input({ sessionId: "f1", reading: rd(5) }));
    expect(lookups).toBe(1);
  });

  test("a partial span books the streamed tally and keeps the booked total at the last reading", () => {
    const { l, book } = mk();
    const d = book.book(input({ reading: undefined, first: false, previous: rd(100), span: span(rd(7, 3)) }));
    expect(d.rule).toBe("partial");
    expect(d.booked.input).toBe(100);
    expect(l.spendIn({ since: 0, until: NOW })[0]).toMatchObject({ input: 7, output: 3 });
  });

  test("resets come from limits(), only while in the future", () => {
    const future = NOW / 1000 + 600;
    const past = NOW / 1000 - 600;
    const { l, book } = mk([{ rateLimitType: "five_hour", resetsAt: future }, { rateLimitType: "seven_day", resetsAt: past }]);
    book.book(input());
    expect(l.spendByLimitWindow("five_hour", future)).toHaveLength(1);
    expect(l.spendByLimitWindow("seven_day", past)).toHaveLength(0);
  });

  test("firstCall is written on the first entry only", () => {
    const { l, book } = mk();
    const s = { ...span(), firstCall: { input: 5, cacheRead: 900, cacheWrite: 10 } };
    book.book(input({ span: s }));
    const d = book.book(input({ seq: 2, first: false, previous: rd(100, 10), reading: rd(150, 20), span: s }));
    expect(d.rule).toBe("next");
    const rows = l.spendIn({ since: 0, until: NOW });
    expect(rows[0]!.firstCall).toEqual({ input: 5, cacheRead: 900, cacheWrite: 10 });
    expect(rows[1]!.firstCall).toBeUndefined();
  });
});

describe("firstCall on resumed queries (review 4)", () => {
  test("a resumed query's first entry does not store firstCall (its cache share is not a fresh start)", () => {
    const { l, book } = mk();
    book.book(input({ sessionId: "src", reading: rd(1000, 100), span: span(rd(50)) }));
    const s = { ...span(rd(200, 20)), firstCall: { input: 5, cacheRead: 900, cacheWrite: 10 } };
    book.book(input({ sessionId: "s2", resumedFrom: "src", reading: rd(1200, 120), span: s }));
    const rows = l.spendIn({ since: 0, until: NOW });
    expect(rows.find((r) => r.sdkSessionId === "s2")!.firstCall).toBeUndefined();
  });
});

describe("a ledger that throws on insert", () => {
  afterEach(() => configureFaults(createFaultReporter({ log: (l) => console.error(l) }, { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 })));
  test("returns the delta and reports one fault per process", () => {
    const logs: string[] = [];
    configureFaults(createFaultReporter({ log: (l) => logs.push(l) }, { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 }));
    const { l } = mk();
    const bad = { ...l, bookSpend: () => { throw new Error("disk full"); } } as SpendLedger;
    const book = createSpendBook({ ledger: bad, limits: () => [], now: () => NOW });
    const a = book.book(input());
    const b = book.book(input({ seq: 2, first: false, previous: a.booked, reading: rd(200, 20) }));
    expect(a.rule).toBe("fresh");
    expect(a.spent.input).toBe(100);
    expect(b.rule).toBe("next");
    expect(b.spent.input).toBe(100);
    expect(logs.filter((x) => x.includes("spend.book"))).toHaveLength(1);
  });
});

describe("repeated booking failures (review 18)", () => {
  afterEach(() => configureFaults(createFaultReporter({ log: (l) => console.error(l) }, { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 })));
  test("after N failures in a row the book is failing and reports the hold once; a booking that works ends it", () => {
    const logs: string[] = [];
    configureFaults(createFaultReporter({ log: (l) => logs.push(l) }, { dedupeMs: 0, maxAlertsPerHour: 0, companyHandoff: false, maxHandoffsPerHour: 0 }));
    const { l } = mk();
    let broken = true;
    const flaky = { ...l, bookSpend: (r: never) => { if (broken) throw new Error("disk full"); return l.bookSpend(r); } } as SpendLedger;
    const book = createSpendBook({ ledger: flaky, limits: () => [], now: () => NOW, holdAfter: 3 });
    expect(book.failing()).toBe(false);
    book.book(input());
    book.book(input({ seq: 2 }));
    expect(book.failing()).toBe(false);
    book.book(input({ seq: 3 }));
    expect(book.failing()).toBe(true);
    book.book(input({ seq: 4 }));
    expect(logs.filter((x) => x.includes("spend.book"))).toHaveLength(2); // the first failure, and the hold; not one per failure
    broken = false;
    book.book(input({ seq: 5 }));
    expect(book.failing()).toBe(false);
    expect(l.spendIn({ since: 0, until: NOW })).toHaveLength(1);
  });
  test("the default limit comes from the spend config", () => {
    const { l } = mk();
    const bad = { ...l, bookSpend: () => { throw new Error("x"); } } as SpendLedger;
    const book = createSpendBook({ ledger: bad, limits: () => [], now: () => NOW });
    for (let i = 0; i < SPEND_DEFAULTS.sinkFailureHold - 1; i++) book.book(input({ seq: i + 1 }));
    expect(book.failing()).toBe(false);
    book.book(input({ seq: 99 }));
    expect(book.failing()).toBe(true);
  });
});

describe("queries", () => {
  const seed = (book: ReturnType<typeof mk>["book"]) => {
    const fc = { input: 10, cacheRead: 800, cacheWrite: 50 };
    book.book(input({ sessionId: "a", reading: rd(100, 10, 500, 40), span: { ...span(), firstCall: fc }, labels: { source: "dispatch", workClass: "background", orderId: "o1", folder: "/f" } }));
    book.book(input({ sessionId: "b", at: NOW + 1, reading: rd(20, 5), labels: { source: "company", workClass: "interactive", orderId: "o1", folder: "/g" } }));
    book.book(input({ sessionId: "c", at: NOW + 2, first: false, previous: rd(0), reading: rd(30, 0, 200), labels: { source: "dispatch", workClass: "background", folder: "/f" } }));
  };

  test("window sums by class and source, the cache figures and the fresh starts", () => {
    const { book } = mk();
    seed(book);
    const w = book.window({ since: 0, until: NOW + 10 });
    expect(w.entries).toBe(3);
    expect(w.total).toBe(650 + 25 + 230);
    expect(w.byClass).toEqual({ interactive: 25, background: 880 });
    expect(w.bySource).toEqual({ dispatch: 880, company: 25 });
    expect(w.cacheRead).toBe(700);
    expect(w.inputSide).toBe(100 + 500 + 40 + 20 + 30 + 200);
    expect(w.freshStarts).toBe(1);
    expect(w.freshCacheRead).toBe(800);
    expect(w.freshInputSide).toBe(860);
    expect(w.lastFiveHours).toBeUndefined();
    expect(book.window({ since: 0, until: NOW + 10, folder: "/g" }).entries).toBe(1);
  });

  test("an empty window is all zeros", () => {
    const { book } = mk();
    expect(book.window({ since: 0, until: 1 })).toMatchObject({ total: 0, entries: 0, byClass: { interactive: 0, background: 0 }, freshStarts: 0 });
  });

  test("inLimitWindow groups by the reported reset", () => {
    const r5 = NOW / 1000 + 100;
    const { book } = mk([{ rateLimitType: "five_hour", resetsAt: r5 }, { rateLimitType: "seven_day", resetsAt: r5 + 1000 }]);
    seed(book);
    const w5 = book.inLimitWindow("five_hour", r5);
    expect(w5.entries).toBe(3);
    expect(w5.lastFiveHours).toBeUndefined();
    expect(book.inLimitWindow("seven_day", r5 + 1000).entries).toBe(3);
    expect(book.inLimitWindow("seven_day", r5).entries).toBe(0);
  });

  test("with no 5-hour sample the last 5 hours are used and the result is flagged", () => {
    const { l, book } = mk();
    seed(book);
    const later = createSpendBook({ ledger: l, limits: () => [], now: () => NOW + 10 });
    const w = later.inLimitWindow("five_hour", 0);
    expect(w.lastFiveHours).toBe(true);
    expect(w.entries).toBe(3);
    expect(later.inLimitWindow("seven_day", 0).lastFiveHours).toBeUndefined();
  });

  test("costUsdIn, orderTokens and sessionFacts delegate to the ledger", () => {
    const { book } = mk();
    book.book(input({ sessionId: "z", reading: rd(10, 5, 0, 0, 0.5), span: { ...span(), context: { tokens: 321, model: "m1" }, apiCalls: 2 }, labels: { source: "dispatch", workClass: "background", orderId: "o9" } }));
    expect(book.costUsdIn(0, NOW)).toBeCloseTo(0.5);
    expect(book.orderTokens("o9")).toEqual({ input: 10, output: 5, cacheRead: 0, cacheCreation: 0 });
    expect(book.orderTokens("none")).toBeUndefined();
    expect(book.sessionFacts("z")).toEqual({ contextTokens: 321, model: "m1", responses: 2, firstAt: NOW, lastAt: NOW });
    expect(book.sessionFacts("none")).toBeUndefined();
  });
});

describe("the sums are done in SQL (review 7)", () => {
  test("window and inLimitWindow never load the journal rows; freshByCarrier delegates", () => {
    const { l } = mk();
    const boom = () => { throw new Error("rows loaded"); };
    const spy = { ...l, spendIn: boom, spendByLimitWindow: boom } as unknown as SpendLedger;
    const book = createSpendBook({ ledger: spy, limits: () => [], now: () => NOW });
    l.bookSpend({ at: NOW, provider: "claude", sdkSessionId: "s", runKey: "r", seq: 1, rule: "fresh", source: "dispatch", workClass: "background",
      spent: rd(10, 5, 100, 20), booked: rd(10, 5, 100, 20), streamed: true, apiCalls: 1, subagentCalls: 0, w5hReset: NOW / 1000 + 60,
      firstCall: { input: 10, cacheRead: 100, cacheWrite: 20 } });
    expect(book.window({ since: 0, until: NOW + 1 }).total).toBe(135);
    expect(book.window({ since: 0, until: NOW + 1 })).toMatchObject({ cacheRead: 100, inputSide: 130, freshStarts: 1, freshCacheRead: 100, freshInputSide: 130 });
    expect(book.inLimitWindow("five_hour", NOW / 1000 + 60).total).toBe(135);
    expect(book.freshByCarrier(0, NOW + 1)).toEqual([{ carrier: "unknown", source: "dispatch", starts: 1, cacheRead: 100, inputSide: 130 }]);
  });
});

describe("the boot registry", () => {
  test("is re-exported", () => {
    const { book } = mk();
    configureSpend(book);
    expect(spendSink()).toBe(book);
    configureSpend(undefined);
    expect(spendSink()).toBeUndefined();
  });
});
