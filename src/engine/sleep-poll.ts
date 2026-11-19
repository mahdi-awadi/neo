// Plan P2 2.1: a hint when a Claude worker polls with `sleep` again and again. The worker is told, once per N polls in a
// row, that it may end its turn: Neo keeps the run open while a background task lives and the session wakes when it
// ends (docs/sdk-notes.md K.3, ADR-0055 amended). Never a verdict: the call still runs. One watch per query.

/** A shell call that starts with `sleep N` (alone or before `&&`, `;` or `||`): a poll. */
const SLEEP_POLL = /^\s*sleep\s+\d+(?:\.\d+)?[smhd]?\s*(?:$|;|&&|\|\|)/;

export function isSleepPoll(command: string): boolean {
  return SLEEP_POLL.test(command);
}

/** The hint the worker reads as context on the Nth poll in a row. */
export function sleepPollHint(count: number): string {
  return (
    `Neo: this is sleep poll ${count} in a row. Do not poll. When only the background task is left, end your turn: ` +
    "Neo keeps the run open while the task runs, and the session wakes by itself when it ends."
  );
}

export interface SleepPollWatch {
  /** Count one call by one agent (`main` or the helper's id). Returns the hint on every Nth sleep poll in a row. */
  onCall(agent: string, tool: string, input: unknown): string | undefined;
}

/** `after` 0 = never hint. Any other call by the same agent resets its count. */
export function createSleepPollWatch(after: number): SleepPollWatch {
  const runs = new Map<string, number>();
  return {
    onCall(agent, tool, input) {
      const command = tool === "Bash" && input && typeof input === "object" ? (input as { command?: unknown }).command : undefined;
      if (typeof command !== "string" || !isSleepPoll(command)) {
        runs.delete(agent);
        return undefined;
      }
      const n = (runs.get(agent) ?? 0) + 1;
      runs.set(agent, n);
      return after > 0 && n % after === 0 ? sleepPollHint(n) : undefined;
    },
  };
}
