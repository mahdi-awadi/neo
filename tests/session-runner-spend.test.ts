import { test, expect, afterEach } from "bun:test";
import { runOrder, resetSpendUnlabelledNotes, SUBAGENT_REFUSED_PREFIX, type RunHandlers, type RunDeps } from "../src/engine/session-runner";
import { spendDelta, partialDelta, type Reading } from "../src/engine/spend";
import { configureSpend, spendSink, type BookInput, type SpendSink, type SpendLabels } from "../src/engine/spend-sink";
import type { Order } from "../src/types";

const order = (): Order => ({ id: "o1", source: "neo", folder: "/tmp", task: "do it", chatId: 1, createdAt: 1 });
const LABELS: SpendLabels = { source: "dispatch", workClass: "interactive" };

afterEach(() => {
  configureSpend(undefined);
  resetSpendUnlabelledNotes();
});

function mu(input: number, output = 0, cacheRead = 0, cacheCreation = 0, costUSD = 0) {
  return { "claude-x": { inputTokens: input, outputTokens: output, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheCreation, costUSD } };
}
const result = (modelUsage: unknown, cost: number, session = "s1") => ({ type: "result", subtype: "success", result: "done", total_cost_usd: cost, modelUsage, session_id: session });
const assistant = (id: string | undefined, input: number, output = 0, parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { id, model: "claude-x", content: [{ type: "text", text: "hi" }], usage: { input_tokens: input, output_tokens: output } },
});
const fakeQuery = (...msgs: unknown[]) => (() => (async function* () { for (const m of msgs) yield m; })()) as never;

interface Booked { input: BookInput; rule: string; spentTotal: number }
/** A sink that mirrors the real one's rules; `bookedBySession` is the ledger's booked total per session. */
function fakeSink(bookedBySession: Record<string, Reading> = {}) {
  const entries: Booked[] = [];
  const sink: SpendSink = {
    book(e) {
      const previous = e.first && e.resumedFrom ? bookedBySession[e.resumedFrom] : e.previous;
      const delta = e.reading
        ? spendDelta({ provider: e.provider, reading: e.reading, streamed: e.span.streamed, first: e.first, resumed: !!e.resumedFrom, previous })
        : partialDelta(previous, e.span.streamed, e.completed === true);
      if (delta.rule !== "zeroed") {
        const s = delta.spent;
        entries.push({ input: e, rule: delta.rule, spentTotal: s.input + s.output + s.cacheRead + s.cacheCreation });
      }
      return delta;
    },
  };
  return { sink, entries };
}
const reading = (input: number, output = 0, cacheRead = 0, cacheCreation = 0, costUsd = 0): Reading => ({
  input, output, cacheRead, cacheCreation, write1h: 0, write5m: 0, costUsd, byModel: {},
});

function handlers(over: Partial<RunHandlers> = {}) {
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onEvent: (kind, data) => void events.push({ kind, data }), ...over };
  return { h, events };
}
const total = (t?: { input: number; output: number; cacheRead: number; cacheCreation: number }) => (t ? t.input + t.output + t.cacheRead + t.cacheCreation : 0);
const deps = (query: unknown, sink: SpendSink, extra: Partial<RunDeps> = {}): RunDeps => ({ query: query as never, spend: { labels: LABELS, sink }, ...extra });

test("A.4 a fresh query with two results books two entries that sum to the last reading", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(
    assistant("m1", 100, 10), assistant("m1", 100, 10), // one response streamed as two blocks
    result(mu(100, 10, 0, 0, 0.5), 0.5),
    assistant("m2", 30, 5),
    result(mu(130, 15, 0, 0, 0.8), 0.8),
  );
  const { h } = handlers();
  const r = await runOrder(order(), h, deps(q, sink));
  expect(entries.map((e) => e.rule)).toEqual(["fresh", "next"]);
  expect(entries.map((e) => e.input.seq)).toEqual([1, 2]);
  expect(entries[0]!.input.runKey).toBe(entries[1]!.input.runKey);
  expect(entries[0]!.input.span.streamed.input).toBe(100); // one id counts once
  expect(entries[0]!.spentTotal + entries[1]!.spentTotal).toBe(145);
  expect(r.tokens).toEqual({ input: 130, output: 15, cacheRead: 0, cacheCreation: 0 });
  expect(r.costUsd).toBeCloseTo(0.8);
  expect(r.spendRule).toBe("fresh");
  expect(entries[0]!.input.labels).toEqual(LABELS);
  expect(entries[0]!.input.first).toBe(true);
  expect(entries[1]!.input.first).toBe(false);
});

