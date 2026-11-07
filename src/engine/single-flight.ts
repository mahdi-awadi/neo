/** Single-flight for a fire hook: one run at a time. A second call while a run is in flight starts nothing and answers
 *  `"running"`; the caller's request stays written, so the running fire or the next one picks it up. The hook returns
 *  as soon as the run starts (a tap never waits for a worker); the flight ends when the run's promise settles.
 *  A synchronous throw from `start` frees the slot and propagates. */
export function singleFlight(start: () => Promise<unknown> | void): { fire: () => Promise<void | "running">; busy: () => boolean } {
  let running = false;
  const fire = async (): Promise<void | "running"> => {
    if (running) return "running";
    running = true;
    let flight: Promise<unknown>;
    try {
      flight = Promise.resolve(start());
    } catch (e) {
      running = false;
      throw e;
    }
    void flight.then(() => undefined, () => undefined).then(() => { running = false; });
  };
  return { fire, busy: () => running };
}
