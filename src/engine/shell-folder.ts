/**
 * The folder a worker's shell is in when a tool call starts (ADR-0092). The CLI reports it as the `cwd` of each
 * PreToolUse hook call; a `cd` inside the project carries into the next call. The governor rules and the upgrade
 * guard read a call's relative paths from it, and still judge them against the session's project folder.
 *
 * Pure: imports only `node:path`. Probe findings (docs/sdk-notes.md, "Shell folder (ADR-0092 Task 1)"): a
 * subagent's call carries a correct `cwd` too (S3), and `canUseTool`'s tool-use id equals the hook's (S4), so the
 * log keys by tool-use id alone.
 */
import { isAbsolute, normalize } from "node:path";

/** The most entries one log keeps (memory bound; the oldest goes first). */
export const SHELL_FOLDER_LOG_MAX = 256;

/** The folder a tool call's relative paths start from, from what the CLI reported for that call. An absolute path
 *  is returned normalized (no trailing slash). Anything else (missing, empty, relative, not a string) is
 *  undefined, and the caller uses the project folder, as before ADR-0092. */
export function shellFolderOf(reported: unknown): string | undefined {
  if (typeof reported !== "string" || !isAbsolute(reported)) return undefined;
  const n = normalize(reported);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/** One query's record. The governor hook notes each call's shell folder under its tool-use id; canUseTool and the
 *  stream observers read it back; the call's result drops it. Never throws. */
export interface ShellFolderLog {
  /** Records the call's shell folder; returns it, or undefined when `reported` is not usable or the id is missing (nothing recorded). */
  note(toolUseId: string | undefined, reported: unknown, agentId?: string): string | undefined;
  of(toolUseId: string | undefined, agentId?: string): string | undefined;
  drop(toolUseId: string | undefined): void;
}

export function createShellFolderLog(opts?: { max?: number }): ShellFolderLog {
  const max = opts?.max !== undefined && Number.isInteger(opts.max) && opts.max > 0 ? opts.max : SHELL_FOLDER_LOG_MAX;
  const byId = new Map<string, string>(); // insertion order = age; a re-noted id is the newest
  return {
    note(toolUseId, reported) {
      try {
        // No id = nothing for canUseTool to read back; return nothing so both judge from the project folder (spec §3.1).
        if (typeof toolUseId !== "string" || !toolUseId) return undefined;
        const at = shellFolderOf(reported);
        if (!at) return undefined;
        byId.delete(toolUseId);
        byId.set(toolUseId, at);
        while (byId.size > max) byId.delete(byId.keys().next().value as string);
        return at;
      } catch {
        return undefined;
      }
    },
    of(toolUseId) {
      try {
        return typeof toolUseId === "string" ? byId.get(toolUseId) : undefined;
      } catch {
        return undefined;
      }
    },
    drop(toolUseId) {
      try {
        if (typeof toolUseId === "string") byId.delete(toolUseId);
      } catch {
        /* never throws */
      }
    },
  };
}