test("A.5 a resumed query books only what it added to the source session's booked total", async () => {
  const { sink, entries } = fakeSink({ parent: reading(1000, 100) });
  const q = fakeQuery(assistant("m1", 40), result(mu(1040, 100, 0, 0, 0.4), 0.4, "parent"));
  const r = await runOrder(order(), handlers().h, deps(q, sink, { resume: "parent" }));
  expect(entries.map((e) => [e.rule, e.spentTotal])).toEqual([["continued", 40]]);
  expect(entries[0]!.input.resumedFrom).toBe("parent");
  expect(total(r.tokens)).toBe(40);
});

test("A.5 a fork books from the parent's booked total and keeps its own session id", async () => {
  const { sink, entries } = fakeSink({ parent: reading(1000, 100) });
  const q = fakeQuery(assistant("m1", 25), result(mu(1025, 100), 0.1, "fork-1"));
  const r = await runOrder(order(), handlers().h, deps(q, sink, { resume: "parent", forkSession: true }));
  expect(entries.map((e) => [e.rule, e.spentTotal, e.input.sessionId])).toEqual([["continued", 25, "fork-1"]]);
  expect(total(r.tokens)).toBe(25);
});

test("A.5 a restarted query (the reading fell below the booked total) books its reading", async () => {
  const { sink, entries } = fakeSink({ parent: reading(5000, 500) });
  const q = fakeQuery(assistant("m1", 60), result(mu(60, 10), 0.1));
  const r = await runOrder(order(), handlers().h, deps(q, sink, { resume: "parent" }));
  expect(entries.map((e) => [e.rule, e.spentTotal])).toEqual([["restarted", 70]]);
  expect(total(r.tokens)).toBe(70);
});

test("A.5 an unknown base books the streamed tally", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(assistant("m1", 50, 5), result(mu(900, 90), 0.1));
  const r = await runOrder(order(), handlers().h, deps(q, sink, { resume: "never-booked" }));
  expect(entries.map((e) => [e.rule, e.spentTotal])).toEqual([["unknown_base", 55]]);
  expect(total(r.tokens)).toBe(55);
});

test("A.5 a zeroed final result books nothing and keeps the run's tokens", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(assistant("m1", 100), result(mu(100), 0.2), result(mu(0), 0));
  const r = await runOrder(order(), handlers().h, deps(q, sink));
  expect(entries.map((e) => e.rule)).toEqual(["fresh"]);
  expect(r.tokens).toEqual({ input: 100, output: 0, cacheRead: 0, cacheCreation: 0 });
});

test("A.6 a throw after streamed messages books one partial entry", async () => {
  const { sink, entries } = fakeSink();
  const q = (() => (async function* () {
    yield assistant("m1", 70, 7);
    throw new Error("killed");
  })()) as never;
  const { h, events } = handlers();
  const r = await runOrder(order(), h, deps(q, sink));
  expect(entries.map((e) => [e.rule, e.spentTotal, e.input.reading])).toEqual([["partial", 77, undefined]]);
  expect(total(r.tokens)).toBe(77);
  expect(events.some((e) => e.kind === "session_interrupted")).toBe(true);
});

test("A.6 messages streamed after the last result are booked as a partial entry", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(assistant("m1", 100), result(mu(100), 0.1), assistant("m2", 20));
  const r = await runOrder(order(), handlers().h, deps(q, sink));
  expect(entries.map((e) => [e.rule, e.spentTotal])).toEqual([["fresh", 100], ["partial", 20]]);
  expect(entries[1]!.input.seq).toBe(2);
  expect(total(r.tokens)).toBe(120);
});

test("a Codex run with two turns books two turn entries", async () => {
  const { sink, entries } = fakeSink();
  const usage = (i: number, o: number) => ({ input_tokens: i, cached_input_tokens: 0, output_tokens: o });
  const client = {
    startThread: () => ({
      id: "t1",
      runStreamed: async () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "t1" };
          yield { type: "turn.completed", usage: usage(10, 2) };
          yield { type: "turn.completed", usage: usage(20, 4) };
        })(),
      }),
    }),
    resumeThread: () => { throw new Error("unexpected"); },
  };
  const r = await runOrder(order(), handlers().h, { provider: "codex", codexFactory: (async () => client) as never, spend: { labels: LABELS, sink } });
  expect(entries.map((e) => [e.rule, e.spentTotal, e.input.provider, e.input.seq])).toEqual([["turn", 12, "codex", 1], ["turn", 24, "codex", 2]]);
  expect(total(r.tokens)).toBe(36);
  expect(r.spendRule).toBe("turn");
});

