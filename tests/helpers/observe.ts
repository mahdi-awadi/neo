/** For fire-and-forget test paths with no completion promise. A busy runner can
 * delay a timer past the work it was meant to observe. Wait for the fact itself. */
export async function waitForObservation(name: string, observed: () => boolean): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (!observed()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${name}`);
    await Bun.sleep(5);
  }
}
