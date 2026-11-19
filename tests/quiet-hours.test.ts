// Plan v2 T.2: quiet by default. Inside the quiet window only `alert` lines go out at once; the priorities in
// `hold` are kept (durable, in ledger meta) and delivered in the next digest. Off by default = today's behaviour.
import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import {
  DEFAULT_QUIET_HOURS_CFG, readQuietHoursCfg, inQuietWindow, shouldHold, holdLine, heldLines, releaseHeld, renderHeld,
  quietHolder, decisionsFingerprint, type QuietHoursCfg,
} from "../src/engine/quiet-hours";

const on = (over: Partial<QuietHoursCfg> = {}): QuietHoursCfg => ({ ...DEFAULT_QUIET_HOURS_CFG, enabled: true, ...over });
const utc = (h: number, m = 0): number => Date.UTC(2026, 10, 19, h, m);

test("default config is off: nothing is ever held (today's behaviour)", () => {
  expect(DEFAULT_QUIET_HOURS_CFG.enabled).toBe(false);
  expect(readQuietHoursCfg(undefined)).toEqual(DEFAULT_QUIET_HOURS_CFG);
  expect(shouldHold(DEFAULT_QUIET_HOURS_CFG, "result", utc(3))).toBe(false);
});

test("readQuietHoursCfg: keeps valid fields, drops bad ones to the default", () => {
  const c = readQuietHoursCfg({ enabled: true, timeZone: "Asia/Baghdad", start: "23:30", end: "06:15", hold: ["result", "bogus"], maxHeld: 10, onChangeOnly: true });
  expect(c).toEqual({ enabled: true, timeZone: "Asia/Baghdad", start: "23:30", end: "06:15", hold: ["result"], maxHeld: 10, onChangeOnly: true, digestLines: 20 });
  const bad = readQuietHoursCfg({ enabled: "yes", start: "25:00", end: "7", maxHeld: -1, hold: "result" });
  expect(bad).toEqual(DEFAULT_QUIET_HOURS_CFG);
  // `alert` can never be held, even when listed.
  expect(readQuietHoursCfg({ hold: ["alert", "decision"] }).hold).toEqual(["decision"]);
});

test("inQuietWindow: a window that wraps midnight", () => {
  const c = on({ start: "22:00", end: "07:00", timeZone: "UTC" });
  expect(inQuietWindow(c, utc(21, 59))).toBe(false);
  expect(inQuietWindow(c, utc(22, 0))).toBe(true);
  expect(inQuietWindow(c, utc(3))).toBe(true);
  expect(inQuietWindow(c, utc(6, 59))).toBe(true);
  expect(inQuietWindow(c, utc(7, 0))).toBe(false);
  expect(inQuietWindow(c, utc(12))).toBe(false);
});

test("inQuietWindow: a same-day window, an empty window, and the time zone", () => {
  expect(inQuietWindow(on({ start: "13:00", end: "15:00" }), utc(14))).toBe(true);
  expect(inQuietWindow(on({ start: "13:00", end: "15:00" }), utc(15))).toBe(false);
  expect(inQuietWindow(on({ start: "09:00", end: "09:00" }), utc(9))).toBe(false); // start = end: no window
  // 20:00 UTC is 23:00 in Baghdad (UTC+3, no DST): inside 22:00-07:00 there, outside in UTC.
  expect(inQuietWindow(on({ timeZone: "Asia/Baghdad" }), utc(20))).toBe(true);
  expect(inQuietWindow(on({ timeZone: "UTC" }), utc(20))).toBe(false);
});

test("inQuietWindow: daylight saving follows the zone's own clock", () => {
  // Berlin: 01:30 local on 28 Jun is 23:30 UTC (CEST, +2); on 19 Nov it is 00:30 UTC (CET, +1).
  const c = on({ timeZone: "Europe/Berlin", start: "01:00", end: "02:00" });
  expect(inQuietWindow(c, Date.UTC(2026, 5, 27, 23, 30))).toBe(true);
  expect(inQuietWindow(c, Date.UTC(2026, 10, 19, 0, 30))).toBe(true);
  expect(inQuietWindow(c, Date.UTC(2026, 10, 18, 23, 30))).toBe(false);
});

test("a bad time zone means never quiet: a line is sent, never lost", () => {
  const c = on({ timeZone: "Not/AZone" });
  expect(inQuietWindow(c, utc(3))).toBe(false);
  expect(shouldHold(c, "result", utc(3))).toBe(false);
});

test("shouldHold: alerts always go; only the listed priorities are held, only inside the window", () => {
  const c = on();
  expect(shouldHold(c, "alert", utc(3))).toBe(false);
  expect(shouldHold(c, "result", utc(3))).toBe(true);
  expect(shouldHold(c, "decision", utc(3))).toBe(true);
  // The operator's own turn (progress/done) is not in the default list: a 3 am conversation still gets its answers.
  expect(shouldHold(c, "progress", utc(3))).toBe(false);
  expect(shouldHold(c, "done", utc(3))).toBe(false);
  expect(shouldHold(c, undefined, utc(3))).toBe(false);
  expect(shouldHold(c, "result", utc(12))).toBe(false);
});

test("held lines are durable in the ledger, capped, and released only up to the delivered id", () => {
  const l = openLedger(":memory:");
  const c = on({ maxHeld: 2 });
  holdLine(l, c, { text: "a done", project: "gold", priority: "result" }, 1);
  holdLine(l, c, { text: "b done", priority: "result" }, 2);
  holdLine(l, c, { text: "c done", priority: "decision" }, 3);
  const h = heldLines(l);
  expect(h.lines.map((x) => x.text)).toEqual(["b done", "c done"]);
  expect(h.dropped).toBe(1);
  expect(renderHeld(h)).toEqual(["🌙 held overnight (3):", "  b done", "  c done", "  … +1 older line(s) dropped"]);
  // A line held after the digest was rendered survives the release.
  const upto = h.lines[h.lines.length - 1]!.id;
  holdLine(l, c, { text: "d late", priority: "result" }, 4);
  releaseHeld(l, upto);
  expect(heldLines(l).lines.map((x) => x.text)).toEqual(["d late"]);
  expect(heldLines(l).dropped).toBe(0);
  expect(renderHeld({ lines: [], dropped: 0 })).toEqual([]);
});

test("quietHolder: holds in the window, sends outside it, reads the config live", () => {
  const l = openLedger(":memory:");
  let cfg = on();
  let now = utc(3);
  const hold = quietHolder({ cfg: () => cfg, store: l, now: () => now });
  expect(hold("night result", "gold", "result")).toBe(true);
  expect(hold("night alert", "gold", "alert")).toBe(false);
  now = utc(12);
  expect(hold("day result", "gold", "result")).toBe(false);
  cfg = { ...cfg, enabled: false };
  now = utc(3);
  expect(hold("off result", "gold", "result")).toBe(false);
  expect(heldLines(l).lines.map((x) => x.text)).toEqual(["night result"]);
});

test("decisionsFingerprint: same open set = same print, order does not matter", () => {
  expect(decisionsFingerprint(["b", "a"])).toBe(decisionsFingerprint(["a", "b"]));
  expect(decisionsFingerprint(["a"])).not.toBe(decisionsFingerprint(["a", "c"]));
});

test("renderHeld shows at most `shown` lines, newest kept, the rest counted", () => {
  const lines = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, at: i, text: `line ${i + 1}`, priority: "result" as const }));
  expect(renderHeld({ lines, dropped: 0 }, 2)).toEqual(["🌙 held overnight (5):", "  line 4", "  line 5", "  … +3 more held line(s) — the web console has them all"]);
});
