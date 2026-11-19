// P0 T5 (ADR-0113, spec §3.2, §4): the pure direct-session meter. Lines are synthetic: counters and fake ids only.
import { expect, test } from "bun:test";
import type { UsageLine } from "../tools/claude-token-audit";
import { meterBookings, meterFindings, transcriptHours, type TranscriptRef } from "../src/engine/direct-meter";
import { readingTotal, type Reading } from "../src/engine/spend";

const H = 3_600_000;
const T0 = Date.parse("2026-11-12T10:00:00Z");
const SINCE = T0 - 24 * H;
const O = { since: SINCE, entrypoints: ["cli"] };

function u(id: string, at: number, over: Partial<UsageLine> = {}): UsageLine {
  return { id, model: "claude-test", at, entrypoint: "cli", sessionId: "s1", cwd: "/home/proj", sidechain: false, input: 10, output: 5, cacheRead: 100, cacheWrite: 0, write1h: 0, write5m: 0, ...over };
}
const main: TranscriptRef = { key: "s1", sessionId: "s1", kind: "main", path: "/p/s1.jsonl" };
const fork: TranscriptRef = { key: "s1/a1", sessionId: "s1", kind: "fork", agentType: "fork", path: "/p/s1/subagents/agent-a1.jsonl" };
const explore: TranscriptRef = { key: "s1/a2", sessionId: "s1", kind: "helper", agentType: "Explore", path: "/p/s1/subagents/agent-a2.jsonl" };

test("books only cli lines", () => {
  const m = transcriptHours([{ ref: main, lines: [u("m1", T0), u("m2", T0 + 1, { entrypoint: "sdk-ts" }), u("m3", T0 + 2, { entrypoint: undefined })] }], O);
  const hours = m.get("s1")!;
  expect(hours).toHaveLength(1);
  expect(hours[0].responses).toBe(1);
  expect(hours[0].reading.input).toBe(10);
});

test("drops ids shared with sdk-ts lines in the group", () => {
  const m = transcriptHours([
    { ref: main, lines: [u("m1", T0), u("m2", T0 + 1)] },
    { ref: fork, lines: [u("m2", T0 + 5, { entrypoint: "sdk-ts" })] },
  ], O);
  expect(m.get("s1")![0].responses).toBe(1);
  expect(m.get("s1/a1")).toBeUndefined();
});

test("merges streamed blocks by message id with the largest counter", () => {
  const m = transcriptHours([{ ref: main, lines: [u("m1", T0, { output: 1 }), u("m1", T0 + 10, { output: 40, cacheRead: 90 })] }], O);
  const h = m.get("s1")![0];
  expect(h.responses).toBe(1);
  expect(h.reading.output).toBe(40);
  expect(h.reading.cacheRead).toBe(100);
});

test("owner of a copied id is the earliest line", () => {
  // The fork copies the main thread's m1 (later timestamp): m1 stays the main's. The fork's own m9 is the fork's.
  const m = transcriptHours([
    { ref: fork, lines: [u("m1", T0 + 50), u("m9", T0 + 60)] },
    { ref: main, lines: [u("m1", T0)] },
  ], O);
  expect(m.get("s1")![0].responses).toBe(1);
  expect(m.get("s1/a1")![0].responses).toBe(1);
  // Same time: the main thread wins the tie.
  const t = transcriptHours([{ ref: fork, lines: [u("m1", T0)] }, { ref: main, lines: [u("m1", T0)] }], O);
  expect(t.get("s1")![0].responses).toBe(1);
  expect(t.get("s1/a1")).toBeUndefined();
});

test("cumulative readings per clock hour", () => {
  const m = transcriptHours([{ ref: main, lines: [u("a", T0 + 1), u("b", T0 + 2, { model: "claude-other" }), u("c", T0 + H + 5), u("old", SINCE - 1)] }], O);
  const hours = m.get("s1")!;
  expect(hours.map((h) => h.hour)).toEqual([Math.floor(T0 / H), Math.floor(T0 / H) + 1]);
  expect(hours.map((h) => h.reading.input)).toEqual([20, 30]);
  expect(hours[0].at).toBe(T0 + 2);
  expect(hours[0].model).toBe("claude-other");
  expect(hours[0].contextTokens).toBe(110);
  expect(hours[1].reading.byModel["claude-test"].input).toBe(20);
  expect(hours[1].reading.byModel["claude-other"].input).toBe(10);
  expect(hours[1].reading.costUsd).toBe(0);
});

