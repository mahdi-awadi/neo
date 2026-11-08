import { describe, test, expect } from "bun:test";
import {
  spendDelta,
  partialDelta,
  modelUsageReading,
  codexReading,
  sumReadings,
  readingTotal,
  createStreamTally,
  CODEX_INPUT_INCLUDES_CACHED,
  type Reading,
  type Usage,
} from "../src/engine/spend";
import { totalTokens } from "../src/engine/session-runner";

const u = (o: Partial<Usage> = {}): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, ...o });
const r = (o: Partial<Usage> = {}, byModel: Record<string, Usage> = {}): Reading => ({ ...u(o), byModel });
const NONE = r();

describe("spendDelta (A.1)", () => {
  test("1 zeroed: nothing spent, booked unchanged", () => {
    const prev = r({ input: 5, costUsd: 1 });
    const d = spendDelta({ provider: "claude", reading: NONE, streamed: NONE, first: false, resumed: false, previous: prev });
    expect(d.rule).toBe("zeroed");
    expect(readingTotal(d.spent)).toBe(0);
    expect(d.booked).toEqual(prev);
    const d2 = spendDelta({ provider: "claude", reading: NONE, streamed: NONE, first: true, resumed: false });
    expect(d2.booked).toEqual(NONE);
  });

  test("2 turn: codex books the reading", () => {
    const reading = r({ input: 10, output: 2 });
    const d = spendDelta({ provider: "codex", reading, streamed: NONE, first: false, resumed: true, previous: r({ input: 99 }) });
    expect(d.rule).toBe("turn");
    expect(d.spent).toEqual(reading);
    expect(d.booked).toEqual(reading);
  });

  test("3 next: reading minus previous, per model, USD follows", () => {
    const prev = r({ input: 10, output: 5, costUsd: 1 }, { a: u({ input: 10, output: 5, costUsd: 1 }) });
    const reading = r({ input: 30, output: 9, cacheRead: 4, costUsd: 2.5 }, {
      a: u({ input: 20, output: 6, costUsd: 1.5 }),
      b: u({ input: 10, output: 3, cacheRead: 4, costUsd: 1 }),
    });
    const d = spendDelta({ provider: "claude", reading, streamed: NONE, first: false, resumed: false, previous: prev });
    expect(d.rule).toBe("next");
    expect(d.spent).toMatchObject({ input: 20, output: 4, cacheRead: 4, costUsd: 1.5 });
    expect(d.spent.byModel.a).toEqual(u({ input: 10, output: 1, costUsd: 0.5 }));
    expect(d.spent.byModel.b).toEqual(u({ input: 10, output: 3, cacheRead: 4, costUsd: 1 })); // new model counts from 0
    expect(d.booked).toEqual(reading);
  });

  test("4 reset: a count below previous books the whole reading", () => {
    const prev = r({ input: 100, output: 50 });
    const reading = r({ input: 20, output: 60 });
    const d = spendDelta({ provider: "claude", reading, streamed: NONE, first: false, resumed: false, previous: prev });
    expect(d.rule).toBe("reset");
    expect(d.spent).toEqual(reading);
    expect(d.booked).toEqual(reading);
  });

  test("reset also fires when only cost falls", () => {
    const d = spendDelta({ provider: "claude", reading: r({ input: 9, costUsd: 0.5 }), streamed: NONE, first: false, resumed: false, previous: r({ input: 5, costUsd: 1 }) });
    expect(d.rule).toBe("reset");
  });

  test("5 fresh: first, not resumed", () => {
    const reading = r({ input: 7, output: 1, costUsd: 0.1 });
    const d = spendDelta({ provider: "claude", reading, streamed: NONE, first: true, resumed: false });
    expect(d.rule).toBe("fresh");
    expect(d.spent).toEqual(reading);
    expect(d.booked).toEqual(reading);
  });

  test("6 unknown_base: first, resumed, no previous: spend is the streamed tally", () => {
    const reading = r({ input: 1000, output: 100 }, { m: u({ input: 1000, output: 100 }) });
    const streamed = r({ input: 30, output: 10 }, { m: u({ input: 30, output: 10 }) });
    const d = spendDelta({ provider: "claude", reading, streamed, first: true, resumed: true });
    expect(d.rule).toBe("unknown_base");
    expect(d.spent).toEqual(streamed);
    expect(d.booked).toEqual(reading);
  });

  test("6 unknown_base: the streamed tally carries the reading's cost prorated by tokens (the meter counts it once)", () => {
    const reading = r({ input: 900, output: 100, costUsd: 2 }, { m: u({ input: 900, output: 100, costUsd: 2 }) });
    const streamed = r({ input: 90, output: 10 }, { m: u({ input: 90, output: 10 }) });
    const d = spendDelta({ provider: "claude", reading, streamed, first: true, resumed: true });
    expect(d.rule).toBe("unknown_base");
    expect(d.spent.costUsd).toBeCloseTo(0.2);
    expect(d.spent.input).toBe(90);
    expect(d.booked.costUsd).toBe(2);
    // The streamed tally never exceeds the reading: the share is capped at 1.
    const big = spendDelta({ provider: "claude", reading: r({ input: 10, costUsd: 1 }), streamed: r({ input: 50 }), first: true, resumed: true });
    expect(big.spent.costUsd).toBe(1);
  });

  test("7 continued: difference exactly equal to the streamed total", () => {
    const prev = r({ input: 100, output: 10 }, { m: u({ input: 100, output: 10 }) });
    const reading = r({ input: 150, output: 20 }, { m: u({ input: 150, output: 20 }) });
    const streamed = r({ input: 50, output: 10 }); // total 60 == 170 - 110
    const d = spendDelta({ provider: "claude", reading, streamed, first: true, resumed: true, previous: prev });
    expect(d.rule).toBe("continued");
    expect(d.spent).toMatchObject({ input: 50, output: 10 });
    expect(d.spent.byModel.m).toEqual(u({ input: 50, output: 10 }));
    expect(d.booked).toEqual(reading);
  });

  test("8 restarted: reading above previous but the difference is below the streamed total", () => {
    const prev = r({ input: 100, output: 10 });
    const reading = r({ input: 120, output: 12 }); // diff 22
    const streamed = r({ input: 100, output: 10 }); // total 110
    const d = spendDelta({ provider: "claude", reading, streamed, first: true, resumed: true, previous: prev });
    expect(d.rule).toBe("restarted");
    expect(d.spent).toEqual(reading);
    expect(d.booked).toEqual(reading);
  });

  test("restarted when a count is below previous", () => {
    const d = spendDelta({ provider: "claude", reading: r({ input: 5, output: 500 }), streamed: NONE, first: true, resumed: true, previous: r({ input: 50 }) });
    expect(d.rule).toBe("restarted");
  });
});