test("onUsage gets mainThread false for a frame with parent_tool_use_id", async () => {
  const seen: Array<[string | undefined, boolean | undefined]> = [];
  const q = fakeQuery(assistant("m1", 5), assistant("m2", 5, 0, "toolu_1"), result(mu(10), 0));
  await runOrder(order(), handlers({ onUsage: (m, _u, main) => void seen.push([m, main]) }).h, { query: q });
  expect(seen).toEqual([["claude-x", true], ["claude-x", false]]);
});

test("P.8 firstCall is the first main-thread message, not a helper's", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(
    assistant("h1", 999, 0, "toolu_1"),
    { type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "claude-x", content: [], usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } },
    assistant("m2", 50),
    result(mu(1100, 0), 0.1),
  );
  const r = await runOrder(order(), handlers().h, deps(q, sink));
  expect(r.firstCall).toEqual({ input: 7, cacheRead: 3, cacheWrite: 2, model: "claude-x" });
  expect(entries[0]!.input.span.firstCall).toEqual(r.firstCall!);
});

test("K.8 task_started, task_progress and task_notification each pulse onHeartbeat once", async () => {
  for (const subtype of ["task_started", "task_progress", "task_notification"]) {
    let beats = 0;
    const q = fakeQuery({ type: "system", subtype, task_id: "t1", session_id: "s1" });
    await runOrder(order(), handlers({ onHeartbeat: () => void beats++ }).h, { query: q });
    expect(beats).toBe(1);
  }
});

test("S.5 a helper spawn the CLI refuses records one subagent_refused event", async () => {
  const q = fakeQuery(
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Agent", input: { prompt: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: `${SUBAGENT_REFUSED_PREFIX} (3). Wait for one to finish.` }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: `${SUBAGENT_REFUSED_PREFIX} (in a file)` }] } },
  );
  const { h, events } = handlers();
  await runOrder(order(), h, { query: q });
  expect(events.filter((e) => e.kind === "subagent_refused")).toHaveLength(1);
});

test("no sink and no resume: the result matches today's for a single fresh result", async () => {
  const q = fakeQuery(assistant("m1", 10), result(mu(10, 2, 3, 4, 0.01), 0.01));
  const r = await runOrder(order(), handlers().h, { query: q });
  expect(r.tokens).toEqual({ input: 10, output: 2, cacheRead: 3, cacheCreation: 4 });
  expect(r.costUsd).toBe(0.01);
  expect(spendSink()).toBeUndefined();
});

test("a result without modelUsage books nothing: no tokens, cost 0 (the SDK total is not a fallback)", async () => {
  const q = fakeQuery({ type: "result", subtype: "success", result: "ok", total_cost_usd: 0.25, session_id: "s" });
  const r = await runOrder(order(), handlers().h, { query: q });
  expect(r.costUsd).toBe(0);
  expect(r.tokens).toBeUndefined();
});

test("no deps.spend: the boot sink gets the unlabelled labels and one spend_unlabelled event per source and day", async () => {
  const { sink, entries } = fakeSink();
  configureSpend(sink);
  const q = fakeQuery(assistant("m1", 10), result(mu(10), 0, "s1"), assistant("m2", 5), result(mu(15), 0, "s1"));
  const { h, events } = handlers();
  await runOrder(order(), h, { query: q });
  await runOrder(order(), h, { query: q });
  expect(entries.every((e) => e.input.labels.source === "unlabelled" && e.input.labels.workClass === "background")).toBe(true);
  expect(entries).toHaveLength(4);
  expect(events.filter((e) => e.kind === "spend_unlabelled")).toHaveLength(1);
});

test("labelled runs record no spend_unlabelled event", async () => {
  const { sink } = fakeSink();
  const { h, events } = handlers();
  await runOrder(order(), h, deps(fakeQuery(assistant("m1", 10), result(mu(10), 0)), sink));
  expect(events.some((e) => e.kind === "spend_unlabelled")).toBe(false);
});

