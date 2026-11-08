// WCCA W4 T20 (consult, review, summary): each run is labelled by its launch path (spec §4.5), a consult fork books only
// its own spend (A.8), and none of these paths notes its cost on the meter any more (spec §4.6).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, type NeoConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { createConsultRunner } from "../src/engine/consult";
import { reviewChange, type ReviewInput } from "../src/engine/review";
import { createTodoSummarizer } from "../src/engine/todo-summary";
import { DEFAULT_TODO_SUMMARY_CFG } from "../src/engine/todo-summary-cfg";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { runOrder, type RunDeps, type RunHandlers, type RunResult } from "../src/engine/session-runner";
import { partialDelta, spendDelta, type Reading } from "../src/engine/spend";
import { configureSpend, type BookInput, type SpendSink } from "../src/engine/spend-sink";
import type { Order } from "../src/types";

afterEach(() => configureSpend(undefined));

const scratch = (p: string) => mkdtempSync(join(tmpdir(), p));
const cfgFor = (): NeoConfig => ({ ...loadConfig(scratch("neo-cspend-cfg-")), providers: { ownWork: "subscription", customerWork: "gemini" } });
const reading = (input: number): Reading => ({ input, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} });
const total = (r: { input: number; output: number; cacheRead: number; cacheCreation: number }) => r.input + r.output + r.cacheRead + r.cacheCreation;

test("A.8 a consult fork books only its own spend, under the consult label", async () => {
  const booked: Array<{ input: BookInput; spent: number }> = [];
  const parent = reading(1000); // the engine booked the parent session at 1000
  const sink: SpendSink = {
    book(e) {
      const previous = e.first && e.resumedFrom === "sdk-parent" ? parent : e.previous;
      const delta = e.reading ? spendDelta({ provider: e.provider, reading: e.reading, streamed: e.span.streamed, first: e.first, resumed: !!e.resumedFrom, previous }) : partialDelta(previous, e.span.streamed);
      booked.push({ input: e, spent: total(delta.spent) });
      return delta;
    },
  };
  configureSpend(sink);
  const modelUsage = { "claude-x": { inputTokens: 1060, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } };
  const query = (() =>
    (async function* () {
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "claude-x", content: [{ type: "text", text: "answer" }], usage: { input_tokens: 60, output_tokens: 0 } } };
      yield { type: "result", subtype: "success", result: "answer", total_cost_usd: 0, modelUsage, session_id: "fork-1" };
    })()) as never;
  const folder = scratch("neo-cspend-target-");
  const meterNotes: unknown[] = [];
  const runner = createConsultRunner({
    runOrder: (o, h, d) => runOrder(o, h, { ...d, query }),
    cfg: cfgFor(),
    ledger: openLedger(":memory:"),
    ...({ meter: { note: (u: unknown) => void meterNotes.push(u) } } as object), // retired: a stray meter is never called
  });
  const out = await runner({ folder, forkFrom: "sdk-parent", prompt: "P", workClass: "interactive" });
  expect(out.ok).toBe(true);
  expect(booked).toHaveLength(1);
  expect(booked[0]!.spent).toBe(60); // not 1060
  expect(booked[0]!.input.resumedFrom).toBe("sdk-parent");
  expect(booked[0]!.input.labels).toMatchObject({ source: "consult", workClass: "background", folder });
  expect(booked[0]!.input.labels.orderId).toBeDefined();
  expect(meterNotes).toEqual([]);
});

test("A.12 a consult run's labels carry its order id; a caller's own labels are kept", async () => {
  const seen: RunDeps[] = [];
  const orders: Order[] = [];
  const run = (async (o: Order, _h: RunHandlers, d: RunDeps = {}): Promise<RunResult> => (orders.push(o), seen.push(d), { ok: true, sessionId: "s", summary: "answer", costUsd: 0 })) as never;
  const folder = scratch("neo-cspend-target-");
  await createConsultRunner({ runOrder: run, cfg: cfgFor(), ledger: openLedger(":memory:") })({ folder, prompt: "P", workClass: "interactive" });
  expect(seen[0]!.spend?.labels).toEqual({ source: "consult", workClass: "background", folder, orderId: orders[0]!.id });
});

const rinput: ReviewInput = {
  worktree: "/tmp/wt", project: "demo", brief: "b", workKind: "feature", noChangeClaim: false, diff: "d", evidence: [], findings: [], acceptance: [],
};

test("A.12 a review run is booked as review with the order's class; the meter is not noted", async () => {
  const seen: Array<{ o: Order; d: RunDeps }> = [];
  const notes: unknown[] = [];
  const run = (async (o: Order, _h: RunHandlers, d: RunDeps = {}): Promise<RunResult> => (seen.push({ o, d }), { ok: true, sessionId: "s", summary: "", costUsd: 0.5 })) as never;
  const cfg = { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, attempts: 1 } } } as never;
  await reviewChange({ ...rinput, orderId: "reviewed-order" }, { run, cfg, workClass: "interactive", ...({ meter: { note: (u: unknown) => void notes.push(u) } } as object), server: () => ({}) });
  expect(seen[0]!.d.spend?.labels).toEqual({ source: "review", workClass: "interactive", folder: "/tmp/wt", project: "demo", orderId: "reviewed-order" });
  expect(notes).toEqual([]);
});

test("A.12 a todo summary run is booked as summary / background; noteCost is not called", async () => {
  const seen: RunDeps[] = [];
  const run = (async (_o: Order, h: RunHandlers, d: RunDeps = {}): Promise<RunResult> => (seen.push(d), h.onMessage("Make attention items explain themselves"), { ok: true, sessionId: "", summary: "", costUsd: 0.01 })) as never;
  const costs: number[] = [];
  const todo = { id: 1, folder: "/home/x", brief: "Operator order: make attention items explain themselves", createdBy: "operator" } as never;
  const out = await createTodoSummarizer({ cfg: DEFAULT_TODO_SUMMARY_CFG, model: "m", run, ...({ noteCost: (c: number) => void costs.push(c) } as object) })(todo);
  expect(out).toBe("Make attention items explain themselves");
  expect(seen[0]!.spend?.labels).toEqual({ source: "summary", workClass: "background", folder: "/home/x" });
  expect(costs).toEqual([]);
});
