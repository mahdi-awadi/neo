import { test, expect, describe } from "bun:test";
import { openLedger, type Ledger, type SpendInput } from "../src/engine/ledger";
import type { Reading, Usage } from "../src/engine/spend";

const DAY = 86_400_000;
const mem = (): Ledger => openLedger(":memory:");

const usage = (input: number, output: number, cacheRead: number, cacheWrite: number, costUsd = 0): Usage => ({
  input, output, cacheRead, cacheCreation: cacheWrite, write1h: 0, write5m: cacheWrite, costUsd,
});
const reading = (u: Usage, byModel: Record<string, Usage> = {}): Reading => ({ ...u, byModel });

/** A spend row with a spent amount and the session's booked total after it. */
function row(o: Partial<Omit<SpendInput, "spent" | "booked">> & { spent?: Usage; booked?: Usage } = {}): SpendInput {
  const spent = reading(o.spent ?? usage(10, 5, 100, 20, 0.5));
  const { spent: _s, booked: _b, ...rest } = o;
  return {
    at: 1000, provider: "claude", sdkSessionId: "s1", runKey: "r1", seq: 1, rule: "turn",
    source: "neo", workClass: "interactive", streamed: false, apiCalls: 2, subagentCalls: 0,
    ...rest,
    spent,
    booked: reading(o.booked ?? o.spent ?? usage(10, 5, 100, 20, 0.5)),
  };
}

