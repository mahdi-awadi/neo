/**
 * Pace arithmetic on reported window shares (ADR-0113 §6). Pure.
 * WINDOW_LENGTH_MS holds the window definitions (5 hours, 7 days), never a window's size in tokens.
 */
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The length of a limit window type: `five_hour` 5 h; `seven_day*` and `model:*` 7 days. */
export const WINDOW_LENGTH_MS = { five_hour: 5 * HOUR_MS, seven_day: 7 * DAY_MS } as const;

/** The length of a window type, or undefined for a type that is not a timed window (`extra_usage`, `overage`). */
export function windowLengthMs(type: string): number | undefined {
  if (type === "five_hour") return WINDOW_LENGTH_MS.five_hour;
  if (type.startsWith("seven_day") || type.startsWith("model:")) return WINDOW_LENGTH_MS.seven_day;
  return undefined;
}
