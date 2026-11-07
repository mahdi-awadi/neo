// Instruction and memory files are write-protected on autonomous paths (ADR-0094).
// This module holds the set (config), the launch -> mode table (code), the approval-card preview.
// Types only from ../config and ./budget: config.ts imports governor.ts, which imports this module,
// so there must be no runtime cycle. Never import governor.ts here.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { WorkerPathName } from "../config";
import type { Verdict } from "../types";
import type { WorkClass } from "./budget";
import { realish } from "./bash-walk";
import { findSecret } from "./secret-patterns";
import { encodeCwd } from "./encode-cwd";
import { git } from "./git-read";
import { writeItemsOf } from "./write-paths";

export interface InstructionFilesCfg {
  enabled: boolean;
  /** File names that are instruction files anywhere (exact match). */
  names: string[];
  /** A path with one of these segments is an instruction file. */
  dirs: string[];
  /** Directly under the session's project folder. */
  projectDirs: string[];
  /** Exact absolute paths (`~/` = the home folder), and everything below them: files outside any project that
   *  configure the CLI (`~/.claude.json`, the managed settings). Protected by the rule; not hashed by the check
   *  (the CLI rewrites `~/.claude.json` on its own). */
  files: string[];
  previewChars: number;
  check: { enabled: boolean; maxFiles: number; maxFileBytes: number; claudeEntries: string[]; itemHours: number };
}

export const DEFAULT_INSTRUCTION_FILES_CFG: InstructionFilesCfg = {
  enabled: true,
  names: ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md", "MEMORY.md", ".mcp.json"],
  dirs: [".claude", ".codex", ".agents"],
  projectDirs: ["memory"],
  files: ["~/.claude.json", "/etc/claude-code"],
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
/** An array of absolute paths (`/…` or `~/…`); anything else keeps the default. */
const pathList = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && (x.startsWith("/") || x.startsWith("~/")) && x.length > 1) ? [...(v as string[])] : d;

