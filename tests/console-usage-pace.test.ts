// P0 T9 (ADR-0113 §5 0.3, A13): the console usage card shows the pace and the direct split, AR and EN, numbers LTR.
import { expect, test } from "bun:test";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate, type Fmt } from "../src/frontends/web/history";
import { paceFooter, spendCardsHtml } from "../src/frontends/web/usage-render";
import type { SpendView } from "../src/engine/dashboard";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return { esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`, t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }), date: numericDate };
}
const tok = (n: number): string => (n / 1e6).toFixed(0) + "M";
const ltrRun = /<bdi dir="ltr" class="ref">([^<]*)<\/bdi>/g;
const VIEW: SpendView = {
  windows: [{ type: "seven_day", total: 3000, interactive: 2000, background: 1000, sources: [{ source: "direct", total: 2000 }, { source: "dispatch", total: 1000 }], resetsAt: 1 }],
  pace: [
    { type: "seven_day", share: 0.58, resetsAt: 1, sampledAt: 1, elapsed: 0.66, daysLeft: 2.4, gained24h: 0.18, projected: 1.012 },
    { type: "model:fable", share: 0.39, resetsAt: 1, sampledAt: 1, elapsed: 0.66, daysLeft: 2.4 },
  ],
  split: { neo: 1000, direct: 2000, top: [{ runKey: "direct:a", project: "eticket-v3", source: "direct", total: 795_000_000, forkTotal: 795_000_000 }] },
};

test("pace and split render from the view", () => {
  const h = spendCardsHtml(VIEW, [], fmt("en"), tok);
  const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
  for (const want of ["58%", "2.4", "+18%", "101%", "39%", "33%", "67%", "795M"]) expect(runs).toContain(want);
  expect(h).toContain("eticket-v3");
  expect(h).toContain("direct");
  expect(h).not.toContain("usage."); // no raw key leaks
});

test("no pace block without a share", () => {
  const { pace: _p, ...rest } = VIEW;
  const h = spendCardsHtml(rest, [], fmt("en"), tok);
  expect(h).not.toContain((en as any).usage.gained24h.replace("{{pct}}", ""));
  expect(h).not.toContain("class=\"pace\"");
  expect(paceFooter(rest, fmt("en"))).toBe("");
});

test("Arabic render wraps every number in an LTR isolate (A13)", () => {
  const h = spendCardsHtml(VIEW, [], fmt("ar"), tok);
  const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "").replace(/[57][- ](day|hours?|hour)|[57] (أيام|ساعات)/g, "").replace(/24 (h|ساعة)|eticket-v3/g, "");
  expect(bare.match(/.{0,12}[0-9].{0,12}/g)).toBeNull();
  expect(h).toContain((ar as any).usage.spendTitleAll);
  expect(h).toContain((ar as any).usage.sources.direct);
  const f = paceFooter(VIEW, fmt("ar"));
  expect(f).toMatch(/⁦[^⁩]*58%[^⁩]*⁩/);
  expect(f.replace(/7 أيام/, "").replace(/\u2066[^\u2069]*\u2069/g, "")).not.toMatch(/\d/); // every digit sits inside an isolate
});

test("every new key exists in en and ar", () => {
  const keys = ["pace", "gained24h", "projected", "split", "top", "spendTitleAll", "modelWeek", "headerPace"] as const;
  for (const k of keys) {
    expect(typeof (en as any).usage[k]).toBe("string");
    expect(typeof (ar as any).usage[k]).toBe("string");
  }
  expect(typeof (en as any).usage.sources.direct).toBe("string");
  expect(typeof (ar as any).usage.sources.direct).toBe("string");
});
