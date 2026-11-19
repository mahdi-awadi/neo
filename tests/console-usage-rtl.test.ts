// WCCA W4 T23 (AC U.2): the console's Neo spend and Cache cards come from the AR and EN catalogues, and in Arabic
// every number, percentage and date sits in an LTR isolate.
import { test, expect } from "bun:test";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate, type Fmt } from "../src/frontends/web/history";
import { spendCardsHtml } from "../src/frontends/web/usage-render";
import type { SpendView } from "../src/engine/dashboard";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return { esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`, t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }), date: numericDate };
}
const SPEND: SpendView = {
  windows: [
    { type: "seven_day", total: 41_200_000, interactive: 15_244_000, background: 25_956_000, sources: [{ source: "dispatch", total: 21_424_000 }, { source: "mystery", total: 100 }], resetsAt: 1 },
    { type: "five_hour", total: 3_100_000, interactive: 930_000, background: 2_170_000, sources: [], lastFiveHours: true },
  ],
  cache: { readShare: 0.92, freshShare: 0.58, freshStarts: 40, days: 7 },
  guard: { mode: "observe", holds: 0, days: 7 },
  since: Date.UTC(2026, 10, 7, 12),
};
const LIMITS = [{ rateLimitType: "seven_day", utilization: 0.33 }];
const tok = (n: number): string => (n / 1e6).toFixed(1) + "M";
const ltrRun = /<bdi dir="ltr" class="ref">([^<]*)<\/bdi>/g;

test("the usage keys exist in both catalogues with the same names", () => {
  const keys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();
  expect(keys((ar as any).usage)).toEqual(keys((en as any).usage));
  expect(keys((ar as any).usage.sources)).toEqual(keys((en as any).usage.sources));
});

for (const lang of ["en", "ar"] as const) {
  test(`${lang}: the cards show the figures, and every digit sits in an LTR isolate`, () => {
    const h = spendCardsHtml(SPEND, LIMITS, fmt(lang), tok);
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["41.2M", "63%", "37%", "52%", "33%", "92%", "58%", "40", "7", "0", numericDate(SPEND.since!), "3.1M"]) expect(runs).toContain(want);
    // No digit outside an isolate, a style attribute or the width of a bar.
    // The window names ("7-day", "5 hours") are fixed catalogue words, not figures.
    const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "").replace(/[57][- ](day|hours?|hour)|[57] (أيام|ساعات)/g, "");
    expect(bare.match(/.{0,12}[0-9].{0,12}/g)).toBeNull();
    expect(h).toContain("mystery"); // an unknown source shows as it is
    expect(h).not.toContain("usage."); // no raw key leaks
  });
}

test("Arabic text comes from the Arabic catalogue", () => {
  const h = spendCardsHtml(SPEND, LIMITS, fmt("ar"), tok);
  expect(h).toContain((ar as any).usage.spendTitleAll);
  expect(h).toContain((ar as any).usage.cacheTitle);
  expect(h).toContain("الإرسال");
});

test("no spend, or a view with nothing in it, renders nothing", () => {
  expect(spendCardsHtml(undefined, [], fmt("en"), tok)).toBe("");
  expect(spendCardsHtml({ windows: [] }, [], fmt("en"), tok)).toBe("");
});
