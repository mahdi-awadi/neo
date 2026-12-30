// The auto-memory folder (WCCA W7, ADR-0100, spec §3.5 and §9.2): where the CLI keeps a project's notes
// (`<config dir>/projects/<key>/memory`), how full its `MEMORY.md` index is against the CLI's load limit, and the
// two engine writes into it (`/correct` adds a feedback note, `/memory forget` moves one to the trash).
// All I/O goes through `NoteFs`. Every write is atomic (temp file in the same folder, then rename) and stays
// inside the folder: file names must be plain names, and a symlink is never read or written through.
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, chmodSync, copyFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve, sep } from "node:path";
import { encodeCwd } from "./encode-cwd";
import { findSecret } from "./secret-patterns";
import { scanStoredText } from "./text-scan";
import { parseMemoryNote } from "./history/repo-parse";

// ---------------------------------------------------------------------------------------------- the file seam

export interface NoteStat { size: number; mtimeMs: number; file: boolean; symlink: boolean }

/** The few file operations the auto-memory code needs; tests and the repo feed use the real one below. */
export interface NoteFs {
  /** Names directly in `dir`; [] when it is missing. */
  list(dir: string): string[];
  /** `lstat`: a symlink reports `symlink: true`. undefined when missing. */
  stat(path: string): NoteStat | undefined;
  /** Text of a regular file (never through a symlink), at most `maxBytes`; undefined when missing or not regular. */
  read(path: string, maxBytes?: number): string | undefined;
  realpath(path: string): string | undefined;
  mkdirp(dir: string, mode?: number): void;
  /** Temp file in the same folder, then rename over `path`. */
  writeAtomic(path: string, text: string): void;
  /** Atomic create that fails when `path` exists (EEXIST). */
  writeNew(path: string, text: string): void;
  move(from: string, to: string): void;
  remove(path: string): void;
}

const tmpName = (path: string) => `${path}.${randomBytes(6).toString("hex")}.tmp`;

