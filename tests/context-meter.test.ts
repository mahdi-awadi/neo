import { openLedger } from "../src/engine/ledger";
import { contextWindows, recordSessionWindow, recordSessionContextLaunch, handoffContextDeps } from "../src/engine/context-policy";
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureContext, measureLive, type ContextFacts, type LiveContext, type MeasuredContext } from "../src/engine/context-meter";
import { sessionContext } from "../src/engine/context-policy";
import { encodeCwd } from "../src/engine/encode-cwd";

const NOW = Date.parse("2026-11-07T12:00:00.000Z");
const OPUS = "claude-opus-5-5";
const facts = (over: Partial<ContextFacts> = {}): ContextFacts => ({
  contextTokens: 250_000, model: OPUS, responses: 12, firstAt: NOW - 3_600_000, lastAt: NOW - 60_000, ...over,
});

test("C.1 journal: occupancy is context tokens over the window, turns are responses, age and idle from the entries", () => {
  const m = measureContext("/p", "s1", { facts: () => facts(), windowTokensByModel: { [OPUS]: 1_000_000 }, now: () => NOW });
  expect(m).toEqual({ contextTokens: 250000, occupancy: 0.25, turns: 12, ageMs: 3_600_000, idleMs: 60_000, windowTokens: 1_000_000, model: OPUS, source: "journal" });
});

test("journal on a guessed window says windowKnown false", () => {
  const m = measureContext("/p", "s1", { facts: () => facts({ model: "mystery" }), now: () => NOW });
  expect(m.windowKnown).toBe(false);
  expect(m.windowTokens).toBe(200_000);
});

test("journal facts without a context reading fall to the transcript", () => {
  let called = false;
  const m = measureContext("/p", "s1", {
    facts: () => facts({ contextTokens: undefined }),
    transcript: () => ((called = true), { occupancy: 0, turns: 0, ageMs: 0, idleMs: 0 }),
  });
  expect(called).toBe(true);
  expect(m.source).toBe("none");
});

test("a journal that throws changes nothing: the transcript answers", () => {
  const m = measureContext("/p", "s1", {
    facts: () => { throw new Error("db closed"); },
    transcript: () => ({ occupancy: 0.5, turns: 3, ageMs: 1, idleMs: 2 }),
  });
  expect(m).toEqual({ occupancy: 0.5, turns: 3, ageMs: 1, idleMs: 2, source: "transcript" });
});

test("C.2 transcript fallback counts each response once (repeated ids)", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-meter-"));
  const dir = join(projectsDir, encodeCwd("/p/rep"));
  mkdirSync(dir, { recursive: true });
  const line = (id: string, ts: string, tokens: number) =>
    JSON.stringify({ type: "assistant", timestamp: ts, message: { id, model: OPUS, usage: { input_tokens: 1, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0 } } });
  writeFileSync(join(dir, "s.jsonl"), [
    line("m1", "2026-11-07T10:00:00.000Z", 1_000), line("m1", "2026-11-07T10:00:01.000Z", 1_000), line("m1", "2026-11-07T10:00:02.000Z", 1_200),
    line("m2", "2026-11-07T11:00:00.000Z", 100_000), line("m2", "2026-11-07T11:00:01.000Z", 100_000),
  ].join("\n"));
  const m = measureContext("/p/rep", "s", { transcript: (f, s, o) => sessionContext(f, s, { ...o, projectsDir }), windowTokensByModel: { [OPUS]: 1_000_000 }, now: () => NOW });
  expect(m.source).toBe("transcript");
  expect(m.turns).toBe(2);
  expect(m.occupancy).toBeCloseTo(100_001 / 1_000_000, 6);
});

const base = (): MeasuredContext => ({ occupancy: 0.3, turns: 7, ageMs: 10, idleMs: 20, windowKnown: false, windowTokens: 200_000, source: "journal" });
const reading: LiveContext = { totalTokens: 500_000, maxTokens: 1_000_000, percentage: 50, model: OPUS, categories: { messages: 400_000 } };

test("C.3 measureLive success: live occupancy and window, categories kept, turns from the fallback", async () => {
  const m = await measureLive(async () => reading, base, 1000);
  expect(m).toEqual({ contextTokens: 500000, occupancy: 0.5, turns: 7, ageMs: 10, idleMs: 20, windowTokens: 1_000_000, model: OPUS, source: "live", categories: { messages: 400_000 } });
});

test("C.3 measureLive timeout gives the fallback, reports once, and a late answer is never live", async () => {
  const reasons: string[] = [];
  let release!: (r: LiveContext) => void;
  const slow = () => new Promise<LiveContext>((res) => (release = res));
  const m = await measureLive(slow, base, 20, (r) => reasons.push(r));
  expect(m).toEqual(base());
  release(reading);
  await Promise.resolve();
  expect(reasons).toEqual(["timeout"]);
});

test("C.3 measureLive error (reject or sync throw) gives the fallback and reports once", async () => {
  const reasons: string[] = [];
  expect(await measureLive(() => Promise.reject(new Error("x")), base, 1000, (r) => reasons.push(r))).toEqual(base());
  expect(await measureLive(() => { throw new Error("y"); }, base, 1000, (r) => reasons.push(r))).toEqual(base());
  expect(reasons).toEqual(["error", "error"]);
});

test("measureLive with no reader, an empty or unusable answer gives the fallback", async () => {
  const reasons: string[] = [];
  expect(await measureLive(undefined, base, 1000, (r) => reasons.push(r))).toEqual(base());
  expect(await measureLive(async () => undefined, base, 1000, (r) => reasons.push(r))).toEqual(base());
  expect(await measureLive(async () => ({ ...reading, maxTokens: 0 }), base, 1000, (r) => reasons.push(r))).toEqual(base());
  expect(reasons).toEqual(["empty", "empty"]);
});

test("timeoutMs 0 means no timer", async () => {
  const m = await measureLive(() => new Promise((res) => setTimeout(() => res(reading), 30)), base, 0);
  expect(m.source).toBe("live");
});

test("session-specific SDK windows survive reopening and isolate identical canonical models", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "neo-window-facts-")), "ledger.db");
  const ledger = openLedger(dbPath);
  ledger.recordModelWindow("claude-opus-5-5", 1000000);
  recordSessionWindow(ledger, "small", "claude-opus-5-5", 200000);
  recordSessionWindow(ledger, "large", "claude-opus-5-5", 1000000);
  recordSessionContextLaunch(ledger, { sdkSessionId: "large", orderSize: "big", contextTokens: 1000000 });
  const reopened = openLedger(dbPath);
  expect(handoffContextDeps(reopened, "large")).toEqual({ orderSize: "big", contextTokens: 1000000 });
  expect(handoffContextDeps(reopened, "small").contextTokens).toBe(200000);
  expect(handoffContextDeps(reopened, "unknown").contextTokens).toBe(200000);
  const facts = () => ({ contextTokens: 100000, model: "claude-opus-5-5", responses: 1, firstAt: 1, lastAt: 1 });
  expect(measureContext("/tmp", "small", { facts, windowTokensByModel: contextWindows(reopened, undefined, "small") }).occupancy).toBe(0.5);
  expect(measureContext("/tmp", "large", { facts, windowTokensByModel: contextWindows(reopened, undefined, "large") }).occupancy).toBe(0.1);
  expect(measureContext("/tmp", "unknown", { facts, windowTokensByModel: contextWindows(reopened, undefined, "unknown") }).windowKnown).toBe(false);
  expect(contextWindows(reopened, { "claude-opus-5-5": 300000 }, "small")["claude-opus-5-5"]).toBe(300000);
});