describe("partialDelta", () => {
  test("books the tally; booked stays at the last result's reading (the CLI's saved total excludes the aborted turn)", () => {
    const prev = r({ input: 10 }, { m: u({ input: 10 }) });
    const tally = r({ input: 4, output: 2 }, { m: u({ input: 4, output: 2 }) });
    const d = partialDelta(prev, tally);
    expect(d.rule).toBe("partial");
    expect(d.spent).toEqual(tally);
    expect(d.booked).toEqual(prev);
  });
  test("no previous: booked is empty, never the tally", () => {
    const tally = r({ input: 4 });
    expect(partialDelta(undefined, tally).booked).toEqual(NONE);
  });
  test("a resume after a partial is 'continued', not 'restarted' (history is not booked twice)", () => {
    const prev = r({ input: 100, output: 10 });
    const partial = partialDelta(prev, r({ input: 20 }));
    const next = spendDelta({ provider: "claude", reading: r({ input: 150, output: 10 }), streamed: r({ input: 50 }), first: true, resumed: true, previous: partial.booked });
    expect(next.rule).toBe("continued");
    expect(next.spent.input).toBe(50);
  });
});

describe("modelUsageReading", () => {
  test("sums entries under the canonical id; cost is total_cost_usd", () => {
    const got = modelUsageReading(
      {
        "claude-opus[1m]": { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, cacheCreationEphemeral1hInputTokens: 1, cacheCreationEphemeral5mInputTokens: 3, costUSD: 0.4, canonicalModel: "claude-opus-5" },
        "claude-haiku": { inputTokens: 1, outputTokens: 1, costUSD: 0.1 },
      },
      0.55,
    )!;
    expect(got).toMatchObject({ input: 11, output: 3, cacheRead: 3, cacheCreation: 4, write1h: 1, write5m: 3, costUsd: 0.55 });
    expect(Object.keys(got.byModel).sort()).toEqual(["claude-haiku", "claude-opus-5"]);
    expect(got.byModel["claude-opus-5"]).toEqual(u({ input: 10, output: 2, cacheRead: 3, cacheCreation: 4, write1h: 1, write5m: 3, costUsd: 0.4 }));
  });
  test("tag dropped without canonicalModel; same model keys merge", () => {
    const got = modelUsageReading({ "m[1m]": { inputTokens: 1 }, m: { inputTokens: 2 } }, 0)!;
    expect(got.byModel.m.input).toBe(3);
  });
  test("junk fields count 0; no usable entry is undefined", () => {
    const got = modelUsageReading({ m: { inputTokens: "x", outputTokens: -3, costUSD: NaN } }, "bad")!;
    expect(got).toMatchObject({ input: 0, output: 0, costUsd: 0 });
    expect(modelUsageReading(undefined, 1)).toBeUndefined();
    expect(modelUsageReading({}, 1)).toBeUndefined();
    expect(modelUsageReading({ m: null, n: 4 }, 1)).toBeUndefined();
  });
});

describe("sumReadings", () => {
  test("absent sides pass through; sums per model", () => {
    const a = r({ input: 1 }, { m: u({ input: 1 }) });
    expect(sumReadings(undefined, undefined)).toBeUndefined();
    expect(sumReadings(a, undefined)).toBe(a);
    expect(sumReadings(a, a)!.byModel.m.input).toBe(2);
  });
});

