// Bisect guard (W2 spec 3.7, 2.11; ADR-0086). Pure helpers for the governor's opt-in rule: lint a
// `git bisect run` oracle and read a `git bisect` call from a shell segment. The governor does the
// file read and the worktree check; nothing here touches the disk.
import { gitCall, type BashSegment } from "./bash-walk";

/** Words in front of the oracle path that only run it (`sh o.sh`, `bun o.sh`). */
const RUNNERS = new Set(["sh", "bash", "dash", "zsh", "bun", "node", "python", "python3"]);
/** A line that does nothing a bisect could learn from: `exit <n>`, `true`, `false`, `:`. */
const CONSTANT_LINE = /^(exit(\s+\d+)?|true|false|:)\s*(#.*)?$/;
/** Lines removed before the constant check: they set up or print, but decide nothing. */
const NOISE_LINE = /^(set|echo|printf)(\s|$)/;

export type OracleFinding = "oracle_missing" | "oracle_too_big" | "oracle_empty" | "oracle_constant";

/** A finding for an oracle script that cannot tell good from bad, or undefined when it looks real.
 *  `text` undefined = the file could not be read. */
export function lintOracle(text: string | undefined, maxBytes: number): OracleFinding | undefined {
  if (text === undefined) return "oracle_missing";
  if (Buffer.byteLength(text) > maxBytes) return "oracle_too_big";
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  if (lines.length === 0) return "oracle_empty";
  const decisive = lines.filter((l) => !NOISE_LINE.test(l));
  return decisive.every((l) => CONSTANT_LINE.test(l)) ? "oracle_constant" : undefined;
}

/** The program words that decide nothing: `true`, `false`, `:`, `exit <n>`. */
const CONSTANT_COMMAND = /^(true|false|:|exit)$/;
/** `sh -c '…'` right after `bisect run`: the inline script. */
const INLINE_ORACLE = /\bbisect\s+run\s+(?:ba|z|da)?sh\s+(?:-\w+\s+)*-[A-Za-z]*c[A-Za-z]*\s+("(?:[^"\\]|\\.)*"|'[^']*')/g;

/** The inline `sh -c` scripts given as `git bisect run` oracles in a raw command line (the shell walker
 *  removes nested `sh -c` code from the segment, so the oracle is read from the text). */
export function inlineBisectOracles(command: string): string[] {
  return [...command.matchAll(INLINE_ORACLE)].map((m) => m[1]!.slice(1, -1).replace(/;/g, "\n"));
}

/** `git bisect <sub>` in a segment: the subcommand, the repository git works in and, for `run`, the
 *  oracle script path. A program name (no `/`, no `.sh`) is not a file, so it has no oracle; a constant
 *  program (`true`, `false`, `:`) sets `constantCommand`. */
export function bisectCall(seg: BashSegment): { sub: string; repo: string; oracle?: string; constantCommand?: true } | undefined {
  const git = gitCall(seg);
  if (!git || git.sub !== "bisect") return undefined;
  const sub = git.args[0] ?? "";
  if (sub !== "run") return { sub, repo: git.repo };
  const word = git.args.slice(1).find((w) => !RUNNERS.has(w) && !w.startsWith("-"));
  const isPath = word !== undefined && (word.includes("/") || word.includes(".sh"));
  const constant = !isPath && word !== undefined && CONSTANT_COMMAND.test(word);
  return { sub, repo: git.repo, ...(isPath ? { oracle: word } : {}), ...(constant ? { constantCommand: true as const } : {}) };
}
