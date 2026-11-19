// P1b T14 (ADR-0115 spec §6 1.6; S6.5, S9.6): the console project view's scorecard section. Every word comes
// from the `pj.score.*` keys of the AR and EN catalogues; every number sits in an LTR isolate (operator rule).
import { test, expect } from "bun:test";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate, type Fmt } from "../src/frontends/web/history";
import { scorecardHtml } from "../src/frontends/web/scorecard-render";
import type { Scorecard } from "../src/engine/verify-scorecard";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return { esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`, t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }), date: numericDate };
}
const CARD: Scorecard = {
  project: "neo", days: 14, orders: 5, verdicts: { ready: 3, unreported: 2 }, mismatch: 2, mismatchRate: 0.4, unreported: 2,
  contracts: { agreed: 1, eligible: 4 }, tester: { pass: 6, fail: 1, unknown: 0 }, fixRate: { review: { fixed: 3, total: 8 }, "review-vote": { fixed: 0, total: 2 } },
};
const ltrRun = /<bdi dir="ltr" class="ref">([^<]*)<\/bdi>/g;

test("the pj.score keys exist in both catalogues with the same names", () => {
  const keys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();
  expect(keys((ar as any).pj.score)).toEqual(keys((en as any).pj.score));
  expect((en as any).pj.sect.scorecard).toBeDefined();
  expect((ar as any).pj.sect.scorecard).toBeDefined();
});

for (const lang of ["en", "ar"] as const) {
  test(`${lang}: the card shows every figure, and every digit sits in an LTR isolate`, () => {
    const h = scorecardHtml(CARD, fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["14", "5", "3", "2", "2/5", "40%", "1/4", "6", "1", "0", "3/8", "0/2"]) expect(runs).toContain(want);
    const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "");
    expect(bare.match(/.{0,12}[0-9].{0,12}/g)).toBeNull();
    // The profile names are isolated (Latin inside Arabic text) and no raw key leaks.
    expect(h).toContain("<bdi>review</bdi>");
    expect(h).toContain("<bdi>review-vote</bdi>");
    expect(h).not.toContain("pj.score");
    expect(h).not.toContain("todoDetail.");
  });
}

test("Arabic text comes from the Arabic catalogue; a card with no verdicts and no rate says so", () => {
  const h = scorecardHtml({ ...CARD, verdicts: {}, mismatchRate: null, fixRate: {} }, fmt("ar"));
  expect(h).toMatch(/[؀-ۿ]/);
  expect(h).not.toContain("%");
  expect(scorecardHtml({ ...CARD, verdicts: {} }, fmt("en"))).toContain((en as any).pj.score.noVerdicts);
});
