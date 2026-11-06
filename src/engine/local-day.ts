// The start of the local calendar day of a time (ms). A leaf module, so loop-fire, the incident sweep and
// any other daily cap share one definition without an import cycle (W2).
export function dayStart(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** The local calendar day of a time as YYYY-MM-DD (once-a-day notices, daily caps). */
export function dayKey(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