describe("stream tally (A.2)", () => {
  const msg = (id: string | undefined, usage: Record<string, number>, mainThread = true, model = "m") => ({ id, model, mainThread, usage });

  test("one id counts once with the largest value of each field", () => {
    const t = createStreamTally();
    t.add(msg("a", { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 }));
    t.add(msg("a", { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 2 }));
    const s = t.take();
    expect(s.streamed).toMatchObject({ input: 10, output: 20, cacheRead: 5 });
    expect(s.apiCalls).toBe(1);
    expect(s.streamed.byModel.m).toMatchObject({ input: 10, output: 20 });
  });

  test("a helper frame counts toward subagentCalls and the total, never the context", () => {
    const t = createStreamTally();
    t.add(msg("a", { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 }));
    t.add(msg("h", { input_tokens: 1000 }, false, "sub"));
    const s = t.take();
    expect(s.apiCalls).toBe(1);
    expect(s.subagentCalls).toBe(1);
    expect(s.streamed.input).toBe(1010);
    expect(s.context).toEqual({ tokens: 16, model: "m" });
  });

  test("no id counts once each", () => {
    const t = createStreamTally();
    t.add(msg(undefined, { input_tokens: 3 }));
    t.add(msg(undefined, { input_tokens: 3 }));
    const s = t.take();
    expect(s.streamed.input).toBe(6);
    expect(s.apiCalls).toBe(2);
  });

  test("context is the last main-thread call", () => {
    const t = createStreamTally();
    t.add(msg("a", { input_tokens: 1 }));
    t.add(msg("b", { input_tokens: 2, cache_read_input_tokens: 3 }, true, "m2"));
    t.add(msg("h", { input_tokens: 99 }, false));
    expect(t.take().context).toEqual({ tokens: 5, model: "m2" });
  });

  test("pending is true after a message and false after take; take clears the span", () => {
    const t = createStreamTally();
    expect(t.pending()).toBe(false);
    t.add(msg("a", { input_tokens: 1 }));
    expect(t.pending()).toBe(true);
    t.take();
    expect(t.pending()).toBe(false);
    const s = t.take();
    expect(s.streamed.input).toBe(0);
    expect(s.apiCalls).toBe(0);
    expect(s.context).toBeUndefined();
  });

  test("a repeated id after take is a new span entry", () => {
    const t = createStreamTally();
    t.add(msg("a", { input_tokens: 5 }));
    t.take();
    t.add(msg("a", { input_tokens: 5 }));
    expect(t.take().streamed.input).toBe(5);
  });

  test("firstCall is given once, for the first main-thread call", () => {
    const t = createStreamTally();
    t.add(msg("h", { input_tokens: 9 }, false));
    t.add(msg("a", { input_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 }));
    t.add(msg("b", { input_tokens: 8 }));
    expect(t.take().firstCall).toEqual({ input: 4, cacheRead: 3, cacheWrite: 2, model: "m" });
    t.add(msg("c", { input_tokens: 1 }));
    expect(t.take().firstCall).toBeUndefined();
  });

  test("junk usage values count 0", () => {
    const t = createStreamTally();
    t.add(msg("a", { input_tokens: Number.NaN, output_tokens: -4, cache_read_input_tokens: 2 }));
    expect(t.take().streamed).toMatchObject({ input: 0, output: 0, cacheRead: 2 });
  });
});

describe("codexReading (A.3)", () => {
  const usage = { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 5, output_tokens: 7 };
  test("the documented constant is a boolean", () => {
    expect(typeof CODEX_INPUT_INCLUDES_CACHED).toBe("boolean");
  });
  test("input includes cached: net of cache read", () => {
    expect(codexReading(usage, true)).toEqual(r({ input: 40, cacheRead: 60, cacheCreation: 5, output: 7 }));
  });
  test("input excludes cached: input as reported", () => {
    expect(codexReading(usage, false)).toEqual(r({ input: 100, cacheRead: 60, cacheCreation: 5, output: 7 }));
  });
  test("clamped at 0", () => {
    expect(codexReading({ input_tokens: 10, cached_input_tokens: 30 }, true)!.input).toBe(0);
  });
  test("default follows the constant", () => {
    expect(codexReading(usage)!.input).toBe(CODEX_INPUT_INCLUDES_CACHED ? 40 : 100);
  });
  test("junk gives undefined; junk fields count 0", () => {
    expect(codexReading(undefined)).toBeUndefined();
    expect(codexReading("x")).toBeUndefined();
    expect(codexReading({ input_tokens: "a", output_tokens: 3 }, true)).toEqual(r({ output: 3 }));
  });
});

describe("readingTotal", () => {
  test("equals totalTokens for the same numbers; absent is 0", () => {
    const x = r({ input: 1, output: 2, cacheRead: 3, cacheCreation: 4, write1h: 9, write5m: 9, costUsd: 5 });
    expect(readingTotal(x)).toBe(10);
    expect(readingTotal(x)).toBe(totalTokens({ input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }));
    expect(readingTotal(undefined)).toBe(0);
  });
});
