// The console's Neo spend and Cache cards (WCCA W4 spec 11.2, ADR-0090). A pure render over the page's helpers
// (`Fmt`, as pr-render.ts), so it is unit-tested in both languages. Every word comes from the `usage.*` keys of the
// catalogues; every number, percentage and date is an isolated left-to-right run (`f.ltr`), so Arabic text never
// reorders them (operator rule).
import type { SpendView, SpendWindowView } from "../../engine/dashboard";
import type { Pace } from "../../engine/pace";
import type { Fmt } from "./history";
import type { RateLimitInfo } from "../../engine/usage";
import { readingAge } from "../../engine/usage-cfg";
import { formatStamp } from "./time-format";

/** A missing usage number says nothing about headroom. Keep old samples visibly dated. */
export function limitPillsHtml(limits: readonly RateLimitInfo[], now: number, maxAgeMs: number | undefined, f: Fmt, lang: string): string {
  if (!limits.length) return `<div class="ls">${f.t("usage.limitsLater")}</div>`;
  return limits.map(l => {
    const name = l.rateLimitType === "five_hour" ? f.t("usage.fiveHour")
      : l.rateLimitType === "seven_day" ? f.t("usage.sevenDay") : f.iso(l.rateLimitType ?? f.tx("usage.title"));
    const used = windowUsed(l.rateLimitType, [l]);
    const age = readingAge(l, now, maxAgeMs);
    const parts = [name, used === undefined ? f.t("usage.noReading") : f.tx("usage.used", { used: f.ltr(used + "%") })];
    if (used !== undefined && l.sampledAt !== undefined && age !== "ageUnknown") parts.push(f.ltr(formatStamp(l.sampledAt, now, lang)));
    if (age && (used !== undefined || age === "stale")) parts.push(f.t(`usage.${age}`));
    const warn = age === "stale" || l.status === "rejected" || l.status === "allowed_warning" || (used !== undefined && used >= 80);
    return `<span class="pill${warn ? " warn" : ""}"><span>${parts.join(" · ")}</span></span>`;
  }).join("");
}

/** The latest known utilization (0..100) of a limit window, when the sample carries one. */
function windowUsed(type: string | undefined, limits: readonly RateLimitInfo[]): number | undefined {
  const l = [...limits].reverse().find((x) => x.rateLimitType === type && Number.isFinite(x.utilization));
  if (!l) return undefined;
  return Math.round(l.utilization! <= 1 ? l.utilization! * 100 : l.utilization!);
}