test("a throwing sink never breaks the run: the run's numbers stay right and the fault is reported once", async () => {
  const sink: SpendSink = { book() { throw new Error("db locked"); } };
  const q = fakeQuery(assistant("m1", 10), result(mu(10), 0.1), assistant("m2", 5), result(mu(15), 0.2));
  const { h, events } = handlers();
  const r = await runOrder(order(), h, deps(q, sink));
  expect(r.ok).toBe(true);
  expect(total(r.tokens)).toBe(15);
  expect(events.filter((e) => e.kind === "spend_sink_error")).toHaveLength(1);
});

test("review 19: a result with no usable modelUsage books the streamed span as a partial that grows the booked total", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(assistant("m1", 100, 10), result(undefined, 3), assistant("m2", 20), result(mu(120, 10, 0, 0, 3.5), 3.5));
  const r = await runOrder(order(), handlers().h, deps(q, sink));
  // The span of the unreadable result is booked; the next reading is booked as the difference from it, so nothing is booked twice.
  expect(entries.map((e) => [e.rule, e.spentTotal])).toEqual([["partial", 110], ["next", 20]]);
  expect(entries[0]!.input.completed).toBe(true);
  expect(total(r.tokens)).toBe(130);
});

test("review 19: an aborted span is not 'completed', so the booked total stays at the last reading", async () => {
  const { sink, entries } = fakeSink();
  const q = fakeQuery(assistant("m1", 100), result(mu(100), 0.1), assistant("m2", 20));
  await runOrder(order(), handlers().h, deps(q, sink));
  expect(entries[1]!.input.completed).toBeUndefined();
});

test("review 19: the run's cost never falls back to the SDK's cumulative total; it is 0 with a note when nothing was booked", async () => {
  const { sink, entries } = fakeSink();
  const { h, events } = handlers();
  const turns: number[] = [];
  const q = fakeQuery(result(undefined, 7.5));
  const r = await runOrder(order(), { ...h, onTurnComplete: (t) => void turns.push(t.costUsd) }, deps(q, sink));
  expect(entries).toEqual([]);
  expect(r.costUsd).toBe(0);
  expect(turns).toEqual([0]);
  expect(events.find((e) => e.kind === "spend_cost_unbooked")?.data).toEqual({ sdkTotalCostUsd: 7.5 });
  const ok = handlers();
  const r2 = await runOrder(order(), ok.h, deps(fakeQuery(assistant("m1", 10), result(mu(10, 0, 0, 0, 0.25), 0.25)), fakeSink().sink));
  expect(r2.costUsd).toBeCloseTo(0.25);
  expect(ok.events.some((e) => e.kind === "spend_cost_unbooked")).toBe(false);
});

// ---- review 20: Codex cut turn note, the budget-stop line --------------------------------------------------------------
const codexUse = (input: number, output: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: output });
const codexFactory = (events: unknown[], thrown?: Error) => {
  const thread = { id: "t1", runStreamed: async () => ({ events: (async function* () { for (const e of events) yield e; if (thrown) throw thrown; })() }) };
  return (async () => ({ startThread: () => thread, resumeThread: () => thread })) as never;
};

test("review 20: a Codex turn cut before turn.completed says in the result line that its tokens are not counted", async () => {
  const { CODEX_CUT_TURN_NOTE } = await import("../src/engine/session-runner");
  const cut = await runOrder(order(), handlers().h, {
    provider: "codex", codexFactory: codexFactory([{ type: "item.completed", item: { type: "agent_message", text: "half done" } }], new Error("killed")),
  });
  expect(cut.summary).toContain("half done");
  expect(cut.summary).toContain(CODEX_CUT_TURN_NOTE);
  const done = await runOrder(order(), handlers().h, {
    provider: "codex", codexFactory: codexFactory([{ type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: "turn.completed", usage: codexUse(10, 2) }]),
  });
  expect(done.summary).toBe("ok");
});

test("review 20: the budget-stop line names the real config path", async () => {
  const stop = { ...result(mu(10), 0.1), terminal_reason: "budget_exhausted" };
  const viaLabel = await runOrder(order(), handlers().h, { query: fakeQuery(assistant("m1", 10), stop), taskBudgetTokens: 500, spend: { labels: { source: "loop", workClass: "background" } } });
  expect(viaLabel.summary).toContain("(workers.loop.taskBudgetTokens = 500)");
  const viaPath = await runOrder(order(), handlers().h, { query: fakeQuery(assistant("m1", 10), stop), taskBudgetTokens: 500, workerPath: "review" });
  expect(viaPath.summary).toContain("(workers.review.taskBudgetTokens = 500)");
});
