// One wait per batch (GitHub #19, ADR-0191). A worker can ask for the same read-only wait many times in one message. The
// CLI then runs them together or one after another; both waste work, and a serial batch keeps the worker deaf after the
// job ends. A wait is a duplicate when it was ASKED FOR before the result of an equal wait arrived: nothing it could
// learn was known to be needed yet. Deterministic; any doubt lets the call run. No command text leaves this file.
import { splitCommands } from "./bash-walk";
import { WAIT_LOOP_CONDITION, WAIT_READ_ONLY, WAIT_SLEEP, conditionCommand, loopAt } from "./file-wait";

/** Parts that may stand beside the wait: they only read or print. */
const READS = new Set([...WAIT_READ_ONLY, "cd", "echo", "printf", "true", "uptime", "date"]);
const ASSIGNMENT = /^[A-Za-z_]\w*=\S*$/;
/** Output that goes nowhere, or joins the call's own output. */
const HARMLESS_REDIRECT = /(?:\d|&)?>\s*\/dev\/null\b|\d?>&\d/g;

/** What a command waits for, or undefined when it is not provably only a wait. Two `until` loops with the same
 *  condition are the same wait, whatever they print afterwards; a `sleep` poll must be the same text. */
export function waitKey(command: string): string | undefined {
  if (typeof command !== "string" || !command.includes("sleep")) return undefined;
  const plain = command.replace(HARMLESS_REDIRECT, " ");
  // A substitution, a write, a heredoc or a background part can do work. Quotes are not parsed here: doubt = not a wait.
  if (/\$\(|`|>|<[<(]|&/.test(plain.replaceAll("&&", " "))) return undefined;
  const parts = splitCommands(plain);
  for (let i = 0; i < parts.length; i++) {
    const loop = loopAt(parts, i);
    if (!loop) continue;
    if (![...parts.slice(0, loop.start), ...parts.slice(loop.end + 1)].every(reads)) return undefined;
    const setup = parts.slice(0, loop.start).filter((p) => ASSIGNMENT.test(p) || conditionCommand(p) === "cd");
    return JSON.stringify(["loop", ...setup, parts[i]!.split(/\s/)[0], WAIT_LOOP_CONDITION.exec(plain)?.[1]?.trim(), ...parts.slice(loop.start + loop.cond.length, loop.end)]);
  }
  if (!parts.some((p) => WAIT_SLEEP.test(p)) || !parts.every((p) => WAIT_SLEEP.test(p) || reads(p))) return undefined;
  return JSON.stringify(["sleep", command.trim()]);
}

function reads(part: string): boolean {
  return ASSIGNMENT.test(part) || READS.has(conditionCommand(part));
}

/** The tool result of a duplicate. It names the call to read, and never says that the job is done. */
export function duplicateWaitDeny(sameAs: string): string {
  return (
    `Neo: this is the same wait as call ${sameAs}, which you asked for in the same batch, so it was not started again. ` +
    "Read that call's result. Any other file you wanted to see: read it once, without a wait. A wait that reached its time " +
    "limit means the job is still pending, not done; then follow the waiting rule of your order with ONE new wait."
  );
}

export interface DuplicateWaits {
  /** The stream showed the call: from now on it counts as asked for. */
  onToolUse(id: string | undefined): void;
  onToolResult(id: string | undefined, isError: boolean, text?: string): void;
  /** No foreground call outlives its turn. An interrupted one may leave no result. */
  turnEnd(): void;
  /** The governor allowed this call: the reason to refuse it as a duplicate, or undefined (it runs). */
  onCall(agent: string, folder: string, tool: string, input: unknown, id: string | undefined): string | undefined;
}

/** One watch per query: a restart starts a new one, so an old CLI's calls never hold back a new wait. */
export function createDuplicateWaits(o: { onDuplicate?: (e: { toolUseId: string; sameAs: string }) => void } = {}): DuplicateWaits {
  let clock = 0;
  const askedAt = new Map<string, number>(); // calls without a result yet
  const waits = new Map<string, { id: string; endedAt?: number }>();
  return {
    onToolUse(id) {
      if (id && !askedAt.has(id)) askedAt.set(id, ++clock);
    },
    onToolResult(id, isError, text) {
      if (!id) return;
      askedAt.delete(id);
      for (const [key, w] of waits) {
        // A call that did not run to its end (killed, refused, interrupted) answers nobody.
        if (w.id === id) isError && !ranToEnd(text) ? waits.delete(key) : (w.endedAt = ++clock);
        // Nothing asked for before this wait ended is still open: it can have no more duplicates.
        if (askedAt.size === 0 && w.endedAt !== undefined) waits.delete(key);
      }
    },
    turnEnd() {
      askedAt.clear();
      waits.clear();
    },
    onCall(agent, folder, tool, input, id) {
      if (tool !== "Bash" || !id) return undefined;
      const i = input as { command?: unknown; run_in_background?: unknown } | null | undefined;
      const wait = typeof i?.command === "string" ? waitKey(i.command) : undefined;
      if (!wait) return undefined;
      const key = JSON.stringify([agent, folder, i?.run_in_background === true, wait]);
      const first = waits.get(key);
      if (first && first.id !== id && (first.endedAt === undefined || (askedAt.get(id) ?? Infinity) < first.endedAt)) {
        o.onDuplicate?.({ toolUseId: id, sameAs: first.id });
        return duplicateWaitDeny(first.id);
      }
      if (first?.id !== id) waits.set(key, { id });
      return undefined;
    },
  };
}

/** A shell that exited by itself reports `Exit code N`; 128 and above is a signal. */
function ranToEnd(text: string | undefined): boolean {
  const code = /^\s*Exit code (\d+)\b/.exec(text ?? "")?.[1];
  return code !== undefined && Number(code) < 128;
}
