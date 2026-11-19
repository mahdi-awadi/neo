// P0 T13 (ADR-0113, probe P5): the meter reads an operator-installed status line file behind `usage.statusLine.path`.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { readStatusLineFile, statusLineSamples } from "../tools/usage/statusline";
import { runMeter } from "../tools/usage/meter";

// Each test migrates a fresh ledger file (about 2 s): room for a loaded host.
setDefaultTimeout(30_000);

const NOW = Date.parse("2026-11-19T12:00:00Z");
const NOW_S = NOW / 1000;
const temps: string[] = [];
afterEach(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true }); });

/** The documented input shape (code.claude.com/docs/en/statusline): percent 0-100, resets in epoch seconds. */
const INPUT = {
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: NOW_S + 3600 },
    seven_day: { used_percentage: 41.2, resets_at: NOW_S + 3 * 86400 },
    spend_limit: { used_percentage: 62.8, resets_at: NOW_S + 9 * 86400 },
  },
};

function setup(statusPath?: string) {
  const dir = mkdtempSync(join(tmpdir(), "neo-statusline-"));
  temps.push(dir);
  const projects = join(dir, "projects");
  mkdirSync(projects);
  const ledgerPath = join(dir, "ledger.db");
  openLedger(ledgerPath);
  const file = join(dir, "rate-limits.json");
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ usage: { meter: { projectsDir: projects }, statusLine: { path: statusPath === undefined ? file : statusPath } } }));
  return { ledgerPath, config, file };
}
const book = (s: ReturnType<typeof setup>, now = NOW) => runMeter(["book", "--ledger", s.ledgerPath, "--config", s.config], { now: () => now });
const samples = (s: ReturnType<typeof setup>) =>
  openLedger(s.ledgerPath, { noMigrate: true }).listEvents({ kind: "rate_limit_sample", limit: 100 }).reverse();
function writeAt(file: string, body: unknown, mtimeMs: number): void {
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

test("no path: nothing read", async () => {
  const s = setup("");
  writeAt(s.file, INPUT, NOW - 60_000);
  expect((await book(s)).code).toBe(0);
  expect(samples(s)).toHaveLength(0);
});

test("fresh file: fractions recorded once", async () => {
  const s = setup();
  const written = NOW - 60_000;
  writeAt(s.file, INPUT, written);
  expect((await book(s)).code).toBe(0);
  const got = samples(s);
  expect(got.map((e) => e.data)).toEqual([
    { type: "five_hour", utilization: 0.235, resetsAt: NOW_S + 3600, status: null, via: "statusline" },
    { type: "seven_day", utilization: 0.412, resetsAt: NOW_S + 3 * 86400, status: null, via: "statusline" },
  ]);
  // The event time is the file's write time, so the pace guard judges the sample's age, not the pass time.
  expect(got.every((e) => e.at === written)).toBe(true);
  expect((await book(s, NOW + 3_600_000)).code).toBe(0);
  expect(samples(s)).toHaveLength(2);
});

test("a sub-millisecond write time is read once", async () => {
  const s = setup();
  writeAt(s.file, INPUT, NOW - 60_000 + 0.5);
  await book(s);
  expect((await book(s, NOW + 60_000)).code).toBe(0);
  expect(samples(s)).toHaveLength(2);
});

test("stale file: nothing recorded", async () => {
  const s = setup();
  writeAt(s.file, INPUT, NOW - 60_000);
  await book(s);
  // Rewritten with the same or an older time: not newer than the last one read.
  writeAt(s.file, { rate_limits: { seven_day: { used_percentage: 90, resets_at: NOW_S + 86400 } } }, NOW - 120_000);
  expect((await book(s, NOW + 60_000)).code).toBe(0);
  expect(samples(s)).toHaveLength(2);
  // A newer file is read again.
  writeAt(s.file, { rate_limits: { seven_day: { used_percentage: 50, resets_at: NOW_S + 86400 } } }, NOW + 30_000);
  expect((await book(s, NOW + 60_000)).code).toBe(0);
  expect(samples(s).map((e) => (e.data as { utilization: number }).utilization)).toEqual([0.235, 0.412, 0.5]);
});

test("a missing, broken or hostile file records nothing and never fails the pass", async () => {
  const s = setup();
  expect((await book(s)).code).toBe(0); // missing
  writeAt(s.file, "{not json", NOW - 1000);
  expect((await book(s)).code).toBe(0);
  writeAt(s.file, "x".repeat(70_000), NOW - 500);
  expect((await book(s)).code).toBe(0);
  expect(samples(s)).toHaveLength(0);
});

test("statusLineSamples keeps plan windows with a percent 0-100 and a future reset", () => {
  const at = NOW;
  expect(statusLineSamples({ rate_limits: {
    five_hour: { used_percentage: 101, resets_at: NOW_S + 60 },
    seven_day: { used_percentage: 10, resets_at: NOW_S - 60 },
  } }, at)).toEqual([]);
  expect(statusLineSamples({ rate_limits: { five_hour: { used_percentage: "5", resets_at: NOW_S + 60 } } }, at)).toEqual([]);
  expect(statusLineSamples({ rate_limits: { five_hour: { used_percentage: 0.5, resets_at: NOW_S + 60 } } }, at))
    .toEqual([{ type: "five_hour", utilization: 0.005, resetsAt: NOW_S + 60, status: null, via: "statusline" }]);
  expect(statusLineSamples(null, at)).toEqual([]);
  expect(readStatusLineFile("", 0)).toBeUndefined();
});

test("the example writer saves only rate_limits, mode 600, and the reader reads its file", async () => {
  const { saveRateLimits } = await import("../tools/usage/statusline-writer");
  const s = setup();
  const text = saveRateLimits(JSON.stringify({ cwd: "/secret/place", session_id: "abc", pr: { url: "https://x" }, ...INPUT }), s.file);
  expect(text).toBe("5h 24% · 7d 41%");
  const saved = JSON.parse(await Bun.file(s.file).text());
  expect(Object.keys(saved)).toEqual(["rate_limits"]);
  expect((await import("node:fs")).statSync(s.file).mode & 0o777).toBe(0o600);
  expect(saveRateLimits(JSON.stringify({ cwd: "/x" }), s.file + ".none")).toBe("");
  // The file's write time is the real clock here, so the reader gets windows that reset far in the future.
  saveRateLimits(JSON.stringify({ rate_limits: { seven_day: { used_percentage: 12.4, resets_at: 4_000_000_000 } } }), s.file);
  expect(readStatusLineFile(s.file, 0)?.samples).toEqual([{ type: "seven_day", utilization: 0.124, resetsAt: 4_000_000_000, status: null, via: "statusline" }]);
});
