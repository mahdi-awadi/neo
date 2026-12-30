import { test, expect, spyOn } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseTranscriptUsage,
  tokensInWindow,
  contextOccupancy,
  computeUsageSnapshot,
  readPlanLimitsEndDate,
  createUsageMeter,
  utilizationShare,
  futureReset,
  type UsageTurn,
} from "../src/engine/usage";

test("parseTranscriptUsage reads assistant turns and tolerates junk lines", () => {
  const jsonl = [
    '{"type":"assistant","timestamp":"2026-06-19T00:00:00.000Z","message":{"usage":{"input_tokens":100,"cache_creation_input_tokens":50,"cache_read_input_tokens":200,"output_tokens":30}}}',
    "not json at all",
    '{"type":"user","message":{}}',
    '{"type":"assistant","timestamp":"2026-06-19T01:00:00.000Z","message":{"usage":{"input_tokens":10,"output_tokens":5}}}',
  ].join("\n");
  const turns = parseTranscriptUsage(jsonl);
  expect(turns.length).toBe(2);
  expect(turns[0]).toEqual({
    ts: Date.parse("2026-06-19T00:00:00.000Z"),
    input: 100,
    cacheCreation: 50,
    cacheRead: 200,
    output: 30,
  });
  expect(turns[1].input).toBe(10);
});

test("skip unrelated transcript payloads without losing Unicode-escaped usage keys", () => {
  const at = "2026-06-19T00:00:00.000Z";
  const first = respLine("first", at, { input_tokens: 17 });
  const escaped = respLine("second", at, { input_tokens: 5 }).replace('"usage"', '"us\\u0061ge"');
  const large = JSON.stringify({ type: "user", message: { content: "output العربية".repeat(8192) } });
  const raw = [large, first, "null", large, escaped, '{"usage":', large].join("\n");
  const parser = spyOn(JSON, "parse");
  let turns: UsageTurn[];
  let unnecessary = -1;
  try {
    turns = parseTranscriptUsage(raw);
    unnecessary = parser.mock.calls.filter(([line]) => line === large).length;
  } finally { parser.mockRestore(); }
  expect(turns.map(t => t.input)).toEqual([17, 5]);
  expect(unnecessary).toBe(0);
});

test("tokensInWindow sums total/input/output within the window only", () => {
  const turns: UsageTurn[] = [
    { ts: 1000, input: 10, cacheCreation: 0, cacheRead: 0, output: 5 },
    { ts: 2000, input: 20, cacheCreation: 5, cacheRead: 5, output: 10 },
    { ts: 9999, input: 100, cacheCreation: 0, cacheRead: 0, output: 100 }, // outside
  ];
  const w = tokensInWindow(turns, 500, 3000);
  expect(w.tokens).toBe(15 + 40);
  expect(w.input).toBe(30);
  expect(w.output).toBe(15);
});

test("computeUsageSnapshot fills 1h/24h/7d windows and derives remaining from caps", () => {
  const now = 10_000_000;
  const turns: UsageTurn[] = [
    { ts: now - 1000, input: 100, cacheCreation: 0, cacheRead: 0, output: 50 }, // all windows
    { ts: now - 2 * 3600_000, input: 1000, cacheCreation: 0, cacheRead: 0, output: 0 }, // daily+weekly
  ];
  const snap = computeUsageSnapshot(turns, now, { caps: { hourly: 1000 }, weeklyResetAt: 12345 });
  expect(snap.perWindow.hourly.consumedTokens).toBe(150);
  expect(snap.perWindow.hourly.remaining).toBe(850);
  expect(snap.perWindow.daily.consumedTokens).toBe(1150);
  expect(snap.perWindow.weekly.consumedTokens).toBe(1150);
  expect(snap.perWindow.daily.remaining).toBeNull(); // no daily cap
  expect(snap.weeklyResetAt).toBe(12345);
  expect(snap.turnCount).toBe(2);
});

test("contextOccupancy is the latest turn's input + cache fields", () => {
  const turns: UsageTurn[] = [
    { ts: 1, input: 10, cacheCreation: 1, cacheRead: 1, output: 5 },
    { ts: 9, input: 100, cacheCreation: 20, cacheRead: 30, output: 5 },
  ];
  expect(contextOccupancy(turns)).toBe(150);
});