/** Read `governor.instructionFiles`; a bad value keeps that key's default. */
export function readInstructionFilesCfg(raw: unknown): InstructionFilesCfg {
  const D = DEFAULT_INSTRUCTION_FILES_CFG;
  if (!isObj(raw)) return { ...D, names: [...D.names], dirs: [...D.dirs], projectDirs: [...D.projectDirs], files: [...D.files], check: { ...D.check, claudeEntries: [...D.check.claudeEntries] } };
  const c = isObj(raw.check) ? raw.check : {};
  return {
    enabled: bool(raw.enabled, D.enabled),
    names: nameList(raw.names, D.names),
    dirs: nameList(raw.dirs, D.dirs),
    projectDirs: nameList(raw.projectDirs, D.projectDirs),
    files: pathList(raw.files, D.files),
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
  /** Which launch this guard is for (`dispatch`, `loop`, `customer`, ...): named in the check's event. */
  launch?: string;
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
  if (launch.customer) return { mode: "deny", cfg, launch: "customer" };
  if (launch.path === "company" || launch.path === "project") return null;
  if (launch.path === "dispatch") return launch.workClass === "interactive" ? null : { mode: "ask", cfg, launch: "dispatch" };
  return { mode: "deny", cfg, launch: launch.path };
}

/** The rule an absolute path matches (`"CLAUDE.md"`, `".claude/"`, `"memory/"`, `"~/.claude.json"`), or undefined.
 *  The path as written and its real path are both judged, so a symlink into `~/.claude` is protected. A protected
 *  directory is itself protected (`mv memory /tmp`), and so is a write into it. `home` expands `~/` in `files`. */
export function instructionFileOf(abs: string, projectFolder: string, cfg: InstructionFilesCfg, home: string = homedir()): string | undefined {
  const folders = [resolve(projectFolder), realish(resolve(projectFolder))];
  const files = cfg.files.map((f) => (f.startsWith("~/") ? join(home, f.slice(2)) : f));
  for (const cand of [resolve(abs), realish(resolve(abs))]) {
    const name = basename(cand);
    if (cfg.names.includes(name)) return name;
    const seg = cand.split(sep).find((s) => cfg.dirs.includes(s));
    if (seg) return `${seg}/`;
    const file = files.find((f) => cand === f || cand.startsWith(f + sep));
    if (file) return file;
    for (const folder of folders) {
      const rel = relative(folder, cand);
      if (!rel || rel.startsWith("..") || rel === ".") continue;
      const parts = rel.split(sep);
      if (cfg.projectDirs.includes(parts[0]!)) return `${parts[0]}/`;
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
  } else if (tool === "Bash" || tool === "Monitor") {
    full = s(input.command);
  } else if (isMemoryTool(tool)) {
    full = `${s(input.op)} ${s(input.file)}: ${s(input.text) || s(input.old_text)}`;
  } else {
    full = "";
  }
  const secret = findSecret(full);
  if (secret) return `(preview withheld: it looks like a secret: ${secret})`;
  return cap(full, maxChars) + tail;
}

const GUARDED_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Monitor"]);
const SHOWN_PATHS = 5;
/** Argument names a foreign MCP tool uses for the file it writes. */
const MCP_PATH_KEYS = ["file_path", "filePath", "path", "output"];
const MEMORY_FILES = new Set(["MEMORY.md", "USER.md"]);
const GLOB_CHARS = /[*?[{]/;
const GLOB_SCAN_CAP = 5000;

/** Neo's memory tool (`mcp__<server>__memory`): it edits memory/MEMORY.md or memory/USER.md of the project. */
const isMemoryTool = (tool: string): boolean => /^mcp__.+__memory$/.test(tool);

/** Does the glob `abs` expand to something protected? Judged on what exists now (shell expansion), capped:
 *  past the cap it counts as protected (fail closed). */
function globHitsProtected(abs: string, folder: string, cfg: InstructionFilesCfg): boolean {
  const parts = abs.split(sep);
  const first = parts.findIndex((p) => GLOB_CHARS.test(p));
  const root = parts.slice(0, first).join(sep) || sep;
  try {
    let seen = 0;
    for (const hit of new Bun.Glob(parts.slice(first).join("/")).scanSync({ cwd: root, absolute: true, onlyFiles: false })) {
      if (instructionFileOf(hit, folder, cfg)) return true;
      if (++seen >= GLOB_SCAN_CAP) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/** The protected files a whole-tree git operation in `dir` can rewrite: tracked or untracked instruction files
 *  below it (git's own list), plus the protected entries directly in it. */
function protectedInTree(dir: string, folder: string, cfg: InstructionFilesCfg): string[] {
  const out = new Set<string>();
  const specs = [...cfg.names.map((n) => `:(glob)**/${n}`), ...cfg.dirs.map((d) => `:(glob)**/${d}/**`), ...cfg.projectDirs.map((d) => `${d}/**`)];
  const listed = git(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...specs]);
  for (const rel of listed?.split("\0").filter(Boolean) ?? []) out.add(join(dir, rel));
  for (const n of [...cfg.names, ...cfg.dirs, ...cfg.projectDirs]) {
    const p = join(dir, n);
    if (existsSync(p) && instructionFileOf(p, folder, cfg)) out.add(p);
  }
  return [...out];
}

/** The instruction files one call writes, as absolute paths in walk order (no duplicates). A move or removal of a
 *  protected path, a write into a protected directory, a glob that expands to one, and a git operation that
 *  rewrites the whole tree all count; a hidden target that only a scan can reveal (find -exec, xargs, patch with no
 *  file) is named by its text. Other hidden git targets are ignored: the instruction check covers them.
 *  `at.start` is the shell folder (ADR-0092); `at.folder` the project. */
export function instructionTargets(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, cfg: InstructionFilesCfg): string[] {
  const out: string[] = [];
  const add = (p: string): void => void (out.includes(p) || out.push(p));
  const protectedPath = (p: string): boolean => (GLOB_CHARS.test(p) ? globHitsProtected(p, at.folder, cfg) : !!instructionFileOf(p, at.folder, cfg));
  if (isMemoryTool(tool)) {
    const file = input.file;
    if (typeof file === "string" && MEMORY_FILES.has(file)) add(join(resolve(at.folder), "memory", file));
    return out;
  }
  if (tool.startsWith("mcp__")) {
    if (tool.startsWith("mcp__neo__")) return out;
    for (const key of MCP_PATH_KEYS) {
      const v = input[key];
      if (typeof v === "string" && v) {
        const p = resolve(resolve(at.start), v);
        if (protectedPath(p)) add(p);
      }
    }
    return out;
  }
  if (!GUARDED_TOOLS.has(tool)) return out;
  for (const item of writeItemsOf(tool, input, at.start)) {
    if ("path" in item) {
      if (protectedPath(item.path)) add(item.path);
    } else if ("tree" in item) {
      for (const p of protectedInTree(item.tree, at.folder, cfg)) add(p);
    } else if (item.guarded) add(item.hidden);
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

// ---- The instruction check (spec 6): detect what the governor cannot see ----

/** The file system the snapshot reads through; tests inject a fake that records every look. */
export interface SnapshotFs {
  /** Regular files under `dir`, at most `maxDepth` levels deep, as absolute paths. Missing dir -> []. */
  list(dir: string, maxDepth: number): string[];
  stat(path: string): { size: number; mtimeMs: number } | undefined;
  /** The file's bytes, or undefined if unreadable. */
  read(path: string, maxBytes: number): Buffer | undefined;
  /** Tracked and untracked (not ignored) files of the repo, relative to `folder`; undefined if it is no repo. */
  gitFiles(folder: string): string[] | undefined;
}
export interface InstructionSnapshot {
  hashes: ReadonlyMap<string, string>;
  truncated: boolean;
}

const LIST_DEPTH = 6;

export const realSnapshotFs: SnapshotFs = {
  list(dir, maxDepth) {
    const out: string[] = [];
    const walk = (d: string, depth: number): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(d, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) walk(full, depth + 1);
        } else if (e.isFile() || e.isSymbolicLink()) out.push(full);
      }
    };
    walk(dir, 1);
    return out;
  },
  stat(path) {
    try {
      const st = statSync(path);
      return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  },
  read(path, maxBytes) {
    try {
      const buf = readFileSync(path);
      return buf.length <= maxBytes ? buf : undefined;
    } catch {
      return undefined;
    }
  },
  gitFiles(folder) {
    const out = git(folder, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    return out === undefined ? undefined : out.split("\0").filter(Boolean);
  },
};

/** The files spec 6.2 names, in a fixed order, without duplicates. Nothing here reads file content. */
function candidatesOf(folder: string, cfg: InstructionFilesCfg, fs: SnapshotFs, home: string): string[] {
  const out = new Set<string>();
  const add = (p: string): void => void out.add(p);
  for (const name of cfg.names) add(join(folder, name));
  for (const rel of fs.gitFiles(folder) ?? []) if (cfg.names.includes(basename(rel))) add(join(folder, rel));
  for (const entry of cfg.check.claudeEntries) {
    const p = join(folder, ".claude", entry);
    add(p); // a file entry; a folder entry has no stat and is listed below
    for (const f of fs.list(p, LIST_DEPTH)) add(f);
  }
  for (const f of fs.list(join(folder, ".codex"), LIST_DEPTH)) add(f);
  for (const f of fs.list(join(folder, "memory"), 1)) if (f.endsWith(".md")) add(f);
  for (const name of ["CLAUDE.md", "settings.json", "settings.local.json"]) add(join(home, ".claude", name));
  for (const f of fs.list(join(home, ".claude", "projects", encodeCwd(folder), "memory"), LIST_DEPTH)) add(f);
  add(join(home, ".codex", "config.toml"));
  add(join(home, ".codex", "AGENTS.md"));
  return [...out];
}

/** SHA-256 of each instruction file below the caps. A file over `maxFileBytes` is hashed by size and mtime, so its
 *  content is never read. At most `maxFiles` files; `truncated` says the cap cut the list. */
export function snapshotInstructions(folder: string, cfg: InstructionFilesCfg, fs: SnapshotFs = realSnapshotFs, home: string = homedir()): InstructionSnapshot {
  const hashes = new Map<string, string>();
  let truncated = false;
  for (const path of candidatesOf(resolve(folder), cfg, fs, home)) {
    const st = fs.stat(path);
    if (!st) continue;
    if (hashes.size >= cfg.check.maxFiles) {
      truncated = true;
      break;
    }
    const h = createHash("sha256");
    if (st.size > cfg.check.maxFileBytes) h.update(`size:${st.size}:mtime:${st.mtimeMs}`);
    else {
      const bytes = fs.read(path, cfg.check.maxFileBytes);
      if (!bytes) continue;
      h.update(bytes);
    }
    hashes.set(path, h.digest("hex"));
  }
  return { hashes, truncated };
}

/** What changed between two snapshots, each list sorted. */
export function instructionChanges(before: InstructionSnapshot, after: InstructionSnapshot): { changed: string[]; added: string[]; removed: string[] } {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [p, h] of after.hashes) {
    const was = before.hashes.get(p);
    if (was === undefined) added.push(p);
    else if (was !== h) changed.push(p);
  }
  for (const p of before.hashes.keys()) if (!after.hashes.has(p)) removed.push(p);
  return { changed: changed.sort(), added: added.sort(), removed: removed.sort() };
}
