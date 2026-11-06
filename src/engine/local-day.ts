// The start of the local calendar day of a time (ms). A leaf module, so loop-fire, the incident sweep and
// any other daily cap share one definition without an import cycle (W2).
export function dayStart(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
