import type { RunHandlers, RunResult, SessionRun } from "../../src/engine/session-runner";
import type { Order } from "../../src/types";

/** Keep the synthetic session open without launching a provider process. */
export function fakeStart(onStart?: (h: RunHandlers) => void) {
  const done = new Promise<RunResult>(() => {});
  const start = (_o: Order, h: RunHandlers): SessionRun => {
    onStart?.(h);
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done };
  };
  return start;
}
