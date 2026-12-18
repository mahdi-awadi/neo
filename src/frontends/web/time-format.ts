// The console's one timestamp rule (operator, 2026-11-20): an item from today shows the time only; an
// item from another day shows the date and the time; another year adds the year. "Today" is the viewer's
// calendar day in the viewer's time zone. Intl does the language: the month name follows the page language
// and the digits stay Latin (like every other number in the console). The caller wraps the result as an
// LTR isolate (`ltr()` in app.ts) so it never reorders inside Arabic text. Pure, so it is unit-tested.

// A replay renders hundreds of rows in one locale. Keep just the current set of formatters.
function createFormats(lang: string, timeZone?: string) {
  const locale = `${lang === "en" ? "en-GB" : lang}-u-nu-latn`;
  const time = { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const date = { ...time, day: "numeric", month: "short" } as const;
  return {
    lang, timeZone,
    day: new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }),
    today: new Intl.DateTimeFormat(locale, time),
    thisYear: new Intl.DateTimeFormat(locale, date),
    older: new Intl.DateTimeFormat(locale, { ...date, year: "numeric" }),
    full: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium", hourCycle: "h23" }),
  };
}

let last: ReturnType<typeof createFormats> | undefined;
function formats(lang: string, timeZone?: string) {
  if (!last || last.lang !== lang || last.timeZone !== timeZone) last = createFormats(lang, timeZone);
  return last;
}

function dayKey(at: number, day: Intl.DateTimeFormat): number {
  const parts = day.formatToParts(at);
  const n = (type: string) => Number(parts.find(p => p.type === type)?.value);
  return n("year") * 10000 + n("month") * 100 + n("day");
}

function validInstant(at: number): boolean {
  return Number.isFinite(at) && Number.isFinite(new Date(at).getTime());
}

/** The viewer's calendar day determines how much date context to show. */
export function formatStamp(at: number, now: number, lang: string, timeZone?: string): string {
  if (!validInstant(at) || !validInstant(now)) return "";
  const f = formats(lang, timeZone);
  const a = dayKey(at, f.day);
  const n = dayKey(now, f.day);
  if (a === n) return f.today.format(at);
  return (Math.floor(a / 10000) === Math.floor(n / 10000) ? f.thisYear : f.older).format(at);
}

function attr(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** Shared timestamp values for text nodes and the existing markup renderer. */
export function stampParts(at: number, now: number, lang: string, timeZone?: string) {
  const stamp = formatStamp(at, now, lang, timeZone);
  if (!stamp) return undefined;
  return { stamp, instant: new Date(at).toISOString(), full: formats(lang, timeZone).full.format(at) };
}

/** One item's stamp as markup: the stamp is an LTR isolate (so it never reorders in Arabic), `datetime` holds
 *  the instant, and the tooltip carries the full local date and time. `title` builds the tooltip text from it. */
export function stampHtml(at: number, now: number, lang: string, title: (when: string) => string, timeZone?: string): string {
  const parts = stampParts(at, now, lang, timeZone);
  if (!parts) return "";
  const { stamp, instant, full } = parts;
  return `<time class="ts" datetime="${instant}" title="${attr(title(full))}"><bdi dir="ltr" class="ref">${attr(stamp)}</bdi></time>`;
}