test("readPlanLimitsEndDate extracts the weekly reset, or null on any miss", () => {
  const cj = { cachedGrowthBookFeatures: { tengu_saffron_lattice: { planLimitsEndDate: "2026-06-26T00:00:00.000Z" } } };
  expect(readPlanLimitsEndDate(cj)).toBe(Date.parse("2026-06-26T00:00:00.000Z"));
  expect(readPlanLimitsEndDate({})).toBeNull();
  expect(readPlanLimitsEndDate(null)).toBeNull();
});

test("the meter retains the latest rate-limit info per window type", () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  meter.noteRateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 100 });
  meter.noteRateLimit({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 200, utilization: 0.9 });
  meter.noteRateLimit({ status: "allowed", rateLimitType: "seven_day", resetsAt: 999 });
  const rl = meter.snapshot(0).rateLimits;
  const five = rl.find((r) => r.rateLimitType === "five_hour")!;
  expect(five.resetsAt).toBe(200); // latest wins
  expect(five.utilization).toBe(0.9);
  expect(rl.find((r) => r.rateLimitType === "seven_day")).toBeTruthy();
});

test("createUsageMeter aggregates transcripts across the projects dir", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-usage-"));
  const proj = join(projectsDir, "-home-neo-alpha");
  mkdirSync(proj);
  const now = Date.parse("2026-06-19T12:00:00.000Z");
  const line = JSON.stringify({
    type: "assistant",
    timestamp: new Date(now - 1000).toISOString(),
    message: { usage: { input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 50 } },
  });
  writeFileSync(join(proj, "sess-1.jsonl"), line + "\n");

  const meter = createUsageMeter({ projectsDir });
  const snap = meter.snapshot(now);
  expect(snap.perWindow.weekly.consumedTokens).toBe(350);
  expect(snap.turnCount).toBe(1);
});

// --- T10: each response counted once (A.13); seeded limits (A.11 seed half) ---

const respLine = (id: string | undefined, ts: string, usage: Record<string, number>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, message: { ...(id ? { id } : {}), usage } });

function transcriptFixture() {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-usage-"));
  const folder = join(projectsDir, "project");
  mkdirSync(folder);
  const file = join(folder, "session.jsonl");
  const now = Date.parse("2026-06-19T12:00:00Z");
  const line = (id: string | undefined, input: number, output = 0, ago = 0) =>
    respLine(id, new Date(now - ago).toISOString(), { input_tokens: input, output_tokens: output });
  const meter = createUsageMeter({ projectsDir });
  return { file, line, read: () => meter.snapshot(now), clean: () => rmSync(projectsDir, { recursive: true, force: true }) };
}

test("usage tail reads bytes across Arabic, emoji and incomplete UTF-8 records", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    writeFileSync(file, JSON.stringify({ text: "العربية 🟢".repeat(200) }) + "\n" + line("one", 11) + "\n");
    expect(read().turnCount).toBe(1);
    appendFileSync(file, line("two", 12) + "\n");
    expect(read().turnCount).toBe(2);
    const bytes = Buffer.from(line("🟢", 13));
    const split = bytes.indexOf("🟢") + 1;
    appendFileSync(file, bytes.subarray(0, split));
    expect(read().turnCount).toBe(2);
    appendFileSync(file, bytes.subarray(split));
    expect(read().perWindow.hourly.consumedTokens).toBe(36);
    appendFileSync(file, "\n" + line(undefined, 20) + "\n");
    expect(read().perWindow.hourly.consumedTokens).toBe(56);
    expect(read().turnCount).toBe(4);
  } finally { clean(); }
});

test("a usage key split across byte chunks and an escaped key in the partial tail are both counted", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    const first = line("first", 11);
    const before = " ".repeat(256 * 1024 - first.indexOf('"usage"') - 3);
    const tail = line("آخر", 19).replace('"usage"', '"u\\u0073age"');
    writeFileSync(file, before + first + "\n" + JSON.stringify({ result: "عربي".repeat(100_000) }) + "\n" + tail);
    expect(read().perWindow.hourly.consumedTokens).toBe(30);
    appendFileSync(file, "\n" + line("third", 4) + "\n");
    expect(read().perWindow.hourly.consumedTokens).toBe(34);
  } finally { clean(); }
});

test("usage tail keeps the first timestamp and field maxima for a response split across refreshes", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    writeFileSync(file, line("one", 72, 1, 3600_001) + "\n");
    expect(read().turnCount).toBe(1);
    appendFileSync(file, line("one", 63, 8) + "\n" + line(undefined, 5) + "\n");
    const snap = read();
    expect(snap.turnCount).toBe(2);
    expect(snap.perWindow.daily.consumedTokens).toBe(85);
    expect(snap.perWindow.hourly.consumedTokens).toBe(5);
  } finally { clean(); }
});

