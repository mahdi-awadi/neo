// The console's one timestamp rule (operator, 2026-11-20): an item from today shows the time only; an
// item from another day shows the date and the time; another year adds the year. "Today" is the viewer's
// calendar day in the viewer's time zone. Intl does the language: the month name follows the page language
// and the digits stay Latin (like every other number in the console). The caller wraps the result as an
// LTR isolate (`ltr()` in app.ts) so it never reorders inside Arabic text. Pure, so it is unit-tested.

/** The calendar day of `at` in `timeZone`, as one comparable number (year·10000 + month·100 + day). */
function dayKey(at: number, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return n("year") * 10000 + n("month") * 100 + n("day");
}

/** `lang` is the page language ("en", "ar"); `timeZone` defaults to the viewer's own. */
export function formatStamp(at: number, now: number, lang: string, timeZone?: string): string {
  if (!Number.isFinite(at)) return "";
  const locale = `${lang === "en" ? "en-GB" : lang}-u-nu-latn`; // "en" = day before month, as the operator writes it
  const time = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const a = dayKey(at, timeZone);
  const n = dayKey(now, timeZone);
  if (a === n) return new Intl.DateTimeFormat(locale, { timeZone, ...time }).format(at);
  const sameYear = Math.floor(a / 10000) === Math.floor(n / 10000);
  return new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }), ...time }).format(at);
}
