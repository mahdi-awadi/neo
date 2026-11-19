// Plan P2 2.8: reads that stay small. Config `workerToolOutput.reads` (off by default). One watch per query, used by
// the governor's PreToolUse hook on an ALLOWED call only (never by canUseTool, so a call is counted once):
//  - a whole-file Read above `maxWholeFileBytes` is refused with an outline and a request for a line range;
//  - a second Read of the same unchanged file (same range) by the same agent is refused once with "unchanged since
//    your last read". Never twice in a row, and the record is cleared on a compaction, so a worker whose earlier
//    result is gone can always read again (SDK 0.3.317 dropped its own `file_unchanged` answer);
//  - a Bash `grep`, `rg`, `find` or `ls` at the head of a command gets a hint to use Grep, Glob or codebase-memory.
// Any error is no opinion: the Read runs. The texts are model-facing English constants, like `sleep-poll.ts`.
import { closeSync, openSync, readSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { walkBash } from "./bash-walk";
import { fileKind, SNIFF_BYTES } from "./file-kind";

export interface WorkerReadsCfg {
  enabled: boolean;
  /** A whole-file Read of a larger file gets the outline. */
  maxWholeFileBytes: number;
  /** Answer a repeated Read of an unchanged file with "unchanged". */
  unchanged: boolean;
  /** Hint on a Bash grep/rg/find/ls. */
  searchHint: boolean;
}

export const DEFAULT_WORKER_READS: Readonly<WorkerReadsCfg> = Object.freeze({ enabled: false, maxWholeFileBytes: 20000, unchanged: true, searchHint: true });

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Strict, like the rest of `workerToolOutput`: a wrong type throws at config load. */
export function parseWorkerReadsCfg(value: unknown): WorkerReadsCfg {
  if (value === undefined) return { ...DEFAULT_WORKER_READS };
  if (!record(value)) throw new Error("workerToolOutput.reads must be an object");
  const cfg = { ...DEFAULT_WORKER_READS, ...value };
  if (typeof cfg.enabled !== "boolean" || typeof cfg.unchanged !== "boolean" || typeof cfg.searchHint !== "boolean") {
    throw new Error("workerToolOutput.reads flags must be boolean");
  }
  if (!Number.isInteger(cfg.maxWholeFileBytes) || cfg.maxWholeFileBytes < 2000 || cfg.maxWholeFileBytes > 10_000_000) {
    throw new Error("workerToolOutput.reads.maxWholeFileBytes must be an integer from 2000 to 10000000");
  }
  return { enabled: cfg.enabled, maxWholeFileBytes: cfg.maxWholeFileBytes, unchanged: cfg.unchanged, searchHint: cfg.searchHint };
}

const OUTLINE_MAX = 80;
const OUTLINE_LINE_CHARS = 120;
/** Files larger than this get no outline (reading them to build one costs more than it saves). */
const OUTLINE_READ_MAX = 2_000_000;
const DECLARATION = /^\s{0,4}(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:function\*?|class|interface|type|enum|const|let|var|def|func|fn|struct|impl|trait|module|namespace|package)\b/;
const HEADING = /^#{1,6}\s/;

/** The declaration and heading lines of a text, as `line: text`, at most 80. */
export function outlineOf(text: string): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < OUTLINE_MAX; i++) {
    const line = lines[i]!;
    if (DECLARATION.test(line) || HEADING.test(line)) out.push(`${i + 1}: ${line.trimEnd().slice(0, OUTLINE_LINE_CHARS)}`);
  }
  return out;
}

const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "find", "ls"]);

/** True when a simple command that is not fed by a pipe starts with grep, rg, find or ls. */
export function isShellSearch(command: string): boolean {
  return walkBash(command, "/", (seg) => (seg.stdin !== "pipe" && SEARCH_COMMANDS.has(basename(seg.words[0] ?? "")) ? true : undefined)) === true;
}

export const SHELL_SEARCH_HINT =
  "Neo: search with the Grep and Glob tools, or codebase-memory (search_code, search_graph) when the project has an index, not Bash grep, find or ls: their output is smaller.";

function bigFileText(path: string, bytes: number, max: number, outline: string[] | undefined): string {
  const head = `Neo: not read. ${path} is ${bytes} bytes, above the whole-file limit of ${max} bytes. Read it again with offset and limit for the lines you need, or use Grep.`;
  if (!outline) return head;
  if (outline.length === 0) return `${head} No outline found: use Grep to find the lines.`;
  return `${head} Outline (line: text):\n${outline.join("\n")}`;
}

const UNCHANGED_TEXT = (path: string) =>
  `Neo: ${path} is unchanged since your last read of this range in this session (same size and time). Use that result. If you no longer have it, read again: the next identical Read runs.`;

export interface ReadAnswer {
  /** Refuse the call with this text (the model reads it as the tool's result). */
  deny?: string;
  /** Context added to an allowed call. */
  hint?: string;
}

export interface ReadWatch {
  /** One allowed call by one agent (`main` or the helper's id). Undefined = no opinion. */
  onCall(agent: string, tool: string, input: unknown, cwd: string): ReadAnswer | undefined;
  /** Forget every read (a compaction removed the earlier results). */
  reset(): void;
}

/** Text views the outline and the size rule apply to; images, PDFs and media are read by the tool's own rules. */
function isText(path: string): boolean {
  if (/\.ipynb$/i.test(path)) return false;
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(SNIFF_BYTES);
    const n = readSync(fd, head, 0, SNIFF_BYTES, 0);
    const view = fileKind(path, head.subarray(0, n)).view;
    return view === "text" || view === "markdown" || view === "svg" || view === "download";
  } finally {
    closeSync(fd);
  }
}

export function createReadWatch(cfg: WorkerReadsCfg): ReadWatch {
  // agent -> key (path + range) -> what was seen
  const seen = new Map<string, Map<string, { mtimeMs: number; size: number; answered: boolean }>>();
  return {
    reset() {
      seen.clear();
    },
    onCall(agent, tool, input, cwd) {
      try {
        if (!record(input)) return undefined;
        if (tool === "Bash") {
          return cfg.searchHint && typeof input.command === "string" && isShellSearch(input.command) ? { hint: SHELL_SEARCH_HINT } : undefined;
        }
        if (tool !== "Read" || typeof input.file_path !== "string" || input.file_path === "") return undefined;
        if (input.pages !== undefined) return undefined;
        const path = isAbsolute(input.file_path) ? input.file_path : resolve(cwd, input.file_path);
        const st = statSync(path, { throwIfNoEntry: false });
        if (!st?.isFile()) return undefined;
        const ranged = input.offset !== undefined || input.limit !== undefined;
        if (!ranged && st.size > cfg.maxWholeFileBytes && isText(path)) {
          const outline = st.size <= OUTLINE_READ_MAX ? outlineOf(readFileSync(path, "utf8")) : undefined;
          return { deny: bigFileText(input.file_path, st.size, cfg.maxWholeFileBytes, outline) };
        }
        if (!cfg.unchanged) return undefined;
        const key = `${path}\u0000${String(input.offset ?? "")}\u0000${String(input.limit ?? "")}`;
        let mine = seen.get(agent);
        if (!mine) seen.set(agent, (mine = new Map()));
        const before = mine.get(key);
        if (before && before.mtimeMs === st.mtimeMs && before.size === st.size && !before.answered) {
          before.answered = true;
          return { deny: UNCHANGED_TEXT(input.file_path) };
        }
        mine.set(key, { mtimeMs: st.mtimeMs, size: st.size, answered: false });
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}
