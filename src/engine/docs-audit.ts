// The docs audit (WCCA W4.5, spec §3.10 and §8.1): a zero-token, report-only check of a project's instruction and
// decision files. Six rules: a long CLAUDE.md or memory index, a rule file without `paths:`, an ADR superseded
// without saying so, a duplicate ADR number, and a CLAUDE.md link to a file that does not exist.
// `auditDocs` is pure over a `DocsReader` and never throws: a check that cannot read its file is skipped and the
// path goes in the report's `unreadable` list (the caller books one `docs_audit_unreadable` event for it).
// `fsDocsReader` is the real reader: fenced to the folder, symlinks are not followed out, reads capped by config.
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DocsAuditCfg } from "./efficiency-cfg";
import { autoMemoryDir } from "./memory-dir";

export type DocsFindingKind =
  | "claude_md_long" | "memory_index_long" | "rule_unscoped" | "adr_supersede_unmarked" | "adr_number_duplicate"
  | "doc_link_missing";

export interface DocsFinding {
  kind: DocsFindingKind;
  /** Repo-relative path of the file the finding is about. */
  path: string;
  /** Plain words. */
  detail: string;
  /** `<kind>:<path>[:<detail key>]`, stable between runs, for reconcile. */
  key: string;
}

export interface DocsReader {
  /** Text of a file inside the folder, bounded by `maxFileBytes`; undefined when missing or unreadable. */
  read(rel: string): string | undefined;
  /** File names directly in a folder inside the repo; [] when missing. */
  list(relDir: string): string[];
  exists(rel: string): boolean;
  /** The project's auto-memory `MEMORY.md`; undefined when there is none. */
  memoryIndex(): string | undefined;
  /** Paths the reader found but could not read (too big, no permission). Optional. */
  unreadablePaths?(): string[];
}

export interface DocsAuditReport { findings: DocsFinding[]; unreadable: string[] }

