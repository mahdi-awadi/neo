// The auto-memory leftovers tool (WCCA W7, ADR-0100, spec §9.8): operator-run, dry run by default.
//
//   bun tools/memory/admin.ts status
//       every tracked repository's auto-memory folder with its health (notes, index against the load limit),
//       and the auto-memory folders whose key maps to no tracked repository
//   bun tools/memory/admin.ts migrate-agent-memory [--apply]
//       each `*.md` of `agent/memory/` becomes a `project` note in this checkout's auto-memory folder, with one
//       index line; the original goes to the trash folder
//   bun tools/memory/admin.ts strays [--apply]
//       auto-memory folders of a temporary path (key `-tmp-…`) that still hold notes; --apply moves the notes
//       to the trash folder
//
// Without --apply nothing is changed: the command prints what it would do. With --apply it does it, prints
// what it did and records one `memory_write` event per file. A rerun finds nothing left to do.
// `NEO_DIR=<folder>` names the Neo folder (config, `.env`, `data/`); default: this checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../../src/config";
import { AUTO_MEMORY_DEFAULTS, type AutoMemoryCfg } from "../../src/engine/learn-cfg";
import { openLedger, LEDGER_PATH } from "../../src/engine/ledger";
import {
  autoMemoryDir, listMemoryNotes, memoryHealth, nodeNoteFs, removeNote, type MemoryHealth, type NoteFs,
} from "../../src/engine/memory-dir";
import { findSecret } from "../../src/engine/secret-patterns";
import { scanStoredText } from "../../src/engine/text-scan";

export interface MemoryAdminCtx {
  /** The Neo folder: `agent/memory/` is read here, a relative trash folder resolves here. */
  neoDir: string;
  /** The tracked repositories (their main folders). */
  repos: string[];
  cfg: Pick<AutoMemoryCfg, "indexMaxLines" | "indexMaxBytes" | "nearRatio" | "trashDir">;
  env: Record<string, string | undefined>;
  home: string;
  fs: NoteFs;
  gitCommonRoot(folder: string): string | undefined;
  /** Append a `memory_write` event; called only with --apply. */
  recordEvent(data: { project: string; file: string; action: string; sha256: string; moved?: string }): void;
  out(line: string): void;
  now(): number;
}

const USAGE = [
  "usage: bun tools/memory/admin.ts <command> [--apply]",
  "  status",
  "  migrate-agent-memory [--apply]",
  "  strays [--apply]",
].join("\n");

const INDEX = "MEMORY.md";
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const STRAY_PREFIX = "-tmp-";
const DESCRIPTION_MAX = 150;

const configDirOf = (ctx: MemoryAdminCtx): string => ctx.env.CLAUDE_CONFIG_DIR?.trim() || join(ctx.home, ".claude");
const trashRoot = (ctx: MemoryAdminCtx): string =>
  isAbsolute(ctx.cfg.trashDir) ? ctx.cfg.trashDir : join(ctx.neoDir, ctx.cfg.trashDir);
const dirOf = (ctx: MemoryAdminCtx, folder: string): string | undefined =>
  autoMemoryDir(folder, { env: ctx.env, home: ctx.home, gitCommonRoot: (f) => ctx.gitCommonRoot(f) });
const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

function healthLine(h: MemoryHealth): string {
  const types = Object.entries(h.byType).map(([t, n]) => `${t} ${n}`).join(", ") || "none";
  const parts = [
    `${h.notes} note(s) (${types})`,
    `index ${h.index.lines}/${h.index.maxLines} lines, ${h.index.bytes}/${h.index.maxBytes} bytes: ${h.index.state}`,
  ];
  if (h.index.notLoadedLines) parts.push(`${h.index.notLoadedLines} line(s) not loaded`);
  if (h.dangling.length) parts.push(`${h.dangling.length} dangling`);
  if (h.unlinked.length) parts.push(`${h.unlinked.length} unlinked`);
  return parts.join("; ");
}

/** Memory folders under `<config dir>/projects/<key>/memory`: [key, dir]. */
function projectFolders(ctx: MemoryAdminCtx): Array<[string, string]> {
  const root = join(configDirOf(ctx), "projects");
  return ctx.fs.list(root).sort().map((key): [string, string] => [key, join(root, key, "memory")])
    .filter(([, dir]) => ctx.fs.stat(dir) !== undefined);
}

/** Auto-memory folders that map to no tracked repository. */
function untracked(ctx: MemoryAdminCtx): Array<[string, string]> {
  const tracked = new Set(ctx.repos.map((r) => dirOf(ctx, r)).filter((d): d is string => !!d));
  return projectFolders(ctx).filter(([, dir]) => !tracked.has(dir));
}