function observationsHtml(o: NonNullable<SpendView["observed"]>, f: Fmt, tokens: (n: number) => string, lang: string): string {
  const stamp = (at: number) => f.ltr(formatStamp(at, o.until, lang));
  let h = `<div class="card" data-usage-observed><h3>${f.t("usage.observed")}</h3>`;
  const until = f.tx("usage.todayAt", { time: stamp(o.until) });
  h += `<p class="ls">${f.tx("usage.observedSpan", { from: stamp(o.since), until })}</p>`;
  for (const row of o.rows) {
    const detail: string[] = [];
    if (row.status === "stale") detail.push(`<span class="ibadge">${f.t("usage.stale")}</span>`);
    if (row.lastAt !== undefined) detail.push(f.tx("usage.lastReading", { when: stamp(row.lastAt) }));
    if (row.partial) detail.push(f.t("usage.partial"));
    if (row.helperCalls) detail.push(f.tx("usage.helperCalls", { n: f.ltr(row.helperCalls) }));
    const value = row.tokens === undefined
      ? f.t(row.status === "unsupported" ? "usage.unsupported" : "usage.noReading")
      : f.tx("usage.tokens", { n: f.ltr(tokens(row.tokens)) });
    h += `<div class="lrow" data-provider="${row.provider}" data-source="${row.source}" data-status="${row.status}">
      <div class="lm"><div class="lt">${f.t(`usage.provider.${row.provider}`)} · ${f.t(`usage.origin.${row.source}`)}</div>
      <div class="ls">${detail.join(" · ")}</div></div><div class="${row.tokens === undefined ? "ls" : "lt"}">${value}</div></div>`;
  }
  return h + "</div>";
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

/** A window's name in the pace block: the limit window's own name, or the model's week. */
function paceName(type: string, f: Fmt): string {
  if (type.startsWith("model:")) return f.esc(f.tx("usage.modelWeek", { model: type.slice(6) }));
  return f.esc(f.tx(type === "five_hour" ? "usage.fiveHour" : "usage.sevenDay"));
}

const pctOf = (n: number): string => `${Math.round(n * 100)}%`;

/** The pace block: one line per window with a known share, then the direct split with the biggest run keys. */
function paceHtml(spend: SpendView, f: Fmt, tokens: (n: number) => string): string {
  let h = "";
  for (const p of spend.pace ?? []) {
    h += `<div class="ls pace"><b>${f.tx("usage.pace", { name: paceName(p.type, f), pct: f.ltr(pctOf(p.share)), days: f.ltr(p.daysLeft) })}</b>`;
    const parts: string[] = [];
    if (p.gained24h !== undefined) parts.push(f.tx("usage.gained24h", { pct: f.ltr(`${p.gained24h < 0 ? "-" : "+"}${Math.abs(Math.round(p.gained24h * 100))}%`) }));
    if (p.projected !== undefined) parts.push(f.tx("usage.projected", { pct: f.ltr(pctOf(p.projected)) }));
    if (parts.length) h += ` · ${parts.join(" · ")}`;
    h += "</div>";
  }
  const s = spend.split;
  if (s) {
    const all = s.neo + s.direct;
    h += `<div class="ls split">${f.tx("usage.split", { neo: f.ltr(`${percent(s.neo, all)}%`), direct: f.ltr(`${percent(s.direct, all)}%`) })}</div>`;
    if (s.top.length) {
      const list = s.top.map((t) => f.tx(t.forkTotal > 0 ? "usage.topFork" : "usage.topItem", { name: f.esc(t.project ?? t.runKey.replace(/^direct:/, "")), tokens: f.ltr(tokens(t.total)) })).join(" · ");
      h += `<div class="ls">${f.tx("usage.top", { list })}</div>`;
    }
  }
  return h;
}

/** The footer text of the usage view: the week's share and its projection, with every number in an LTR isolate
 *  (plain text: the footer is set with `textContent`). Empty without a week share. */
export function paceFooter(spend: SpendView | undefined | null, f: Fmt): string {
  const p = spend?.pace?.find((x) => x.type === "seven_day");
  if (!p) return "";
  const iso = (s: string): string => `\u2066${s}\u2069`;
  const name = f.tx("usage.sevenDay");
  return p.projected !== undefined
    ? f.tx("usage.headerPaceProjected", { name, pct: iso(pctOf(p.share)), projected: iso(pctOf(p.projected)) })
    : f.tx("usage.headerPace", { name, pct: iso(pctOf(p.share)) });
}

/** The Neo spend card and the Cache card; empty when the view has nothing to show. */
export function spendCardsHtml(
  spend: SpendView | undefined | null,
  limits: ReadonlyArray<{ rateLimitType?: string; utilization?: number }>,
  f: Fmt,
  tokens: (n: number) => string,
  lang = "en",
): string {
  if (!spend) return "";
  let h = spend.observed ? observationsHtml(spend.observed, f, tokens, lang) : "";
  if (spend.windows.length || spend.guard || spend.since !== undefined || spend.pace?.length) {
    h += `<div class="card"><h3>${f.t("usage.spendTitleAll")}</h3>`;
    h += paceHtml(spend, f, tokens);
    // With the new view the provider readings appear separately, including their age.
    h += spend.windows.map((w) => windowHtml(w, spend.observed ? [] : limits, f, tokens)).join("");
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
