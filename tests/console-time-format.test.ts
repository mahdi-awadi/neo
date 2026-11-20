// The console's one timestamp rule: same calendar day → the time; another day → date + time; another
// year → the year too. Always in the viewer's time zone and language, Latin digits.
import { test, expect } from "bun:test";
import { formatStamp } from "../src/frontends/web/time-format";

const TZ = "Asia/Baghdad"; // UTC+3, no DST
const at = (iso: string) => Date.parse(iso);
const NOW = at("2026-11-20T11:00:00Z"); // 14:00 local

test("same calendar day shows the time only", () => {
  expect(formatStamp(at("2026-11-20T11:32:00Z"), NOW, "en", TZ)).toBe("14:32");
  expect(formatStamp(at("2026-11-19T21:30:00Z"), NOW, "en", TZ)).toBe("00:30"); // after local midnight = today
});

test("the day is the viewer's, not UTC's", () => {
  // 21:30 UTC on the 19th is 00:30 on the 20th in Baghdad: today. 20:59 UTC is 23:59 on the 19th: yesterday.
  expect(formatStamp(at("2026-11-19T20:59:00Z"), NOW, "en", TZ)).toBe("19 Nov, 23:59");
});

test("yesterday and older show the date and the time", () => {
  expect(formatStamp(at("2026-11-18T11:32:00Z"), NOW, "en", TZ)).toBe("18 Nov, 14:32");
  expect(formatStamp(at("2026-01-02T05:05:00Z"), NOW, "en", TZ)).toBe("2 Jan, 08:05");
});

test("another year adds the year", () => {
  expect(formatStamp(at("2025-12-31T11:32:00Z"), NOW, "en", TZ)).toBe("31 Dec 2025, 14:32");
});

test("a future time on another day still shows the date", () => {
  expect(formatStamp(at("2026-11-21T11:32:00Z"), NOW, "en", TZ)).toBe("21 Nov, 14:32");
});

test("Arabic keeps Latin digits and the Arabic month name", () => {
  const s = formatStamp(at("2026-11-18T11:32:00Z"), NOW, "ar", TZ);
  expect(s).toMatch(/^18 \S+ ?،? ?14:32$|^18 \S+.*14:32$/);
  expect(s).not.toMatch(/[٠-٩]/);
  expect(formatStamp(at("2026-11-20T11:32:00Z"), NOW, "ar", TZ)).toMatch(/14:32|2:32/);
});

test("a bad time gives an empty string", () => {
  expect(formatStamp(Number.NaN, NOW, "en", TZ)).toBe("");
});
