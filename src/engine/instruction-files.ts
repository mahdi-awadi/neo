// Instruction and memory files are write-protected on autonomous paths (ADR-0094).
// This module holds the set (config), the launch -> mode table (code), the approval-card preview.
// Types only from ../config and ./budget: config.ts imports governor.ts, which imports this module,
// so there must be no runtime cycle. Never import governor.ts here.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { WorkerPathName } from "../config";
import type { Verdict } from "../types";
import type { WorkClass } from "./budget";
import type { Ledger } from "./ledger";
import { GIT_WRITE, gitCall, realish, walkBash, type BashSegment } from "./bash-walk";
import { findSecret } from "./secret-patterns";
import { autoMemoryDir } from "./memory-dir";
import { git, type GitRunner } from "./git-read";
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
  /** Folder pairs (relative, like `.claude/skills`) under which a write installs a skill or a plugin. Any path that holds one
   *  of these is an install, in a project or in the home folder (plan v2 S.4). Empty = the install rule is off. */
  skillDirs: string[];
  check: { enabled: boolean; maxFiles: number; maxFileBytes: number; claudeEntries: string[]; itemHours: number;
    /** The most directory entries the check walks in one folder tree before it stops and says `truncated`. */
    maxListed: number;
  };
}

export const DEFAULT_INSTRUCTION_FILES_CFG: InstructionFilesCfg = {
  enabled: true,
  names: ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md", "MEMORY.md", ".mcp.json"],
  dirs: [".claude", ".codex", ".agents"],
  projectDirs: ["memory"],
  files: ["~/.claude.json", "/etc/claude-code"],
  previewChars: 600,
  skillDirs: [".claude/skills", ".claude/plugins"],
  check: {
    enabled: true,
    maxFiles: 200,
    maxFileBytes: 1048576,
    claudeEntries: ["settings.json", "settings.local.json", "CLAUDE.md", "rules", "agents", "commands", "skills", "hooks"],
    itemHours: 72,
    maxListed: 5000,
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

/** An array of relative folder paths (no leading `/`, no `..`, no empty part); anything else keeps the default. */
const relDirList = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0 && !x.startsWith("/") && x.split("/").every((p) => p !== "" && p !== "." && p !== ".."))
    ? [...(v as string[])] : d;

/** Read `governor.instructionFiles`; a bad value keeps that key's default. */
export function readInstructionFilesCfg(raw: unknown): InstructionFilesCfg {
  const D = DEFAULT_INSTRUCTION_FILES_CFG;
  if (!isObj(raw)) return { ...D, names: [...D.names], dirs: [...D.dirs], projectDirs: [...D.projectDirs], files: [...D.files], skillDirs: [...D.skillDirs], check: { ...D.check, claudeEntries: [...D.check.claudeEntries] } };
  const c = isObj(raw.check) ? raw.check : {};
  return {
    enabled: bool(raw.enabled, D.enabled),
    names: nameList(raw.names, D.names),
    dirs: nameList(raw.dirs, D.dirs),
    projectDirs: nameList(raw.projectDirs, D.projectDirs),
    files: pathList(raw.files, D.files),
    previewChars: posInt(raw.previewChars, D.previewChars),
    skillDirs: relDirList(raw.skillDirs, D.skillDirs),
    check: {
      enabled: bool(c.enabled, D.check.enabled),
      maxFiles: posInt(c.maxFiles, D.check.maxFiles),
      maxFileBytes: posInt(c.maxFileBytes, D.check.maxFileBytes),
      claudeEntries: nameList(c.claudeEntries, D.check.claudeEntries),
      itemHours: posInt(c.itemHours, D.check.itemHours),
      maxListed: posInt(c.maxListed, D.check.maxListed),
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
  return instructionFileOfPaths([resolve(abs), realish(resolve(abs))], [resolve(projectFolder), realish(resolve(projectFolder))], cfg, home);
}

/** Pure classification for already-confined paths: performs no host filesystem lookups. */
export function instructionFileOfPaths(paths: readonly string[], folders: readonly string[], cfg: InstructionFilesCfg, home: string = homedir()): string | undefined {
  const files = cfg.files.map((f) => (f.startsWith("~/") ? join(home, f.slice(2)) : f));
  for (const cand of paths) {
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
const GLOB_CHARS = /[*?[{]/;
const GLOB_SCAN_CAP = 5000;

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
function protectedInTree(dir: string, folder: string, cfg: InstructionFilesCfg, deep = false): string[] {
  const out = new Set<string>();
  // A recursive removal or a move takes everything below `dir`: walk it (symlinks are not followed), capped; past the
  // cap the folder itself counts (fail closed). A protected entry is named, not entered.
  if (deep && instructionFileOf(dir, folder, cfg)) return []; // already named by its own path item
  if (deep) {
    const stack = [dir];
    let seen = 0;
    while (stack.length) {
      const d = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
        const p = join(d, e.name);
        if (++seen > GLOB_SCAN_CAP) return [dir];
        if (instructionFileOf(p, folder, cfg)) out.add(p);
        else if (e.isDirectory()) stack.push(p);
      }
    }
    return [...out].sort();
  }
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
      for (const p of protectedInTree(item.tree, at.folder, cfg, item.deep === true)) add(p);
    } else if (item.guarded) add(item.hidden);
  }
  return out;
}

const named = (paths: string[]): string => (paths.length > SHOWN_PATHS ? `${paths.slice(0, SHOWN_PATHS).join(", ")} and ${paths.length - SHOWN_PATHS} more` : paths.join(", "));

/** The verdict for one call: a deny, a fenced escalation with the preview, or undefined (no instruction file written). */
export function instructionVerdict(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, g: InstructionGuard): Verdict | undefined {
  const paths = instructionTargets(tool, input, at, g.cfg);
  if (paths.length === 0) return undefined;
  return instructionPathsVerdict(paths, tool, input, g);
}

/** Reuse the same verdict and preview for engine-proven confined instruction targets. */
export function instructionPathsVerdict(paths: string[], tool: string, input: Record<string, unknown>, g: InstructionGuard): Verdict | undefined {
  if (!paths.length) return undefined;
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

// ---- Skill and plugin installs (plan v2 S.4): skills stay local or signed ----

/** The `skillDirs` entry an absolute path lies at or under (as written or as its real path), or undefined. */
export function skillDirOf(abs: string, cfg: Pick<InstructionFilesCfg, "skillDirs">): string | undefined {
  for (const cand of [abs, realish(abs)]) {
    const parts = cand.split(sep);
    for (const d of cfg.skillDirs) {
      const want = d.split("/");
      for (let i = 0; i + want.length <= parts.length; i++) if (want.every((w, k) => parts[i + k] === w)) return d;
    }
  }
  return undefined;
}

/** Package runners whose next word is the program they run (`npx skills add`): runner -> its subcommand, if any. */
const RUNNERS: Record<string, string[] | null> = { npx: null, bunx: null, pnpx: null, pnpm: ["dlx", "exec"], yarn: ["dlx", "exec"], bun: ["x"], npm: ["exec", "x"] };
/** Installer CLIs: program -> the word paths that install. A fact about these programs, not a setting. */
const INSTALLERS: Record<string, string[][]> = {
  claude: [["plugin", "install"], ["plugin", "i"], ["plugin", "add"], ["plugin", "update"], ["plugin", "enable"], ["plugin", "marketplace", "add"], ["plugin", "marketplace", "update"],
    ["plugins", "install"], ["plugins", "add"], ["plugins", "update"], ["plugins", "marketplace", "add"]],
  skills: [["add"], ["install"], ["i"], ["update"]],
};
INSTALLERS["claude-code"] = INSTALLERS.claude!;

/** A package word as a program name: `@scope/name@1.2` -> `name`. */
const pkgName = (w: string): string => basename(w.replace(/^(@[^/]+\/)?([^@]+)(@.*)?$/, "$2"));

/** The words of the program a runner runs (`npx -y skills add x` -> `skills add x`), or the words unchanged. */
function unwrapRunner(words: string[]): string[] {
  const prog = basename(words[0] ?? "");
  const sub = RUNNERS[prog];
  if (sub === undefined) return words;
  let i = 1;
  if (sub !== null) {
    if (!sub.includes(words[1] ?? "")) return words;
    i = 2;
  }
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") continue;
    if (w.startsWith("-")) {
      if (/^(-p|--package|-c|--call)$/.test(w)) i++;
      continue;
    }
    return [pkgName(w), ...words.slice(i + 1)];
  }
  return words;
}

/** The installer command a segment runs (`claude plugin install`, `skills add`), or undefined. */
function installerCommand(words: string[]): string | undefined {
  const w = unwrapRunner(words);
  const prog = basename(w[0] ?? "");
  for (const path of INSTALLERS[prog] ?? []) {
    const ops = w.slice(1).filter((x) => !x.startsWith("-"));
    if (path.every((p, k) => ops[k] === p)) return [prog, ...path].join(" ");
  }
  return undefined;
}

/** The value of `-X v`, `-Xv`, `--long v` or `--long=v` among `args`, else undefined. */
function optValue(args: string[], short: string, long: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === short || w === long) return args[i + 1];
    if (w.startsWith(`${long}=`)) return w.slice(long.length + 1);
    if (short && w.startsWith(short) && !w.startsWith("--") && w.length > short.length) return w.slice(short.length);
  }
  return undefined;
}

const GIT_CLONE_VALUED = new Set(["-b", "--branch", "-o", "--origin", "--depth", "-c", "--config", "--reference", "--separate-git-dir", "-u", "--upload-pack", "--template", "-j", "--jobs", "--filter", "--shallow-since", "--shallow-exclude"]);

/** The folders a fetch-and-unpack command writes into that the shared write reader does not name: `git clone` (its
 *  destination), a git write in a repository, `unzip -d`, `tar -x -C`, `wget -P`, `curl -O`. Absolute paths. */
function unpackTargets(seg: BashSegment): string[] {
  const prog = basename(seg.words[0] ?? "");
  const args = seg.words.slice(1);
  const at = (p: string, base = seg.cwd): string => resolve(resolve(base), p);
  const git = gitCall(seg);
  if (git) {
    if (git.sub === "clone") {
      const pos: string[] = [];
      for (let i = 0; i < git.args.length; i++) {
        const w = git.args[i]!;
        if (GIT_CLONE_VALUED.has(w)) i++;
        else if (!w.startsWith("-")) pos.push(w);
      }
      const dest = pos[1] ?? basename((pos[0] ?? "").replace(/\/+$/, "")).replace(/\.git$/, "");
      return [at(dest || ".", git.base)];
    }
    return GIT_WRITE.test(git.sub) ? [git.repo] : [];
  }
  if (prog === "unzip") return [at(optValue(args, "-d", "--directory") ?? ".")];
  if (prog === "tar" || prog === "bsdtar") {
    const extract = args.some((w) => w === "--extract" || w === "--get" || /^-[A-Za-z]*x/.test(w)) || /^[A-Za-wyz]*x[A-Za-z]*$/.test(args[0] ?? "");
    return extract ? [at(optValue(args, "-C", "--directory") ?? ".")] : [];
  }
  if (prog === "wget") return [at(optValue(args, "-P", "--directory-prefix") ?? ".")];
  if (prog === "curl" && args.some((w) => w === "-O" || w === "--remote-name" || w === "--remote-name-all" || /^-[A-Za-z]*O$/.test(w))) return [at(optValue(args, "", "--output-dir") ?? ".")];
  return [];
}

/** What one call installs as a skill or a plugin, as short texts in walk order (no duplicates): a path under a
 *  `skillDirs` folder it writes, or an installer command. Reads and runs of an installed skill are not installs. */
export function skillInstallTargets(tool: string, input: Record<string, unknown>, at: { start: string }, cfg: Pick<InstructionFilesCfg, "skillDirs">): string[] {
  const out: string[] = [];
  if (cfg.skillDirs.length === 0) return out;
  const add = (p: string): void => void (out.includes(p) || out.push(p));
  const path = (p: string): void => void (skillDirOf(p, cfg) && add(p));
  if (tool.startsWith("mcp__")) {
    if (tool.startsWith("mcp__neo__")) return out;
    for (const key of MCP_PATH_KEYS) {
      const v = input[key];
      if (typeof v === "string" && v) path(resolve(resolve(at.start), v));
    }
    return out;
  }
  if (!GUARDED_TOOLS.has(tool)) return out;
  for (const item of writeItemsOf(tool, input, at.start)) {
    if ("path" in item) path(item.path);
    else if ("tree" in item) path(item.tree);
  }
  if (tool === "Bash" || tool === "Monitor") {
    const command = typeof input.command === "string" ? input.command : "";
    walkBash<never>(command, at.start, (seg) => {
      const inst = installerCommand(seg.words);
      if (inst) add(inst);
      for (const p of unpackTargets(seg)) path(p);
      return undefined;
    });
  }
  return out;
}

/** The verdict for one call: a fenced escalation that names what it installs, or undefined. Off when `cfg.enabled` is false. */
export function skillInstallVerdict(tool: string, input: Record<string, unknown>, at: { start: string }, cfg: InstructionFilesCfg): Verdict | undefined {
  if (!cfg.enabled) return undefined;
  const what = skillInstallTargets(tool, input, at, cfg);
  if (what.length === 0) return undefined;
  return {
    escalate: `A worker wants to install a skill or plugin: ${named(what)}\n\nA skill or plugin runs with your rights in every later session. Allow only if it comes from a source you trust.`,
    fenced: true,
  };
}

// ---- The instruction check (spec 6): detect what the governor cannot see ----

/** A list that may be cut short: `partial` says a cap or an error left files out. */
export type Listing = string[] & { partial?: boolean };
const partialListing = (items: string[]): Listing => Object.assign(items, { partial: true as const });

/** The file system the snapshot reads through; tests inject a fake that records every look. */
export interface SnapshotFs {
  /** Regular files and symlinks under `dir`, at most `maxDepth` levels deep and `maxEntries` entries, as absolute
   *  paths. Missing dir -> []. A cut-short walk is marked `partial`. */
  list(dir: string, maxDepth: number, maxEntries?: number): Listing;
  stat(path: string): { size: number; mtimeMs: number } | undefined;
  /** The file's bytes, or undefined if unreadable. */
  read(path: string, maxBytes: number): Buffer | undefined;
  /** Tracked and untracked (not ignored) files of the repo, relative to `folder`; undefined if it is no repo.
   *  `partial` when the list failed (too big, timeout). */
  gitFiles(folder: string): Listing | undefined;
}
export interface InstructionSnapshot {
  hashes: ReadonlyMap<string, string>;
  truncated: boolean;
  /** The high-value files that were looked at: they are never cut by the cap, so their add/remove is reliable. */
  priority?: ReadonlySet<string>;
}

const LIST_DEPTH = 6;
/** `git ls-files` output can pass the default 1 MB buffer in a big repo. */
const GIT_LIST_MAX_BYTES = 256 * 1024 * 1024;

/** Exact bytes of a regular file within the cap. Never follows a link, never waits for a writer:
 *  a FIFO, a device or a procfs pipe (`/proc/kmsg` reports as a regular file) would block the daemon's only thread. */
export function readRegularInstruction(path: string, max: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    // One extra byte detects growth. Neither a prefix nor a short read is
    // sufficient evidence that the file still matches a recorded write.
    const buf = Buffer.alloc(stat.size + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return n === stat.size ? buf.subarray(0, n) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The real file system. Symlinks are never followed blindly: a link is hashed by its text, plus the content of
 *  its target when that is a regular file (read through the same safe open). */
export function snapshotFsWith(run: GitRunner): SnapshotFs {
  return {
    list(dir, maxDepth, maxEntries = Infinity) {
      const out: string[] = [];
      let partial = false;
      let seen = 0;
      const walk = (d: string, depth: number): void => {
        let entries: Dirent[];
        try {
          entries = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (partial) return;
          if (++seen > maxEntries) {
            partial = true;
            return;
          }
          const full = join(d, e.name);
          if (e.isDirectory()) {
            if (depth < maxDepth) walk(full, depth + 1);
          } else if (e.isFile() || e.isSymbolicLink()) out.push(full);
        }
      };
      walk(dir, 1);
      return partial ? partialListing(out) : out;
    },
    stat(path) {
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink()) return { size: readlinkSync(path).length, mtimeMs: st.mtimeMs };
        return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
      } catch {
        return undefined;
      }
    },
    read(path, maxBytes) {
      try {
        if (!lstatSync(path).isSymbolicLink()) return readRegularInstruction(path, maxBytes);
        const text = Buffer.from(`symlink:${readlinkSync(path)}\0`);
        let target: Buffer | undefined;
        try {
          target = readRegularInstruction(realpathSync(path), maxBytes);
        } catch {
          target = undefined;
        }
        return Buffer.concat([text, target ?? Buffer.alloc(0)]);
      } catch {
        return undefined;
      }
    },
    gitFiles(folder) {
      if (run(folder, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return undefined;
      const out = run(folder, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
      return out === undefined ? partialListing([]) : out.split("\0").filter(Boolean);
    },
  };
}

export const realSnapshotFs: SnapshotFs = snapshotFsWith((folder, args) => git(folder, args, undefined, GIT_LIST_MAX_BYTES));

/** The files spec 6.2 names. `priority` (settings, hooks, MCP and Codex config, CLAUDE.md, AGENTS.md, the memory
 *  index) is always hashed; `rest` is sorted, so a cap cuts the same end every time. Nothing here reads content. */
function candidatesOf(folder: string, cfg: InstructionFilesCfg, fs: SnapshotFs, home: string, memoryDir: string | undefined): { priority: string[]; rest: string[]; partial: boolean } {
  const priority = new Set<string>();
  const rest = new Set<string>();
  let partial = false;
  const cap = cfg.check.maxListed;
  const list = (dir: string, depth: number): string[] => {
    const l = fs.list(dir, depth, cap);
    if (l.partial) partial = true;
    return l;
  };
  const isPriority = (p: string): boolean => cfg.names.includes(basename(p)) || basename(p) === "settings.json" || basename(p) === "settings.local.json" || basename(p) === "config.toml";
  const add = (p: string): void => void ((isPriority(p) ? priority : rest).add(p));
  for (const name of cfg.names) add(join(folder, name));
  const tracked = fs.gitFiles(folder);
  if (tracked?.partial) partial = true;
  for (const rel of tracked ?? []) if (cfg.names.includes(basename(rel))) add(join(folder, rel));
  for (const entry of cfg.check.claudeEntries) {
    const p = join(folder, ".claude", entry);
    add(p); // a file entry; a folder entry has no stat and is listed below
    for (const f of list(p, LIST_DEPTH)) add(f);
  }
  for (const f of list(join(folder, ".codex"), LIST_DEPTH)) add(f);
  for (const f of list(join(folder, "memory"), 1)) if (f.endsWith(".md")) add(f);
  for (const name of ["CLAUDE.md", "settings.json", "settings.local.json"]) add(join(home, ".claude", name));
  // The CLI writes this folder on its own (auto-memory); a run with auto-memory off cannot, so it is not looked at.
  if (memoryDir) for (const f of list(memoryDir, LIST_DEPTH)) add(f);
  add(join(home, ".codex", "config.toml"));
  add(join(home, ".codex", "AGENTS.md"));
  return { priority: [...priority], rest: [...rest].sort(), partial };
}

/** SHA-256 of each instruction file below the caps. A symlink is hashed by its link text (and its target's content
 *  when that is a regular file). A file over `maxFileBytes` is hashed by size and mtime, so its content is never
 *  read. The priority files come first and are never cut; at most `maxFiles` files in all. `truncated` says a cap,
 *  the directory walk limit or a failed git list left files out. */
export function snapshotInstructions(
  folder: string,
  cfg: InstructionFilesCfg,
  fs: SnapshotFs = realSnapshotFs,
  home: string = homedir(),
  opts: { memoryDir?: string | false } = {},
): InstructionSnapshot {
  const hashes = new Map<string, string>();
  const seen = new Set<string>();
  const c = candidatesOf(resolve(folder), cfg, fs, home,
    opts.memoryDir === false ? undefined : opts.memoryDir ?? autoMemoryDir(resolve(folder), { env: {}, home, gitCommonRoot: () => undefined }));
  let truncated = c.partial;
  const hash = (path: string): void => {
    const st = fs.stat(path);
    if (!st) return;
    const h = createHash("sha256");
    if (st.size > cfg.check.maxFileBytes) h.update(`size:${st.size}:mtime:${st.mtimeMs}`);
    else {
      const bytes = fs.read(path, cfg.check.maxFileBytes);
      if (!bytes) return;
      h.update(bytes);
    }
    hashes.set(path, h.digest("hex"));
  };
  for (const path of c.priority) {
    hash(path);
    if (hashes.has(path)) seen.add(path);
  }
  for (const path of c.rest) {
    if (!fs.stat(path)) continue;
    if (hashes.size >= cfg.check.maxFiles) {
      truncated = true;
      break;
    }
    hash(path);
  }
  return { hashes, truncated, priority: seen };
}

/** What changed between two snapshots, each list sorted. When either snapshot was cut short, only files in both are
 *  compared, except the priority files (never cut), whose add and remove are still reported: a cap must not turn
 *  into a false "removed". */
export function instructionChanges(before: InstructionSnapshot, after: InstructionSnapshot): { changed: string[]; added: string[]; removed: string[] } {
  const cut = before.truncated || after.truncated;
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [p, h] of after.hashes) {
    const was = before.hashes.get(p);
    if (was === undefined) {
      if (!cut || after.priority?.has(p)) added.push(p);
    } else if (was !== h) changed.push(p);
  }
  for (const p of before.hashes.keys()) if (!after.hashes.has(p) && (!cut || before.priority?.has(p))) removed.push(p);
  return { changed: changed.sort(), added: added.sort(), removed: removed.sort() };
}

/** The `onEvent` handler of a run that has an instruction guard: it records the check's one event
 *  (`instruction_files_changed`) in the ledger and drops every other kind. Undefined without a ledger. */
export function instructionEventSink(
  ledger: Partial<Pick<Ledger, "recordEvent">> | undefined,
  base: { orderId?: string; folder?: string },
): ((kind: string, data?: Record<string, unknown>) => void) | undefined {
  if (!ledger?.recordEvent) return undefined;
  const record = ledger.recordEvent.bind(ledger);
  return (kind, data) => {
    if (kind !== "instruction_files_changed") return;
    try {
      record(kind, { ...base, ...(data ? { data } : {}) });
    } catch {
      /* an observer must never change the run */
    }
  };
}