function status(ctx: MemoryAdminCtx): number {
  const limits = { maxLines: ctx.cfg.indexMaxLines, maxBytes: ctx.cfg.indexMaxBytes, nearRatio: ctx.cfg.nearRatio };
  ctx.out(`tracked repositories (${ctx.repos.length}):`);
  for (const repo of ctx.repos) {
    const dir = dirOf(ctx, repo);
    if (!dir) ctx.out(`  ${basename(repo)}: auto-memory is off`);
    else if (!ctx.fs.stat(dir)) ctx.out(`  ${basename(repo)}: no memory folder (${dir})`);
    else ctx.out(`  ${basename(repo)}: ${healthLine(memoryHealth(dir, ctx.fs, limits))} (${dir})`);
  }
  const rest = untracked(ctx);
  ctx.out(`folders of no tracked repository (${rest.length}):`);
  for (const [key, dir] of rest) ctx.out(`  ${key}: ${healthLine(memoryHealth(dir, ctx.fs, limits))}`);
  return 0;
}

// ------------------------------------------------------------------------------------------------ strays

function strays(ctx: MemoryAdminCtx, apply: boolean): number {
  const found = untracked(ctx)
    .filter(([key]) => key.startsWith(STRAY_PREFIX))
    .map(([key, dir]) => ({ key, dir, notes: listMemoryNotes(dir, ctx.fs) }))
    .filter((s) => s.notes.length > 0);
  if (!found.length) { ctx.out("no stray memory folders with notes"); return 0; }
  let failed = 0;
  for (const s of found) {
    ctx.out(`${apply ? "" : "would move "}${s.key}: ${s.notes.length} note(s) to the trash folder`);
    if (!apply) continue;
    for (const n of s.notes) {
      try {
        const r = removeNote(s.dir, ctx.fs, n.file, join(trashRoot(ctx), s.key), ctx.now());
        const gone = ctx.fs.read(r.moved);
        ctx.recordEvent({ project: s.key, file: n.file, action: "stray_trashed", sha256: sha256(gone ?? ""), moved: r.moved });
        ctx.recordEvent({ project: s.key, file: INDEX, action: "stray_trashed", sha256: r.indexSha256 });
        ctx.out(`  moved ${n.file} -> ${r.moved}`);
      } catch (e) {
        failed++;
        ctx.out(`  NOT moved ${n.file}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  if (!apply) ctx.out("dry run: nothing changed; add --apply to move them");
  return failed ? 1 : 0;
}

// ------------------------------------------------------------------------------------ migrate-agent-memory

const oneLine = (s: string) => Array.from(s.replace(/\s+/g, " ").trim()).slice(0, DESCRIPTION_MAX).join("").trim();

/** The description: the first heading, else the first non-empty line, else the file name. */
function describeOld(file: string, text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#{1,6}\s+\S/.test(l));
  const first = heading ? heading.replace(/^#+\s+/, "") : lines[0] ?? "";
  return oneLine(first.replace(/^[-*]\s+/, "").replace(/\*\*/g, "")) || file.slice(0, -3);
}

function migrate(ctx: MemoryAdminCtx, apply: boolean): number {
  const src = join(ctx.neoDir, "agent", "memory");
  const target = dirOf(ctx, ctx.neoDir);
  const files = ctx.fs.list(src).filter((f) => /^[^/\\\0]+\.md$/.test(f) && !f.startsWith(".") && f !== INDEX).sort()
    .filter((f) => { const st = ctx.fs.stat(join(src, f)); return st?.file && !st.symlink; });
  if (!files.length) { ctx.out("no files in agent/memory to migrate"); return 0; }
  if (!target) { ctx.out("auto-memory is off: nothing migrated"); return 1; }
  let failed = 0;
  for (const f of files) {
    const text = ctx.fs.read(join(src, f));
    const bad = text === undefined ? "cannot be read" : findSecret(text) ?? scanStoredText(text);
    if (text === undefined || bad) {
      failed++;
      ctx.out(`skipped agent/memory/${f}: ${bad}`);
      continue;
    }
    const description = describeOld(f, text);
    ctx.out(`${apply ? "" : "would migrate "}agent/memory/${f} -> ${target} (project, "${description}")`);
    if (!apply) continue;
    try {
      const at = ctx.now();
      const note = writeProjectNote(ctx, target, f, description, text, at);
      const moved = join(trashRoot(ctx), "agent-memory", `${stamp(at)}-${f}`);
      ctx.fs.mkdirp(dirname(moved), 0o700);
      ctx.fs.move(join(src, f), moved);
      const project = basename(ctx.neoDir);
      ctx.recordEvent({ project, file: note.file, action: "migrated", sha256: note.sha256, moved });
      ctx.recordEvent({ project, file: INDEX, action: "migrated", sha256: note.indexSha256 });
      ctx.out(`  wrote ${note.file}; original -> ${moved}`);
    } catch (e) {
      failed++;
      ctx.out(`  NOT migrated ${f}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!apply) ctx.out("dry run: nothing changed; add --apply to migrate them");
  return failed ? 1 : 0;
}

/** Write `text` as a `project` note (a free name, never an overwrite) and add its index line. If the index cannot
 *  be written the note is removed again. Returns the note's file name and the sha256 of the note and of the new index. */
function writeProjectNote(ctx: MemoryAdminCtx, dir: string, file: string, description: string, text: string, at: number): { file: string; sha256: string; indexSha256: string } {
  ctx.fs.mkdirp(dir);
  const base = ctx.fs.realpath(dir);
  if (!base) throw new Error(`memory folder is not usable: ${dir}`);
  const indexPath = join(base, INDEX);
  const st = ctx.fs.stat(indexPath);
  if (st && (!st.file || st.symlink)) throw new Error(`${INDEX} is not a regular file`);
  const stem = file.slice(0, -3);
  let name = "";
  let written = "";
  for (let i = 1; i <= 99 && !name; i++) {
    const candidate = i === 1 ? file : `${stem}-${i}.md`;
    const content = `---\nname: ${candidate.slice(0, -3)}\ndescription: ${JSON.stringify(description)}\nmetadata:\n  node_type: memory\n  type: project\n  originSessionId: neo-migrate\n  modified: ${new Date(at).toISOString()}\n---\n${text.endsWith("\n") ? text : `${text}\n`}`;
    try { ctx.fs.writeNew(join(base, candidate), content); name = candidate; written = content; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  if (!name) throw new Error("no free note name");
  let indexText = "";
  try {
    const before = st ? ctx.fs.read(indexPath) ?? "" : "";
    const entry = `- [${description.replace(/\[/g, "(").replace(/\]/g, ")")}](${name}) — migrated from agent/memory`;
    indexText = `${before}${before && !before.endsWith("\n") ? "\n" : ""}${entry}\n`;
    ctx.fs.writeAtomic(indexPath, indexText);
  } catch (e) {
    try { ctx.fs.remove(join(base, name)); } catch { /* best effort */ }
    throw e;
  }
  return { file: name, sha256: sha256(written), indexSha256: sha256(indexText) };
}

// -------------------------------------------------------------------------------------------------- main

/** Run one command; returns the exit code (0 ok, 1 something failed, 2 bad usage). Never throws on bad input. */
export function runMemoryAdmin(argv: string[], ctx: MemoryAdminCtx): number {
  let parsed: ReturnType<typeof parseArgs<{ options: { apply: { type: "boolean" } }; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: { apply: { type: "boolean" } }, allowPositionals: true });
  } catch (e) {
    ctx.out(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const [cmd, ...extra] = parsed.positionals;
  const apply = parsed.values.apply === true;
  if (extra.length || (cmd === "status" && apply)) { ctx.out(USAGE); return 2; }
  switch (cmd) {
    case "status": return status(ctx);
    case "migrate-agent-memory": return migrate(ctx, apply);
    case "strays": return strays(ctx, apply);
    default: ctx.out(USAGE); return 2;
  }
}

const REPO = join(import.meta.dir, "..", "..");

function commonRoot(folder: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", folder, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
    }).trim();
    return out ? (basename(out) === ".git" ? dirname(out) : out) : undefined;
  } catch { return undefined; }
}

/** Git repositories directly in `root` (the engine's tracked repositories). */
function reposIn(root: string): string[] {
  try {
    return readdirSync(root).map((d) => join(root, d))
      .filter((p) => { try { return statSync(p).isDirectory() && existsSync(join(p, ".git")); } catch { return false; } })
      .sort();
  } catch { return []; }
}

/** The context of a real run: this checkout's config and `.env` through the engine's loader. */
export function realContext(neoDir = REPO): MemoryAdminCtx {
  const cfg = loadConfig(neoDir);
  const auto = { ...AUTO_MEMORY_DEFAULTS, ...cfg.autoMemory };
  let ledger: ReturnType<typeof openLedger> | undefined;
  return {
    neoDir: resolve(neoDir), repos: reposIn(cfg.workRoot), cfg: auto, env: process.env, home: homedir(), fs: nodeNoteFs,
    gitCommonRoot: commonRoot,
    recordEvent: (data) => {
      ledger ??= openLedger(join(neoDir, LEDGER_PATH), { noMigrate: true });
      ledger.recordEvent("memory_write", { at: Date.now(), data });
    },
    out: (l) => console.log(l), now: Date.now,
  };
}

if (import.meta.main) process.exit(runMemoryAdmin(process.argv.slice(2), realContext(process.env.NEO_DIR || undefined)));
