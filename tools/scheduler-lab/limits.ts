/** Per fixture, including the read-back step. The production scheduler never reads this setting. */
export function exerciseTimeoutMs(value: string | undefined): number {
  if (value === undefined) return 240_000;
  if (!/^[1-9]\d{0,5}$/.test(value) || Number(value) > 600_000) {
    throw new Error("NEO_LAB_TIMEOUT_MS must be an integer from 1 to 600000");
  }
  return Number(value);
}

/** Discard a whole sample if even one backend disappeared during enumeration. */
export function summarizePss(text: string) {
  let samples = 0, discardedSamples = 0, maxSampledPssKiB: number | null = null;
  for (const line of text.trim().split("\n")) {
    if (!line) continue;
    if (line === "miss") {
      discardedSamples++;
      continue;
    }
    const value = Number(line);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid PostgreSQL PSS sample");
    samples++;
    maxSampledPssKiB = Math.max(maxSampledPssKiB ?? 0, value);
  }
  return { samples, discardedSamples, maxSampledPssKiB };
}
