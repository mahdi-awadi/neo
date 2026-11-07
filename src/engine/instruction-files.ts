// Instruction and memory files are write-protected on autonomous paths (ADR-0094).
// This module holds the set (config), the launch -> mode table (code), the approval-card preview.
// Types only from ../config and ./budget: config.ts imports governor.ts, which imports this module,
// so there must be no runtime cycle. Never import governor.ts here.
import { homedir } from "node:os";
import { basename, relative, resolve, sep } from "node:path";
import type { WorkerPathName } from "../config";
import type { Verdict } from "../types";
import type { WorkClass } from "./budget";
import { realish } from "./bash-walk";
import { findSecret } from "./secret-patterns";
import { writeItemsOf } from "./write-paths";

export interface InstructionFilesCfg {
  enabled: boolean;
  /** File names that are instruction files anywhere (exact match). */
  names: string[];
  /** A path with one of these segments is an instruction file. */
  dirs: string[];
  /** Directly under the session's project folder. */
  projectDirs: string[];
  previewChars: number;
  check: { enabled: boolean; maxFiles: number; maxFileBytes: number; claudeEntries: string[]; itemHours: number };
}

export const DEFAULT_INSTRUCTION_FILES_CFG: InstructionFilesCfg = {
  enabled: true,
  names: ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "MEMORY.md", ".mcp.json"],
  dirs: [".claude", ".codex"],
  projectDirs: ["memory"],
  previewChars: 600,
  check: {
    enabled: true,
    maxFiles: 200,
    maxFileBytes: 1048576,
    claudeEntries: ["settings.json", "settings.local.json", "CLAUDE.md", "rules", "agents", "commands", "skills", "hooks"],
    itemHours: 72,
  },
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : d);
/** An array of plain names (no empty string, no `/`); anything else keeps the default. */
const nameList = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0 && !x.includes("/")) ? [...(v as string[])] : d;

/** Read `governor.instructionFiles`; a bad value keeps that key's default. */
export function readInstructionFilesCfg(raw: unknown): InstructionFilesCfg {
  const D = DEFAULT_INSTRUCTION_FILES_CFG;
  if (!isObj(raw)) return { ...D, names: [...D.names], dirs: [...D.dirs], projectDirs: [...D.projectDirs], check: { ...D.check, claudeEntries: [...D.check.claudeEntries] } };
  const c = isObj(raw.check) ? raw.check : {};
  return {
    enabled: bool(raw.enabled, D.enabled),
    names: nameList(raw.names, D.names),
    dirs: nameList(raw.dirs, D.dirs),
    projectDirs: nameList(raw.projectDirs, D.projectDirs),
    previewChars: posInt(raw.previewChars, D.previewChars),
    check: {
      enabled: bool(c.enabled, D.check.enabled),
      maxFiles: posInt(c.maxFiles, D.check.maxFiles),
      maxFileBytes: posInt(c.maxFileBytes, D.check.maxFileBytes),
      claudeEntries: nameList(c.claudeEntries, D.check.claudeEntries),
      itemHours: posInt(c.itemHours, D.check.itemHours),
    },
  };
}

export type InstructionMode = "ask" | "deny";
export interface InstructionGuard {
  mode: InstructionMode;
  cfg: InstructionFilesCfg;
}
export interface Launch {
  path: WorkerPathName;
  workClass: WorkClass;
  customer: boolean;
}

/** The mode table (code, not config: a typo can never open a path). null = an operator path, or the rule is off.
 *  - company, project: the operator's own sessions -> none.
 *  - dispatch, interactive (the operator ordered it) -> none; background (the engine started it) -> ask.
 *  - customer-driven work, and every other path (their escalations are denied anyway) -> deny. */
export function instructionGuardFor(launch: Launch, cfg: InstructionFilesCfg): InstructionGuard | null {
  if (!cfg.enabled) return null;
  if (launch.customer) return { mode: "deny", cfg };
  if (launch.path === "company" || launch.path === "project") return null;
  if (launch.path === "dispatch") return launch.workClass === "interactive" ? null : { mode: "ask", cfg };
  return { mode: "deny", cfg };
}