test("a late duplicate cannot bring an expired response back into a usage window", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    const old = line("past", 7, 0, 8 * 86_400_000);
    writeFileSync(file, old + "\n" + line("active", 9) + "\n");
    expect(read().turnCount).toBe(1);
    appendFileSync(file, line("past", 10_000) + "\n" + line("new", 5));
    expect(read().perWindow.weekly.consumedTokens).toBe(14);
    appendFileSync(file, "\n" + line("past", 20_000) + "\n");
    expect(read().turnCount).toBe(2);
    writeFileSync(file, line("past", 12) + "\n"); // a different transcript has its own IDs
    expect(read().perWindow.weekly.consumedTokens).toBe(12);
  } finally { clean(); }
});

test("malformed counters cannot corrupt the rest of the report or produce fictional turns", () => {
  const timestamp = "2026-06-19T00:00:00Z";
  const records = ["7", -1, 0.5, 2 ** 54, {}, null].map(input_tokens =>
    JSON.stringify({ type: "assistant", timestamp, message: { usage: { input_tokens } } }));
  records.push(
    JSON.stringify({ type: "assistant", timestamp, message: { usage: {} } }),
    respLine("zero", timestamp, { input_tokens: 0 }),
    respLine("valid", timestamp, { output_tokens: 4 }),
  );
  expect(parseTranscriptUsage(records.join("\n")).map(t => t.input + t.output)).toEqual([0, 4]);
});

test("usage tail invalidates a same-size replacement and a truncate followed by regrowth", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    writeFileSync(file, line("first", 12) + "\n");
    expect(read().perWindow.daily.consumedTokens).toBe(12);
    writeFileSync(file + ".new", line("other", 24) + "\n");
    renameSync(file + ".new", file);
    expect(read().perWindow.daily.consumedTokens).toBe(24);
    writeFileSync(file, line("newer", 36) + "\n" + line("final", 48));
    expect(read().perWindow.daily.consumedTokens).toBe(84);
    expect(read().turnCount).toBe(2);
  } finally { clean(); }
});

test("usage tail joins multi-chunk records, retries partial lines and ignores linked transcripts", () => {
  const { file, line, read, clean } = transcriptFixture();
  try {
    const bytes = Buffer.from(line("large", 19).replace('{"type"', '{"text":"' + "ح".repeat(300_000) + '","type"'));
    writeFileSync(file, bytes.subarray(0, bytes.length - 4));
    expect(read().turnCount).toBe(0);
    appendFileSync(file, bytes.subarray(-4));
    expect(read().turnCount).toBe(1);
    appendFileSync(file, "\n" + line("large", 20, 2) + "\n" + line("next", 17) + "\n");
    symlinkSync(file, file + ".alias.jsonl");
    expect(read().perWindow.hourly.consumedTokens).toBe(39);
    expect(read().turnCount).toBe(2);
  } finally { clean(); }
});

test("parseTranscriptUsage counts one response once: the largest value per field, first timestamp", () => {
  const jsonl = [
    respLine("msg_1", "2026-06-19T00:00:00.000Z", { input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 1 }),
    respLine("msg_1", "2026-06-19T00:00:01.000Z", { input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 20 }),
    respLine("msg_1", "2026-06-19T00:00:02.000Z", { input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 50 }),
    respLine(undefined, "2026-06-19T00:01:00.000Z", { input_tokens: 7, output_tokens: 3 }),
  ].join("\n");
  const turns = parseTranscriptUsage(jsonl);
  expect(turns.length).toBe(2);
  expect(turns[0]).toEqual({
    ts: Date.parse("2026-06-19T00:00:00.000Z"),
    input: 10,
    cacheCreation: 0,
    cacheRead: 200,
    output: 50,
  });
  expect(turns[1].input).toBe(7);
});

test("window sums count each response once; context occupancy is unchanged", () => {
  const now = Date.parse("2026-06-19T01:00:00.000Z");
  const jsonl = [
    respLine("msg_1", "2026-06-19T00:00:00.000Z", { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }),
    respLine("msg_1", "2026-06-19T00:00:01.000Z", { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 40 }),
    respLine("msg_2", "2026-06-19T00:30:00.000Z", { input_tokens: 20, cache_creation_input_tokens: 5, cache_read_input_tokens: 110, output_tokens: 6 }),
  ].join("\n");
  const turns = parseTranscriptUsage(jsonl);
  const snap = computeUsageSnapshot(turns, now);
  expect(snap.perWindow.hourly.consumedTokens).toBe(10 + 100 + 40 + (20 + 5 + 110 + 6));
  expect(snap.turnCount).toBe(2);
  expect(snap.contextOccupancy).toBe(20 + 5 + 110);
});

