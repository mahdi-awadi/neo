// The built-in goal CLIs use exit 1 to request a worker. A failed check must
// never look like a request, or turn the absence of evidence into success.
import { StoreVersionError } from "./sqlite";

export const UNAVAILABLE_EXIT = 75;
export const UNAVAILABLE_MARKER = "NEO_CHECK_UNAVAILABLE ";

export function runMaintenanceCli(run: (args: string[]) => { code: number; stdout: string }): void {
  const args = process.argv.slice(2);
  try {
    const result = run(args);
    process.stdout.write(result.stdout);
    process.exitCode = result.code;
  } catch (error) {
    if (args[0] !== "check") throw error;
    const reason = error instanceof StoreVersionError
      ? "schema mismatch, check the running engine version" : "could not run the maintenance check";
    console.error(UNAVAILABLE_MARKER + reason);
    process.exitCode = UNAVAILABLE_EXIT;
  }
}