const CLAUDE_MD = "CLAUDE.md";
const MEMORY_INDEX = "MEMORY.md";
const ADR_FILE = /^(\d{4})-.+\.md$/;
const SUPERSEDES = /supersedes\s+ADR-(\d+)/gi;
const SUPERSEDED_BY = /superseded\s+by\s+ADR-(\d+)/gi;
const STATUS_LINE = /^\s*(?:[-*]\s+)?(?:\*\*Status:\*\*|Status:)[ \t]*(.*)$/im;
const MD_LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const TICK_PATH = /`([^`\n]+)`/g;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const PATHS_KEY = /^paths\s*:/m;

const fix = (n: string): string => n.padStart(4, "0");

function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function statusOf(text: string): string {
  return STATUS_LINE.exec(text)?.[1] ?? "";
}

/** Candidate repo paths in CLAUDE.md, outside code fences: markdown links and backticked `dir/file.ext` or `dir/`.
 *  Web links, anchors, `~`, absolute paths, globs, commands (spaces) and paths that climb out (`..`) are skipped. */
export function linkCandidates(text: string): string[] {
  const out = new Set<string>();
  let fenced = false;
  const keep: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (!fenced) keep.push(line);
  }
  const body = keep.join("\n");
  const accept = (raw: string, needShape: boolean): void => {
    const p = raw.trim().replace(/#.*$/, "").replace(/^\.\//, "");
    if (p === "" || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("~") || isAbsolute(p)) return;
    if (/[\s*?<>{}$|\\]/.test(p)) return;
    if (needShape && !(p.includes("/") && (p.endsWith("/") || /\.[A-Za-z0-9]+$/.test(p.slice(p.lastIndexOf("/") + 1))))) return;
    if (p.split("/").includes("..")) return;
    out.add(p);
  };
  for (const m of body.matchAll(MD_LINK)) accept(m[1]!, false);
  for (const m of body.matchAll(TICK_PATH)) accept(m[1]!, true);
  return [...out];
}

const capFiles = (names: string[], cfg: DocsAuditCfg): string[] => (cfg.maxFiles > 0 ? names.slice(0, cfg.maxFiles) : names);
const byKey = (a: DocsFinding, b: DocsFinding): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** Run the six rules. Never throws; findings are sorted by key. */
export function auditDocsReport(r: DocsReader, cfg: DocsAuditCfg): DocsAuditReport {
  const findings: DocsFinding[] = [];
  const unreadable = new Set<string>();
  const add = (kind: DocsFindingKind, path: string, detail: string, detailKey?: string): void => {
    findings.push({ kind, path, detail, key: `${kind}:${path}${detailKey === undefined ? "" : `:${detailKey}`}` });
  };
  /** Text of `rel`; undefined when absent. An existing file that cannot be read is noted and also undefined. */
  const text = (rel: string): string | undefined => {
    try {
      const t = r.read(rel);
      if (t === undefined && r.exists(rel)) unreadable.add(rel);
      return t;
    } catch { unreadable.add(rel); return undefined; }
  };
  const names = (dir: string): string[] => {
    try { return [...r.list(dir)].sort(); } catch { unreadable.add(dir); return []; }
  };
  const check = (label: string, fn: () => void): void => { try { fn(); } catch { unreadable.add(label); } };

  check(CLAUDE_MD, () => {
    const t = text(CLAUDE_MD);
    if (t === undefined) return;
    const lines = countLines(t);
    if (lines > cfg.claudeMdMaxLines) add("claude_md_long", CLAUDE_MD, `CLAUDE.md has ${lines} lines; the limit is ${cfg.claudeMdMaxLines}.`);
    if (!cfg.checkLinks) return;
    for (const p of linkCandidates(t)) {
      if (!r.exists(p.replace(/\/$/, ""))) add("doc_link_missing", CLAUDE_MD, `CLAUDE.md links to ${p}, which does not exist.`, p);
    }
  });

  check(MEMORY_INDEX, () => {
    const t = r.memoryIndex();
    if (t === undefined) return;
    const lines = countLines(t);
    const bytes = Buffer.byteLength(t);
    if (lines > cfg.memoryIndexMaxLines || bytes > cfg.memoryIndexMaxBytes) {
      add("memory_index_long", MEMORY_INDEX,
        `The memory index has ${lines} lines and ${bytes} bytes; Claude Code loads at most ${cfg.memoryIndexMaxLines} lines and ${cfg.memoryIndexMaxBytes} bytes.`);
    }
  });

  check(cfg.rulesDir, () => {
    for (const f of capFiles(names(cfg.rulesDir).filter((n) => n.endsWith(".md")), cfg)) {
      const rel = `${cfg.rulesDir}/${f}`;
      const t = text(rel);
      if (t === undefined) continue;
      const fm = FRONT_MATTER.exec(t)?.[1];
      if (fm === undefined || !PATHS_KEY.test(fm)) add("rule_unscoped", rel, `${rel} has no paths: in its front matter, so it loads in every session.`);
    }
  });

  check(cfg.adrDir, () => {
    const files = capFiles(names(cfg.adrDir).filter((n) => ADR_FILE.test(n)), cfg);
    const byNumber = new Map<string, string[]>();
    for (const f of files) {
      const n = ADR_FILE.exec(f)![1]!;
      byNumber.set(n, [...(byNumber.get(n) ?? []), f]);
    }
    for (const [n, fs] of byNumber) {
      if (fs.length > 1) add("adr_number_duplicate", cfg.adrDir, `ADR number ${n} is used by ${fs.join(", ")}.`, n);
    }
    for (const f of files) {
      const rel = `${cfg.adrDir}/${f}`;
      const own = ADR_FILE.exec(f)![1]!;
      const t = text(rel);
      if (t === undefined) continue;
      for (const m of t.matchAll(SUPERSEDES)) {
        const n = fix(m[1]!);
        if (n === own) continue;
        for (const target of byNumber.get(n) ?? []) {
          const trel = `${cfg.adrDir}/${target}`;
          const tt = text(trel);
          if (tt !== undefined && !/superseded/i.test(statusOf(tt))) {
            add("adr_supersede_unmarked", trel, `ADR ${own} supersedes ADR ${n}, but the status line of ${target} does not say superseded.`, `by-${own}`);
          }
        }
      }
      for (const m of t.matchAll(SUPERSEDED_BY)) {
        const n = fix(m[1]!);
        if (!byNumber.has(n)) add("adr_supersede_unmarked", rel, `${f} says it is superseded by ADR ${n}, which does not exist.`, `missing-${n}`);
      }
    }
  });

  try { for (const p of r.unreadablePaths?.() ?? []) unreadable.add(p); } catch { /* optional hook */ }
  const seen = new Set<string>();
  const unique = findings.filter((f) => !seen.has(f.key) && seen.add(f.key));
  unique.sort(byKey);
  return { findings: unique, unreadable: [...unreadable].sort() };
}

export function auditDocs(r: DocsReader, cfg: DocsAuditCfg): DocsFinding[] {
  return auditDocsReport(r, cfg).findings;
}

// ---------------------------------------------------------------------------------------------- the real reader

export interface DocsReaderEnv { env: Record<string, string | undefined>; home: string }

/** Text of a regular file; throws when it is not a regular file or is bigger than `cap` bytes (0 = no cap). */
function readCapped(abs: string, cap: number): string {
  const fd = openSync(abs, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if (cap > 0 && st.size > cap) throw new Error("over the size cap");
    if (cap === 0) return readFileSync(fd, "utf8");
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } finally { closeSync(fd); }
}

export function fsDocsReader(folder: string, cfg: DocsAuditCfg, deps: DocsReaderEnv = { env: process.env, home: homedir() }): DocsReader {
  const bad = new Set<string>();
  let realRoot: string | undefined;
  try { realRoot = realpathSync(folder); } catch { realRoot = undefined; }
  const inside = (p: string): boolean => realRoot !== undefined && (p === realRoot || p.startsWith(realRoot + sep));
  /** Real path of `rel` when it exists and stays inside the folder (symlinks resolved); undefined otherwise. */
  const safe = (rel: string): string | undefined => {
    if (realRoot === undefined || isAbsolute(rel)) return undefined;
    const abs = resolve(folder, rel);
    if (relative(folder, abs).startsWith("..")) return undefined;
    try {
      const real = realpathSync(abs);
      return inside(real) ? real : undefined;
    } catch { return undefined; }
  };
  return {
    read(rel) {
      const abs = safe(rel);
      if (abs === undefined) return undefined;
      try { return readCapped(abs, cfg.maxFileBytes); } catch { bad.add(rel); return undefined; }
    },
    list(relDir) {
      const abs = safe(relDir);
      if (abs === undefined) return [];
      try { return readdirSync(abs, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); } catch { bad.add(relDir); return []; }
    },
    exists: (rel) => safe(rel) !== undefined,
    memoryIndex() {
      const dir = autoMemoryDir(folder, { env: deps.env, home: deps.home, gitCommonRoot: () => folder });
      if (dir === undefined) return undefined;
      const file = join(dir, MEMORY_INDEX);
      try { if (!lstatSync(file).isFile()) return undefined; } catch { return undefined; }
      try { return readCapped(file, cfg.maxFileBytes); } catch { bad.add(MEMORY_INDEX); return undefined; }
    },
    unreadablePaths: () => [...bad],
  };
}
