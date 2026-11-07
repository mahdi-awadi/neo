// The console's Neo spend and Cache cards (WCCA W4 spec 11.2, ADR-0090). A pure render over the page's helpers
// (`Fmt`, as pr-render.ts), so it is unit-tested in both languages. Every word comes from the `usage.*` keys of the
// catalogues; every number, percentage and date is an isolated left-to-right run (`f.ltr`), so Arabic text never
// reorders them (operator rule).
import type { SpendView, SpendWindowView } from "../../engine/dashboard";
import type { Fmt } from "./history";

/** The latest known utilization (0..100) of a limit window, when the sample carries one. */
function windowUsed(type: SpendWindowView["type"], limits: ReadonlyArray<{ rateLimitType?: string; utilization?: number }>): number | undefined {
  const l = [...limits].reverse().find((x) => x.rateLimitType === type && typeof x.utilization === "number");
  if (!l) return undefined;
  return Math.round(l.utilization! <= 1 ? l.utilization! * 100 : l.utilization!);
}

const percent = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** A source's name from the catalogue; an unknown source shows as it is. */
function sourceName(source: string, f: Fmt): string {
  const key = `usage.sources.${source}`;
  const text = f.tx(key);
  return text === key ? f.esc(source) : f.esc(text);
}

function windowHtml(w: SpendWindowView, limits: ReadonlyArray<{ rateLimitType?: string; utilization?: number }>, f: Fmt, tokens: (n: number) => string): string {
  const name = w.lastFiveHours ? "usage.spendLast5h" : w.type === "seven_day" ? "usage.spend7d" : "usage.spend5h";
  const inter = percent(w.interactive, w.total);
  const bg = percent(w.background, w.total);
  let h = `<div class="gauge"><div class="glabel"><span>${f.esc(f.tx(name))}</span><b>${f.tx("usage.tokens", { n: f.ltr(tokens(w.total)) })}</b></div>`;
  h += `<div class="gbar"><div class="gfill" style="width:${inter}%"></div></div></div>`;
  h += `<div class="ls">${f.tx("usage.classInteractive", { pct: f.ltr(inter + "%") })} · ${f.tx("usage.classBackground", { pct: f.ltr(bg + "%") })}</div>`;
  if (w.sources.length) {
    h += `<div class="ls">${w.sources.map((s) => `${sourceName(s.source, f)} ${f.ltr(percent(s.total, w.total) + "%")}`).join(" · ")}</div>`;
  }
  const used = windowUsed(w.type, limits);
  if (used !== undefined && !w.lastFiveHours) {
    const limitName = f.esc(f.tx(w.type === "seven_day" ? "usage.sevenDay" : "usage.fiveHour"));
    h += `<div class="ls">${f.tx("usage.windowShare", { pct: f.ltr(used + "%"), name: limitName })}</div>`;
  }
  return h;
}

/** The Neo spend card and the Cache card; empty when the view has nothing to show. */
export function spendCardsHtml(
  spend: SpendView | undefined | null,
  limits: ReadonlyArray<{ rateLimitType?: string; utilization?: number }>,
  f: Fmt,
  tokens: (n: number) => string,
): string {
  if (!spend) return "";
  let h = "";
  if (spend.windows.length || spend.guard || spend.since !== undefined) {
    h += `<div class="card"><h3>${f.t("usage.spendTitle")}</h3>`;
    h += spend.windows.map((w) => windowHtml(w, limits, f, tokens)).join("");
    if (spend.guard) {
      h += `<div class="ls">${f.tx("usage.guard", { mode: f.esc(f.tx(`usage.guardMode.${spend.guard.mode}`)), n: f.ltr(spend.guard.holds), days: f.ltr(spend.guard.days) })}</div>`;
    }
    if (spend.since !== undefined) h += `<div class="ls">${f.tx("usage.spendSince", { when: f.ltr(f.date(spend.since)) })}</div>`;
    h += "</div>";
  }
  const c = spend.cache;
  if (c && c.readShare !== undefined) {
    h += `<div class="card"><h3>${f.t("usage.cacheTitle")}</h3>`;
    const gauge = (label: string, share: number): string =>
      `<div class="gauge"><div class="glabel"><span>${f.esc(f.tx(label))}</span><b>${f.ltr(Math.round(share * 100) + "%")}</b></div><div class="gbar"><div class="gfill" style="width:${Math.min(100, Math.round(share * 100))}%"></div></div></div>`;
    h += gauge("usage.cacheRead", c.readShare);
    if (c.freshShare !== undefined) {
      h += gauge("usage.cacheFresh", c.freshShare);
      h += `<div class="ls">${f.tx("usage.cacheStarts", { n: f.ltr(c.freshStarts), days: f.ltr(c.days) })}</div>`;
    }
    h += "</div>";
  }
  return h;
}
