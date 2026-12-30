// Two-tap confirmation for a destructive one-tap control (the project kill button), on every pointer: the first tap arms
// it, a second tap inside CONFIRM_WINDOW_MS fires, and one inside CONFIRM_MIN_MS (a double-click) does nothing.
// Pure, so it is unit-tested.

/** How long an armed control waits for its second tap. */
export const CONFIRM_WINDOW_MS = 4000;

/** The soonest a second tap counts: faster is one double-click, not a decision (ADR-0167). */
export const CONFIRM_MIN_MS = 600;

/** What a tap does, given when the control was armed (undefined: not armed). "wait": nothing, stay armed. */
export function confirmTap(armedAt: number | undefined, now: number): "arm" | "wait" | "fire" {
  if (armedAt === undefined || now - armedAt > CONFIRM_WINDOW_MS) return "arm";
  return now - armedAt < CONFIRM_MIN_MS ? "wait" : "fire";
}

/** The live arm of control `id`, kept across re-renders in `arms`; an expired arm is dropped. */
export function armedFor<K>(arms: Map<K, number>, id: K, now: number): number | undefined {
  const at = arms.get(id);
  if (at === undefined) return undefined;
  if (now - at > CONFIRM_WINDOW_MS) {
    arms.delete(id);
    return undefined;
  }
  return at;
}