const hoursOf = (lines: UsageLine[]) => transcriptHours([{ ref: main, lines }], O).get("s1")!;

test("meterBookings books growth since the booked total", () => {
  const hours = hoursOf([u("a", T0), u("b", T0 + H)]);
  const b = meterBookings(hours, hours[0].reading);
  expect(b).toHaveLength(1);
  expect(b[0].rule).toBe("metered");
  expect(b[0].hour.hour).toBe(hours[1].hour);
  expect(b[0].spent.input).toBe(10);
  expect(meterBookings(hours, undefined).map((x) => x.spent.input)).toEqual([10, 10]);
});

test("meterBookings books nothing when unchanged", () => {
  const hours = hoursOf([u("a", T0), u("b", T0 + H)]);
  expect(meterBookings(hours, hours[1].reading)).toEqual([]);
  expect(meterBookings([], undefined)).toEqual([]);
});

test("shrink gives one rebased row with zero tokens", () => {
  const before = hoursOf([u("a", T0), u("b", T0 + 1), u("c", T0 + 2)]);
  const after = hoursOf([u("a", T0)]);
  const b = meterBookings(after, before[0].reading);
  expect(b).toHaveLength(1);
  expect(b[0].rule).toBe("rebased");
  expect(readingTotal(b[0].spent)).toBe(0);
  expect(b[0].hour.reading.input).toBe(10);
});

test("growth after a rebase books only the growth", () => {
  const trimmed = hoursOf([u("a", T0)]);
  const rebasedTotal: Reading = trimmed[0].reading;
  const grown = hoursOf([u("a", T0), u("d", T0 + H)]);
  const b = meterBookings(grown, rebasedTotal);
  expect(b.map((x) => [x.rule, x.spent.input])).toEqual([["metered", 10]]);
});

test("helper kinds main helper fork from meta", () => {
  const m = transcriptHours([{ ref: main, lines: [u("a", T0)] }, { ref: fork, lines: [u("f", T0)] }, { ref: explore, lines: [u("e", T0)] }], O);
  expect([...m.keys()].sort()).toEqual(["s1", "s1/a1", "s1/a2"]);
});

const F = { since: SINCE, entrypoints: ["cli"], helperStartTokens: 200_000, sessionTokensPerHour: 1_000_000 };

test("fork start above the limit is a finding", () => {
  const f = meterFindings([
    { ref: main, lines: [u("a", T0, { cacheRead: 500_000 })] },
    { ref: fork, lines: [u("f1", T0 + 10, { cacheRead: 564_000 }), u("f2", T0 + 20, { cacheRead: 600_000 })] },
    { ref: explore, lines: [u("e1", T0 + 10, { cacheRead: 20_000 })] },
  ], { ...F, sessionTokensPerHour: 10_000_000 });
  expect(f).toEqual([{ kind: "usage_fork_context", key: "s1/a1", runKey: "direct:s1", project: "proj", value: 564_010, at: T0 + 10 }]);
});

test("session tokens per hour above the limit is a finding", () => {
  const f = meterFindings([
    { ref: main, lines: [u("a", T0, { cacheRead: 900_000 })] },
    { ref: explore, lines: [u("e", T0 + 10, { cacheRead: 150_000 })] },
    { ref: main, lines: [u("b", T0 + H, { cacheRead: 100 })] },
  ], F);
  const hour = Math.floor(T0 / H);
  expect(f).toEqual([{ kind: "usage_session_burn", key: `direct:s1:${hour}`, runKey: "direct:s1", project: "proj", value: 1_050_030, at: T0 + 10 }]);
});

test("findings older than findingHours are dropped", () => {
  const f = meterFindings([
    { ref: main, lines: [u("a", SINCE - H, { cacheRead: 2_000_000 })] },
    { ref: fork, lines: [u("f1", SINCE - 10, { cacheRead: 564_000 }), u("f2", T0, { cacheRead: 600_000 })] },
  ], F);
  // The fork started before `since` (its first response is old), so its later large call is not a start finding.
  expect(f).toEqual([]);
});