/** The rule an absolute path matches (`"CLAUDE.md"`, `".claude/"`, `"memory/"`), or undefined. The path as written and
 *  its real path are both judged, so a symlink into `~/.claude` is protected. `_home` is reserved: the user's
 *  `~/.claude` and `~/.codex` are matched by the `dirs` rule. */
export function instructionFileOf(abs: string, projectFolder: string, cfg: InstructionFilesCfg, _home: string = homedir()): string | undefined {
  const folders = [resolve(projectFolder), realish(resolve(projectFolder))];
  for (const cand of [resolve(abs), realish(resolve(abs))]) {
    const name = basename(cand);
    if (cfg.names.includes(name)) return name;
    const seg = cand.split(sep).find((s) => cfg.dirs.includes(s));
    if (seg) return `${seg}/`;
    for (const folder of folders) {
      const rel = relative(folder, cand);
      if (!rel || rel.startsWith("..") || rel === ".") continue;
      const parts = rel.split(sep);
      if (parts.length > 1 && cfg.projectDirs.includes(parts[0]!)) return `${parts[0]}/`;
    }
  }
  return undefined;
}

const PREVIEW_HEAD_LINES = 10;

const prefixed = (sign: string, text: string): string => text.split("\n").map((l) => `${sign} ${l}`).join("\n");
const cap = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…(${s.length - max} more characters)` : s);

/** A short preview of what a call would write, for the approval card. Capped at `maxChars`; withheld when the
 *  full text matches a secret pattern. */
export function instructionPreview(tool: string, input: Record<string, unknown>, maxChars: number): string {
  const s = (v: unknown): string => (typeof v === "string" ? v : "");
  let full: string;
  let tail = "";
  if (tool === "Edit") {
    full = `${prefixed("-", s(input.old_string))}\n${prefixed("+", s(input.new_string))}`;
  } else if (tool === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    full = edits.filter(isObj).map((e) => `${prefixed("-", s(e.old_string))}\n${prefixed("+", s(e.new_string))}`).join("\n");
  } else if (tool === "Write") {
    const lines = s(input.content).split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    full = lines.slice(0, PREVIEW_HEAD_LINES).join("\n");
    tail = `\n(${lines.length} lines in all)`;
  } else if (tool === "NotebookEdit") {
    full = s(input.new_source);
  } else if (tool === "Bash") {
    full = s(input.command);
  } else {
    full = "";
  }
  const secret = findSecret(full);
  if (secret) return `(preview withheld: it looks like a secret: ${secret})`;
  return cap(full, maxChars) + tail;
}

const GUARDED_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"]);
const SHOWN_PATHS = 5;

/** The instruction files one call writes, as absolute paths in walk order (no duplicates). Hidden git targets are
 *  ignored: the instruction check covers them. `at.start` is the shell folder (ADR-0092); `at.folder` the project. */
export function instructionTargets(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, cfg: InstructionFilesCfg): string[] {
  if (!GUARDED_TOOLS.has(tool)) return [];
  const out: string[] = [];
  for (const item of writeItemsOf(tool, input, at.start)) {
    if ("path" in item && instructionFileOf(item.path, at.folder, cfg) && !out.includes(item.path)) out.push(item.path);
  }
  return out;
}

const named = (paths: string[]): string => (paths.length > SHOWN_PATHS ? `${paths.slice(0, SHOWN_PATHS).join(", ")} and ${paths.length - SHOWN_PATHS} more` : paths.join(", "));

/** The verdict for one call: a deny, a fenced escalation with the preview, or undefined (no instruction file written). */
export function instructionVerdict(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, g: InstructionGuard): Verdict | undefined {
  const paths = instructionTargets(tool, input, at, g.cfg);
  if (paths.length === 0) return undefined;
  if (g.mode === "deny") {
    return {
      deny: `Instruction file: ${named(paths)}. On this unattended run Neo does not let a worker change CLAUDE.md, AGENTS.md, MEMORY.md, memory files, .mcp.json, .claude/ or .codex/. Finish the rest of the task, and put the change you propose for this file in your final result; the operator decides.`,
    };
  }
  return {
    escalate: `A background run wants to change an instruction file that every later session reads: ${named(paths)}\n\n${instructionPreview(tool, input, g.cfg.previewChars)}\n\nAllow only if you want this change kept.`,
    fenced: true,
  };
}