export const nodeNoteFs: NoteFs = {
  list(dir) {
    try { return readdirSync(dir); } catch { return []; }
  },
  stat(path) {
    try {
      const s = lstatSync(path);
      return { size: s.size, mtimeMs: s.mtimeMs, file: s.isFile(), symlink: s.isSymbolicLink() };
    } catch { return undefined; }
  },
  read(path, maxBytes) {
    let fd: number | undefined;
    try {
      // Opening a FIFO for a blocking read waits for a writer before fstat
      // can reject it. A regular note ignores O_NONBLOCK.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return undefined;
      if (maxBytes === undefined) return readFileSync(fd, "utf8");
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString("utf8");
    } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
  },
  realpath(path) {
    try { return realpathSync(path); } catch { return undefined; }
  },
  mkdirp(dir, mode = 0o755) {
    mkdirSync(dir, { recursive: true, mode });
  },
  writeAtomic(path, text) {
    const tmp = tmpName(path);
    try {
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      renameSync(tmp, path);
    } catch (e) { try { unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  },
  writeNew(path, text) {
    const tmp = tmpName(path);
    try {
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      linkSync(tmp, path); // fails with EEXIST: never an overwrite
    } finally { try { unlinkSync(tmp); } catch { /* already gone */ } }
  },
  move(from, to) {
    try { renameSync(from, to); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
      copyFileSync(from, to, constants.COPYFILE_EXCL); // another file system: copy, then drop the source
      unlinkSync(from);
    }
  },
  remove(path) { unlinkSync(path); },
};

// ------------------------------------------------------------------------------------------ folder resolution

const OFF_TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Is Claude Code auto-memory switched off by `CLAUDE_CODE_DISABLE_AUTO_MEMORY`? The CLI's own parse (checked in
 *  the CLI binary): `1`, `true`, `yes` or `on`, any case, trimmed. Anything else leaves auto-memory on.
 *  The one reader: the folder resolver and the session runner both use it. */
export function autoMemoryOff(env: Record<string, string | undefined>): boolean {
  return OFF_TRUTHY.has((env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? "").trim().toLowerCase());
}

export interface AutoMemoryDirDeps {
  env: Record<string, string | undefined>;
  home: string;
  /** The repository's main folder (the git common root), undefined outside a repository. */
  gitCommonRoot(folder: string): string | undefined;
  /** The `autoMemoryDirectory` the settings set for this repository, already resolved; undefined when none.
   *  Default: read `<repo>/.claude/settings.local.json`, then the user settings (`CLAUDE_CONFIG_DIR` or `~/.claude`).
   *  Never the checked-in `<repo>/.claude/settings.json`: the SDK ignores the key there for security (sdk.d.ts). */
  settingsDir?(root: string): string | undefined;
  /** Other tracked repository folders: a setting inside one is refused. The repository itself always is. */
  trackedFolders?(): string[];
  /** Called once when a setting is refused (the default folder is used). */
  onFault?(message: string): void;
}

function settingsValue(file: string, base: string, home: string): string | undefined {
  const text = nodeNoteFs.read(file);
  if (text === undefined) return undefined;
  let v: unknown;
  try { v = (JSON.parse(text) as Record<string, unknown>)?.autoMemoryDirectory; } catch { return undefined; }
  if (typeof v !== "string" || !v.trim()) return undefined;
  const p = v.trim();
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return isAbsolute(p) ? p : resolve(base, p);
}

const inside = (path: string, folder: string): boolean => {
  const f = resolve(folder);
  const p = resolve(path);
  return p === f || p.startsWith(f.endsWith(sep) ? f : f + sep);
};

/** Why a setting may not be used, or undefined when it is fine: the folder must be outside every tracked repository
 *  and must not sit under a `.claude/` or `.codex/` folder (those hold instructions and settings). */
function refusedReason(dir: string, repos: string[]): string | undefined {
  if (resolve(dir).split(sep).some((s) => s === ".claude" || s === ".codex")) return "it is under a .claude or .codex folder";
  if (repos.some((r) => inside(dir, r))) return "it is inside a tracked repository";
  return undefined;
}

/** The auto-memory folder of `folder`'s repository; undefined when auto-memory is off for the engine's workers. */
export function autoMemoryDir(folder: string, o: AutoMemoryDirDeps): string | undefined {
  if (autoMemoryOff(o.env)) return undefined;
  const root = o.gitCommonRoot(folder) ?? folder;
  const configDir = o.env.CLAUDE_CONFIG_DIR?.trim() || join(o.home, ".claude");
  const set = o.settingsDir
    ? o.settingsDir(root)
    : settingsValue(join(root, ".claude", "settings.local.json"), root, o.home)
      ?? settingsValue(join(configDir, "settings.json"), o.home, o.home);
  if (set) {
    const why = refusedReason(set, [root, ...(o.trackedFolders?.() ?? [])]);
    if (!why) return set;
    o.onFault?.(`autoMemoryDirectory ${set} was not used: ${why}`);
  }
  return join(configDir, "projects", encodeCwd(root), "memory");
}

// ------------------------------------------------------------------------------------------------- the notes

const INDEX = "MEMORY.md";
const HEAD_BYTES = 8192;
const LINK = /\]\(\s*([^)\s#]+)(?:#[^)]*)?\s*\)/g;

export interface MemoryNote { file: string; type: string; description?: string; modified?: number; bytes: number; linked: boolean }
export interface LoadLimit { maxLines: number; maxBytes: number; nearRatio: number }
export interface MemoryHealth {
  dir: string; notes: number; byType: Record<string, number>;
  index: { lines: number; bytes: number; maxLines: number; maxBytes: number; notLoadedLines: number; state: "ok" | "near" | "over" };
  dangling: string[]; unlinked: string[]; newest?: { file: string; at: number };
}

/** THE note-name rule: a plain `*.md` file name (no path part, no NUL), not the index, not hidden. Every place that
 *  takes a note name from outside (`/memory forget`, the console, the tidy plan) uses this one. */
export const isNoteName = (n: string): boolean => /^[^/\\\0]+\.md$/.test(n) && n !== INDEX && !n.startsWith(".");

/** The note files an index text links (`](file.md)`), de-duplicated, in order; anchors are cut and web links
 *  (`scheme:`) are skipped. Targets are not checked further: callers decide what a path or non-note link means. */
export function indexLinks(index: string): string[] {
  const out = new Set<string>();
  for (const m of index.matchAll(LINK)) {
    const t = (m[1] ?? "").replace(/^\.\//, "");
    if (t && !/^[a-z][a-z0-9+.-]*:/i.test(t)) out.add(t);
  }
  return [...out];
}

const linkTargets = (line: string): string[] => indexLinks(line).filter(t => !/[/\\]/.test(t) && t.endsWith(".md"));

const indexLines = (text: string): string[] => {
  if (!text) return [];
  const l = text.split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
};

/** Regular, non-symlink `*.md` notes directly in `dir`, with their front matter. */
export function listMemoryNotes(dir: string, fs: NoteFs, linked: ReadonlySet<string> = new Set()): MemoryNote[] {
  const out: MemoryNote[] = [];
  for (const file of fs.list(dir)) {
    if (!isNoteName(file)) continue;
    const path = join(dir, file);
    const st = fs.stat(path);
    if (!st || !st.file || st.symlink) continue;
    const fm = parseMemoryNote(file, fs.read(path, HEAD_BYTES) ?? "");
    out.push({ file, type: fm.type, description: fm.description, modified: fm.modified ?? st.mtimeMs, bytes: st.size, linked: linked.has(file) });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Only the index determines the CLI's load limit. Checking it never walks the note directory. */
export function readMemoryIndex(dir: string, fs: Pick<NoteFs, "read">, limits: LoadLimit): { lines: string[]; index: MemoryHealth["index"] } {
  const text = fs.read(join(dir, INDEX)) ?? "";
  const lines = indexLines(text);
  const bytes = Buffer.byteLength(text);
  const maxLines = limits.maxLines > 0 ? limits.maxLines : Infinity;
  const maxBytes = limits.maxBytes > 0 ? limits.maxBytes : Infinity;
  let loaded = 0, used = 0;
  for (let i = 0; i < lines.length; i++) {
    used += Buffer.byteLength(lines[i]) + (i < lines.length - 1 || text.endsWith("\n") ? 1 : 0);
    if (loaded >= maxLines || used > maxBytes) break;
    loaded++;
  }
  const notLoadedLines = lines.length - loaded;
  const near = lines.length >= limits.nearRatio * maxLines || bytes >= limits.nearRatio * maxBytes;
  return {
    lines,
    index: { lines: lines.length, bytes, maxLines: limits.maxLines, maxBytes: limits.maxBytes, notLoadedLines, state: notLoadedLines > 0 ? "over" : near ? "near" : "ok" },
  };
}

/** Full note inventory and links for callers that display or act on individual notes. */
export function memoryHealth(dir: string, fs: NoteFs, limits: LoadLimit): MemoryHealth {
  const { lines, index } = readMemoryIndex(dir, fs, limits);
  const linked = new Set<string>();
  const order: string[] = [];
  for (const l of lines) for (const t of linkTargets(l)) { if (!linked.has(t)) order.push(t); linked.add(t); }
  const notes = listMemoryNotes(dir, fs, linked);
  const have = new Set(notes.map(n => n.file));
  const byType: Record<string, number> = {};
  for (const n of notes) byType[n.type] = (byType[n.type] ?? 0) + 1;
  const newest = notes.reduce<MemoryNote | undefined>((a, n) => (!a || (n.modified ?? 0) > (a.modified ?? 0) ? n : a), undefined);
  return {
    dir, notes: notes.length, byType, index,
    dangling: order.filter(t => !have.has(t)),
    unlinked: notes.filter(n => !n.linked).map(n => n.file),
    newest: newest ? { file: newest.file, at: newest.modified ?? 0 } : undefined,
  };
}

// -------------------------------------------------------------------------------------------------- writers

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The folder's real path, made when missing. Notes and the index inside must be regular files, never links. */
function openFolder(dir: string, fs: NoteFs): string {
  fs.mkdirp(dir);
  const real = fs.realpath(dir);
  if (!real) throw new Error(`memory folder is not usable: ${dir}`);
  return real;
}

/** The index in `base` as text; "" when there is none. Throws when it is not a plain regular file. */
function readIndex(base: string, fs: NoteFs): string {
  const path = join(base, INDEX);
  const st = fs.stat(path);
  if (!st) return "";
  if (!st.file || st.symlink) throw new Error(`${INDEX} is not a regular file`);
  const text = fs.read(path);
  if (text === undefined) throw new Error(`${INDEX} cannot be read`);
  return text;
}

const utcDate = (at: number) => new Date(at).toISOString().slice(0, 10);
const utcStamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

const slugOf = (text: string): string =>
  text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 5).join("_").slice(0, 40) || "note";

const DESCRIPTION_MAX = 150;
const describe = (text: string): string => {
  const first = text.split("\n").find(l => l.trim()) ?? "";
  return Array.from(first.replace(/\s+/g, " ").trim()).slice(0, DESCRIPTION_MAX).join("").trim();
};

/** Insert `entry` as the first line under `## heading`; the section is made as the first one when missing. */
function insertUnderHeading(index: string, heading: string, entry: string): string {
  const lines = indexLines(index);
  const h = `## ${heading}`;
  const at = lines.findIndex(l => l.trim() === h);
  if (at >= 0) { lines.splice(at + 1, 0, entry); return lines.join("\n") + "\n"; }
  let p = 0;
  if (lines[0]?.startsWith("# ")) { p = 1; while (p < lines.length && !lines[p].trim()) p++; }
  const block = lines.length > p ? [h, entry, ""] : [h, entry];
  lines.splice(p, 0, ...block);
  return lines.join("\n") + "\n";
}

/** Add a `feedback` note for an operator correction and its index line. Nothing is written when a check fails;
 *  if the index cannot be written the new note is removed again. Throws on secret-shaped or injected text. */
export function writeFeedbackNote(
  dir: string, fs: NoteFs, n: { text: string; at: number; thread?: string; heading: string },
): { file: string; sha256: string; indexSha256: string } {
  const text = n.text.trim();
  if (!text) throw new Error("the correction is empty");
  const bad = findSecret(text) ?? scanStoredText(text);
  if (bad) throw new Error(`the correction was not stored: ${bad}`);
  if (n.thread !== undefined && !/^[\w.-]{1,40}$/.test(n.thread)) throw new Error("the thread id is not valid");
  const heading = n.heading.replace(/\s+/g, " ").trim();
  if (!heading) throw new Error("the corrections heading is empty");

  const base = openFolder(dir, fs);
  readIndex(base, fs); // fail early, before any note is written
  const date = utcDate(n.at);
  const description = describe(text);
  const body = `Operator correction (${date}, via Neo /correct${n.thread ? `, thread ${n.thread}` : ""}): ${text}\n`;
  const stem = `feedback_${slugOf(text)}_${date}`;
  let file = "";
  let content = "";
  for (let i = 1; i <= 99 && !file; i++) {
    const candidate = i === 1 ? `${stem}.md` : `${stem}-${i}.md`;
    content = `---\nname: ${candidate.slice(0, -3)}\ndescription: ${JSON.stringify(description)}\nmetadata:\n  node_type: memory\n  type: feedback\n  originSessionId: neo-correct\n  modified: ${new Date(n.at).toISOString()}\n---\n${body}`;
    try { fs.writeNew(join(base, candidate), content); file = candidate; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  if (!file) throw new Error("no free note name");

  try {
    const entry = `- [${description.replace(/\[/g, "(").replace(/\]/g, ")")}](${file}) — operator correction ${date}`;
    const next = insertUnderHeading(readIndex(base, fs), heading, entry); // read again just before the rewrite
    fs.writeAtomic(join(base, INDEX), next);
    return { file, sha256: sha256(content), indexSha256: sha256(next) };
  } catch (e) {
    try { fs.remove(join(base, file)); } catch { /* best effort */ }
    throw e;
  }
}

/** Move a note to `trashDir` (made with mode 0700) and drop every index line that links to it. The caller adds the
 *  project to `trashDir`. Throws for anything but a plain, regular `*.md` note in the folder. */
export function removeNote(dir: string, fs: NoteFs, file: string, trashDir: string, at: number): { moved: string; indexSha256: string } {
  if (!isNoteName(file)) throw new Error(`not a note name: ${file}`);
  const base = openFolder(dir, fs);
  const from = join(base, file);
  const st = fs.stat(from);
  if (!st || !st.file || st.symlink) throw new Error(`no such note: ${file}`);
  readIndex(base, fs);

  fs.mkdirp(trashDir, 0o700);
  try { chmodSync(trashDir, 0o700); } catch { /* not ours to change */ }
  const name = `${utcStamp(at)}-${file}`;
  let moved = join(trashDir, name);
  for (let i = 2; fs.stat(moved) && i < 100; i++) moved = join(trashDir, `${name.slice(0, -3)}-${i}.md`);
  fs.move(from, moved);

  try {
    const before = readIndex(base, fs); // read again just before the rewrite
    const kept = indexLines(before).filter(l => !linkTargets(l).includes(file));
    const next = kept.length ? kept.join("\n") + "\n" : "";
    if (before && next !== before) fs.writeAtomic(join(base, INDEX), next);
    return { moved, indexSha256: sha256(before ? next : "") };
  } catch (e) {
    try { fs.move(moved, from); } catch { /* the note stays in the trash */ }
    throw e;
  }
}

/** What the `/memory` views, `/correct` and the console Memory panel read (W7 §11). A leaf type: the project view
 *  and the history code must not import the commands module (customer firewall: history never reaches the inbox). */
export interface MemoryViewDeps {
  repos(): Array<{ project: string; dir: string | undefined }>;
  fs?: NoteFs;
  indexed?(project: string): number | undefined;
  /** The company's repository: `/correct` writes there when no project is named, replied to or focused. */
  company?: string;
}