describe("F.2 spend journal", () => {
  test("bookSpend inserts one row and returns its id", () => {
    const led = mem();
    const a = led.bookSpend(row());
    const b = led.bookSpend(row({ seq: 2 }));
    expect(b).toBe(a + 1);
    expect(led.spendIn({ since: 0, until: 5000 }).length).toBe(2);
  });

  test("bookSpend is atomic with the surrounding transaction", () => {
    const led = mem();
    expect(() =>
      led.transaction(() => {
        led.bookSpend(row());
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(led.spendIn({ since: 0, until: 5000 })).toEqual([]);
  });

  test("bookedTotal returns the newest row's reading for the session", () => {
    const led = mem();
    expect(led.bookedTotal("s1")).toBeUndefined();
    led.bookSpend(row({ booked: usage(1, 1, 1, 1, 0.1) }));
    led.bookSpend(row({ seq: 2, booked: usage(5, 6, 7, 8, 0.9) }));
    led.bookSpend(row({ sdkSessionId: "s2", booked: usage(99, 99, 99, 99, 9) }));
    const r = led.bookedTotal("s1")!;
    expect(r).toMatchObject({ input: 5, output: 6, cacheRead: 7, cacheCreation: 8, costUsd: 0.9 });
    expect(led.bookedTotal("nope")).toBeUndefined();
  });

  test("spendIn respects its bounds (inclusive) and its folder", () => {
    const led = mem();
    led.bookSpend(row({ at: 100, folder: "/a", workClass: "background", source: "loop", firstCall: { tools: 3 } }));
    led.bookSpend(row({ at: 200, folder: "/b", seq: 2 }));
    led.bookSpend(row({ at: 300, folder: "/a", seq: 3 }));
    expect(led.spendIn({ since: 100, until: 200 }).map((r) => r.at)).toEqual([100, 200]);
    expect(led.spendIn({ since: 0, until: 1000, folder: "/a" }).map((r) => r.at)).toEqual([100, 300]);
    const first = led.spendIn({ since: 0, until: 150 })[0]!;
    expect(first).toMatchObject({
      workClass: "background", source: "loop", input: 10, output: 5, cacheRead: 100, cacheWrite: 20,
      cacheWrite1h: 0, cacheWrite5m: 20, total: 135, costUsd: 0.5, folder: "/a", sdkSessionId: "s1",
      firstCall: { tools: 3 },
    });
    expect(led.spendIn({ since: 200, until: 200 })[0]!.firstCall).toBeUndefined();
  });

  test("costUsdIn sums the proxy over the bounds", () => {
    const led = mem();
    expect(led.costUsdIn(0, 1000)).toBe(0);
    led.bookSpend(row({ at: 100, spent: usage(1, 1, 1, 1, 0.25) }));
    led.bookSpend(row({ at: 200, seq: 2, spent: usage(1, 1, 1, 1, 0.5) }));
    led.bookSpend(row({ at: 900, seq: 3, spent: usage(1, 1, 1, 1, 4) }));
    expect(led.costUsdIn(0, 300)).toBeCloseTo(0.75);
  });

  test("spendByLimitWindow reads rows by the 5h or the 7d reset", () => {
    const led = mem();
    led.bookSpend(row({ w5hReset: 5000, w7dReset: 70000 }));
    led.bookSpend(row({ seq: 2, w5hReset: 6000, w7dReset: 70000 }));
    led.bookSpend(row({ seq: 3 }));
    expect(led.spendByLimitWindow("five_hour", 5000).length).toBe(1);
    expect(led.spendByLimitWindow("seven_day", 70000).length).toBe(2);
    expect(led.spendByLimitWindow("seven_day", 1)).toEqual([]);
    expect(led.spendByLimitWindow("overage", 5000)).toEqual([]);
  });

  test("spendSums groups by class and source in SQL and equals the row sums", () => {
    const led = mem();
    const fc = (input: number, cacheRead: number, cacheWrite: number) => ({ input, cacheRead, cacheWrite });
    led.bookSpend(row({ at: 100, source: "dispatch", workClass: "background", w5hReset: 5000, firstCall: fc(5, 900, 10) }));
    led.bookSpend(row({ at: 200, seq: 2, source: "dispatch", workClass: "background", w5hReset: 5000 }));
    led.bookSpend(row({ at: 300, seq: 3, source: "loop", workClass: "background", w5hReset: 6000, spent: usage(1, 1, 1, 1, 1) }));
    led.bookSpend(row({ at: 400, seq: 4, source: "neo", workClass: "interactive", w5hReset: 5000 }));
    const all = led.spendSums({ since: 0, until: 1000 });
    expect(all).toHaveLength(3);
    const d = all.find((g) => g.source === "dispatch")!;
    expect(d).toMatchObject({ workClass: "background", entries: 2, total: 270, cacheRead: 200, inputSide: 270 - 10, freshStarts: 1, freshCacheRead: 900, freshInputSide: 915 });
    const rows = led.spendIn({ since: 0, until: 1000 });
    expect(all.reduce((n, g) => n + g.total, 0)).toBe(rows.reduce((n, r) => n + r.total, 0));
    expect(led.spendSums({ since: 150, until: 350 }).reduce((n, g) => n + g.entries, 0)).toBe(2);
    expect(led.spendSums({ since: 0, until: 1000, folder: "/nope" })).toEqual([]);
    expect(led.spendSums({ limitWindow: "five_hour", resetsAt: 5000 }).reduce((n, g) => n + g.entries, 0)).toBe(3);
    expect(led.spendSums({ limitWindow: "seven_day", resetsAt: 5000 })).toEqual([]);
  });

  test("freshByCarrier joins the first calls to the order's dispatch_start carrier", () => {
    const led = mem();
    const fc = (input: number, cacheRead: number, cacheWrite: number) => ({ input, cacheRead, cacheWrite });
    led.recordEvent("dispatch_start", { orderId: "o1", at: 50, data: { carrier: "system" } });
    led.recordEvent("dispatch_start", { orderId: "o2", at: 50, data: { carrier: "brief" } });
    led.bookSpend(row({ at: 100, orderId: "o1", source: "dispatch", firstCall: fc(10, 90, 0) }));
    led.bookSpend(row({ at: 110, orderId: "o2", source: "dispatch", sdkSessionId: "s2", firstCall: fc(50, 50, 0) }));
    led.bookSpend(row({ at: 120, orderId: "o2", source: "dispatch", sdkSessionId: "s3", firstCall: fc(50, 150, 0) }));
    led.bookSpend(row({ at: 130, orderId: "o9", source: "review", sdkSessionId: "s4", firstCall: fc(10, 0, 0) }));
    led.bookSpend(row({ at: 140, orderId: "o2", source: "dispatch", sdkSessionId: "s5" }));
    const got = led.freshByCarrier(0, 1000).sort((a, b) => a.carrier.localeCompare(b.carrier));
    expect(got).toEqual([
      { carrier: "brief", source: "dispatch", starts: 2, cacheRead: 200, inputSide: 300 },
      { carrier: "system", source: "dispatch", starts: 1, cacheRead: 90, inputSide: 100 },
      { carrier: "unknown", source: "review", starts: 1, cacheRead: 0, inputSide: 10 },
    ]);
  });

  test("orderTokens and loopRunTokens sum their rows, undefined without rows", () => {
    const led = mem();
    expect(led.orderTokens("o1")).toBeUndefined();
    expect(led.loopRunTokens(7)).toBeUndefined();
    led.bookSpend(row({ orderId: "o1", loopRunId: 7, spent: usage(1, 2, 3, 4) }));
    led.bookSpend(row({ seq: 2, orderId: "o1", spent: usage(10, 20, 30, 40) }));
    led.bookSpend(row({ seq: 3, orderId: "o2", loopRunId: 7, spent: usage(100, 200, 300, 400) }));
    expect(led.orderTokens("o1")).toEqual({ input: 11, output: 22, cacheRead: 33, cacheCreation: 44 });
    expect(led.loopRunTokens(7)).toEqual({ input: 101, output: 202, cacheRead: 303, cacheCreation: 404 });
  });

  test("sessionFacts: newest context reading, response count, first and last times", () => {
    const led = mem();
    expect(led.sessionFacts("s1")).toBeUndefined();
    led.bookSpend(row({ at: 100, apiCalls: 2, contextTokens: 1000, model: "m1" }));
    led.bookSpend(row({ at: 300, seq: 2, apiCalls: 3, contextTokens: 5000, model: "m2" }));
    led.bookSpend(row({ at: 400, seq: 3, apiCalls: 4 })); // no context reading: skipped for the context
    led.bookSpend(row({ at: 50, sdkSessionId: "s2", apiCalls: 99, contextTokens: 7 }));
    expect(led.sessionFacts("s1")).toEqual({ contextTokens: 5000, model: "m2", apiCalls: 9, firstAt: 100, lastAt: 400 });
  });

  test("sessionFacts without any context reading still gives the counts", () => {
    const led = mem();
    led.bookSpend(row({ at: 10, apiCalls: 1 }));
    expect(led.sessionFacts("s1")).toEqual({ apiCalls: 1, firstAt: 10, lastAt: 10 });
  });

  test("pruneSpend deletes older rows, keeps newer, returns the count", () => {
    const led = mem();
    led.bookSpend(row({ at: 100 }));
    led.bookSpend(row({ at: 200, seq: 2 }));
    led.bookSpend(row({ at: 300, seq: 3 }));
    expect(led.pruneSpend(300)).toBe(2);
    expect(led.spendIn({ since: 0, until: 1000 }).map((r) => r.at)).toEqual([300]);
    expect(led.pruneSpend(300)).toBe(0);
  });

  test("a hostile string stays data (parameterized SQL)", () => {
    const led = mem();
    const evil = "x'; DROP TABLE spend; --";
    led.bookSpend(row({ sdkSessionId: evil, folder: evil }));
    expect(led.bookedTotal(evil)).toBeDefined();
    expect(led.spendIn({ since: 0, until: 5000, folder: evil }).length).toBe(1);
  });
});

describe("F.2 rate limit samples", () => {
  test("latestRateLimitSamples gives the newest event per type", () => {
    const led = mem();
    expect(led.latestRateLimitSamples()).toEqual([]);
    led.recordEvent("rate_limit_sample", { at: 100, data: { type: "five_hour", utilization: 0.1, resetsAt: 500, status: "allowed" } });
    led.recordEvent("rate_limit_sample", { at: 200, data: { type: "five_hour", utilization: 0.4, resetsAt: 600, status: "allowed_warning" } });
    led.recordEvent("rate_limit_sample", { at: 150, data: { type: "seven_day", utilization: null, resetsAt: 900, status: null } });
    led.recordEvent("other", { at: 999, data: { type: "five_hour" } });
    const got = led.latestRateLimitSamples();
    expect(got.length).toBe(2);
    expect(got.find((g) => g.rateLimitType === "five_hour")).toEqual({
      rateLimitType: "five_hour", utilization: 0.4, resetsAt: 600, status: "allowed_warning",
    });
    expect(got.find((g) => g.rateLimitType === "seven_day")).toEqual({ rateLimitType: "seven_day", resetsAt: 900 });
  });
});

describe("F.2 transcript archives", () => {
  const arch = (o = {}) => ({
    sdkSessionId: "s1", folder: "/a", project: "p", source: "neo", trigger: "precompact", at: 100,
    path: "/data/a.jsonl", state: "copied" as const, sourceBytes: 4096, ...o,
  });
  test("insert, update and archivesBefore round-trip", () => {
    const led = mem();
    const id = led.insertArchive(arch({ orderId: "o1", todoId: 3, facts: { files: 2 } }));
    led.insertArchive(arch({ at: 500, path: "/data/b.jsonl" }));
    led.updateArchive(id, { state: "compressed", bytes: 900, sha256: "abc", preTokens: 100, postTokens: 40, detail: "gz" });
    const old = led.archivesBefore(300);
    expect(old.length).toBe(1);
    expect(old[0]).toMatchObject({
      id, sdkSessionId: "s1", folder: "/a", project: "p", orderId: "o1", todoId: 3, source: "neo", trigger: "precompact",
      at: 100, path: "/data/a.jsonl", state: "compressed", sourceBytes: 4096, bytes: 900, sha256: "abc",
      preTokens: 100, postTokens: 40, facts: { files: 2 }, detail: "gz",
    });
    expect(led.archivesBefore(100)).toEqual([]);
    expect(led.archivesBefore(1000).map((a) => a.path)).toEqual(["/data/a.jsonl", "/data/b.jsonl"]);
  });
  test("archivesBefore leaves out rows already pruned", () => {
    const led = mem();
    const gone = led.insertArchive(arch({ path: "/data/gone.jsonl" }));
    led.insertArchive(arch({ at: 150, path: "/data/kept.jsonl" }));
    led.updateArchive(gone, { state: "pruned" });
    expect(led.archivesBefore(1000).map((a) => a.path)).toEqual(["/data/kept.jsonl"]);
  });
  test("updateArchive with an empty patch changes nothing", () => {
    const led = mem();
    const id = led.insertArchive(arch());
    led.updateArchive(id, {});
    expect(led.archivesBefore(1000)[0]!.state).toBe("copied");
  });
});

describe("F.2 replay", () => {
  const entry = (o = {}) => ({
    cohort: "c1", todoId: 1, label: "L", project: "p", folder: "/a", workKind: "code", size: "quick",
    brief: "do it", baseSha: "b1", policyHash: "ph", verifyMode: "run",
    recorded: { verdict: "ready", tokens: 10 }, addedAt: 100, ...o,
  });
  test("entries upsert, list per cohort, remove, and cohorts() counts", () => {
    const led = mem();
    led.putReplayEntry(entry());
    led.putReplayEntry(entry({ todoId: 2, acceptance: "[]" }));
    led.putReplayEntry(entry({ cohort: "c2", todoId: 1 }));
    led.putReplayEntry(entry({ label: "L2" })); // upsert
    const c1 = led.replayEntries("c1");
    expect(c1.map((e) => e.todoId)).toEqual([1, 2]);
    expect(c1[0]).toMatchObject({ label: "L2", recorded: { verdict: "ready", tokens: 10 }, baseSha: "b1", verifyMode: "run" });
    expect(c1[0]!.acceptance).toBeUndefined();
    expect(c1[1]!.acceptance).toBe("[]");
    expect(led.cohorts()).toEqual([{ cohort: "c1", entries: 2 }, { cohort: "c2", entries: 1 }]);
    led.removeReplayEntry("c1", 1);
    expect(led.replayEntries("c1").map((e) => e.todoId)).toEqual([2]);
  });
  test("runs: start, end, list by cohort and batch", () => {
    const led = mem();
    const a = led.startReplayRun({ batch: "b1", cohort: "c1", todoId: 1, label: "L", harnessSha: "h", harnessCfg: "{}", startedAt: 100 });
    const b = led.startReplayRun({ batch: "b2", cohort: "c1", todoId: 2, harnessSha: "h", harnessCfg: "{}", startedAt: 110 });
    led.startReplayRun({ batch: "b1", cohort: "c2", todoId: 1, harnessSha: "h", harnessCfg: "{}", startedAt: 120 });
    expect(led.replayRuns("c1", "b1")[0]).toMatchObject({ id: a, state: "running", startedAt: 100, label: "L" });
    led.endReplayRun(a, {
      state: "done", orderId: "o9", verdict: "ready", tokens: 77, interventions: 1, minutes: 2.5,
      freshCacheRead: 5, freshInputSide: 6, detail: "ok", endedAt: 200,
    });
    expect(led.replayRuns("c1", "b1")[0]).toMatchObject({
      state: "done", orderId: "o9", verdict: "ready", tokens: 77, interventions: 1, minutes: 2.5,
      freshCacheRead: 5, freshInputSide: 6, detail: "ok", endedAt: 200, harnessSha: "h", harnessCfg: "{}",
    });
    expect(led.replayRuns("c1").map((r) => r.id)).toEqual([a, b]);
    expect(led.replayRuns("c2").length).toBe(1);
  });
  test("cutRunningReplays marks only running runs unavailable", () => {
    const led = mem();
    const a = led.startReplayRun({ batch: "b", cohort: "c", todoId: 1, harnessSha: "h", harnessCfg: "{}", startedAt: 1 });
    const b = led.startReplayRun({ batch: "b", cohort: "c", todoId: 2, harnessSha: "h", harnessCfg: "{}", startedAt: 1 });
    led.endReplayRun(b, { state: "done", endedAt: 2 });
    expect(led.cutRunningReplays(900)).toBe(1);
    const runs = led.replayRuns("c", "b");
    expect(runs.find((r) => r.id === a)).toMatchObject({ state: "unavailable", detail: "cut by a new engine process", endedAt: 900 });
    expect(runs.find((r) => r.id === b)!.state).toBe("done");
    expect(led.cutRunningReplays(901)).toBe(0);
  });
});

describe("F.2 todo replay facts and interventions", () => {
  function fixture(led: Ledger): void {
    // todo 5: two orders over two days. The first has the base, policy and mode; the second the newest verdict.
    led.recordOrder({ id: "o1", source: "neo", folder: "/f", task: "t", chatId: 1, createdAt: 1 * DAY });
    led.setOrderStart("o1", { todoId: 5, baseSha: "base1", policyHash: "pol1", verifyMode: "run" });
    led.recordOutcome("o1", "done", "s", 1 * DAY + 60_000);
    led.setOrderEnd("o1", { verdict: "failed" });
    led.recordOrder({ id: "o2", source: "neo", folder: "/f", task: "t", chatId: 1, createdAt: 2 * DAY });
    led.setOrderStart("o2", { todoId: 5, baseSha: "base2", policyHash: "pol2", verifyMode: "off" });
    led.recordOutcome("o2", "done", "s", 2 * DAY + 10 * 60_000);
    led.setOrderEnd("o2", { verdict: "ready" });
    led.recordOrder({ id: "o3", source: "neo", folder: "/f", task: "t", chatId: 1, createdAt: 3 * DAY });
    led.setOrderStart("o3", { todoId: 6 });
  }
  test("todoReplayFacts", () => {
    const led = mem();
    fixture(led);
    const f = led.todoReplayFacts(5);
    expect(f).toEqual({
      verdict: "ready", baseSha: "base1", policyHash: "pol1", verifyMode: "run",
      orderIds: ["o1", "o2"], minutes: (1 * DAY + 10 * 60_000) / 60_000,
    });
    expect(led.todoReplayFacts(6)).toEqual({ orderIds: ["o3"] });
    expect(led.todoReplayFacts(404)).toEqual({ orderIds: [] });
  });
  test("interventionsFor counts decisions, approval timeouts and approved plans of those orders", () => {
    const led = mem();
    fixture(led);
    expect(led.interventionsFor([])).toBe(0);
    expect(led.interventionsFor(["o1", "o2"])).toBe(0);
    led.openDecision({ kind: "decision", orderId: "o1", question: "q" });
    led.openDecision({ kind: "decision", orderId: "o2", question: "q2" });
    led.openDecision({ kind: "alert", orderId: "o1", question: "alert is not an intervention" });
    led.openDecision({ kind: "decision", orderId: "o3", question: "other order" });
    led.recordEvent("approval_timeout", { orderId: "o2", data: {} });
    led.recordEvent("approval_timeout", { orderId: "o3", data: {} });
    const plan = (path: string, status: "approved" | "draft" | "done", orderId?: string) =>
      led.upsertPlan({
        project: "p", folder: "/f", path, title: path, sha256: path, status, stepsTotal: 0, stepsDone: 0,
        ...(orderId ? { orderId } : {}),
      });
    plan("a.md", "approved", "o1");
    plan("b.md", "draft", "o1"); // never approved: not an intervention
    plan("c.md", "done", "o2");
    plan("d.md", "approved"); // no order link
    expect(led.interventionsFor(["o1", "o2"])).toBe(2 + 1 + 2);
    expect(led.interventionsFor(["o3"])).toBe(2);
  });
});

describe("F.2 attention source", () => {
  test('"docs" is an attention source', () => {
    const led = mem();
    led.insertAttention({ project: "p", folder: "/f", source: "docs", kind: "docs_drift", key: "k", severity: "low", title: "t" }, 1);
    expect(led.attentionProjects("docs")).toEqual(["p"]);
  });
});