test("seed fills the limits, and a later noteRateLimit replaces its type", () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  meter.seed([
    { status: "allowed", rateLimitType: "five_hour", resetsAt: 100, utilization: 0.5 },
    { status: "allowed", rateLimitType: "seven_day", resetsAt: 900 },
  ]);
  expect(meter.rateLimits().length).toBe(2);
  expect(meter.rateLimits().find((r) => r.rateLimitType === "five_hour")!.utilization).toBe(0.5);
  meter.noteRateLimit({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 200 });
  const five = meter.rateLimits().find((r) => r.rateLimitType === "five_hour")!;
  expect(five.resetsAt).toBe(200);
  expect(meter.rateLimits().find((r) => r.rateLimitType === "seven_day")!.resetsAt).toBe(900);
});

test("seed does not overwrite a limit already noted live", () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  meter.noteRateLimit({ rateLimitType: "five_hour", resetsAt: 300 });
  meter.seed([{ rateLimitType: "five_hour", resetsAt: 100 }, { resetsAt: 5 }]);
  expect(meter.rateLimits()).toEqual([{ rateLimitType: "five_hour", resetsAt: 300 }]);
});

test("review 22: utilizationShare is one fraction; a value over 1 is a percent", () => {
  expect(utilizationShare(0.4)).toBe(0.4);
  expect(utilizationShare(1)).toBe(1);
  expect(utilizationShare(40)).toBe(0.4);
  expect(utilizationShare(100)).toBe(1);
});

test("review 22: futureReset gives the latest reset of a type that is still in the future", () => {
  const limits = [
    { rateLimitType: "five_hour", resetsAt: 900 },
    { rateLimitType: "five_hour", resetsAt: 1000 },
    { rateLimitType: "seven_day", resetsAt: 50 },
    { rateLimitType: "seven_day" },
  ];
  expect(futureReset(limits, "five_hour", 800_000)).toBe(1000);
  expect(futureReset(limits, "five_hour", 1_000_000)).toBeUndefined(); // not strictly in the future
  expect(futureReset(limits, "seven_day", 800_000)).toBeUndefined();
  expect(futureReset([], "five_hour", 0)).toBeUndefined();
});

// ---- P0 T6 (ADR-0113 §5): a sample with no number keeps the last number of the same window ------------------------
test("a stream sample without a number keeps the last number for the same reset", () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  meter.noteRateLimit({ rateLimitType: "seven_day", resetsAt: 900, utilization: 0.61, sampledAt: 1000 });
  meter.noteRateLimit({ rateLimitType: "seven_day", resetsAt: 900, status: "allowed" });
  expect(meter.rateLimits()).toEqual([{ rateLimitType: "seven_day", resetsAt: 900, status: "allowed", utilization: 0.61, sampledAt: 1000 }]);
  // At boot: the newest sample (no number) is seeded, then the newest share of the same window fills the number.
  const boot = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  boot.seed([{ rateLimitType: "seven_day", resetsAt: 900, status: "allowed" }]);
  boot.seed([{ rateLimitType: "seven_day", resetsAt: 900, utilization: 0.5, sampledAt: 7 }]);
  expect(boot.rateLimits()).toEqual([{ rateLimitType: "seven_day", resetsAt: 900, status: "allowed", utilization: 0.5, sampledAt: 7 }]);
});

test("a new reset replaces the old number", () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  meter.noteRateLimit({ rateLimitType: "seven_day", resetsAt: 900, utilization: 0.99 });
  meter.noteRateLimit({ rateLimitType: "seven_day", resetsAt: 1500, status: "allowed" });
  expect(meter.rateLimits()).toEqual([{ rateLimitType: "seven_day", resetsAt: 1500, status: "allowed" }]);
  // A share of an older reset does not fill a newer window at boot.
  meter.seed([{ rateLimitType: "seven_day", resetsAt: 900, utilization: 0.4 }]);
  expect(meter.rateLimits()).toEqual([{ rateLimitType: "seven_day", resetsAt: 1500, status: "allowed" }]);
});
