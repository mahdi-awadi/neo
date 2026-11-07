/**
 * Pure parsers for the repo feed (W7 spec §3.1, §4.3-§4.6): ADR files, CONTEXT.md terms, `git log` records and
 * auto-memory notes. No I/O and no config: the feed (repo-feed.ts) reads the files and calls these. Every parser is
 * total: odd input gives a partial or `unknown` result, never a throw.
 */
import { TRAILER_KEYS, type TrailerValues } from "../trailers";

// ---- ADRs (§4.4) ------------------------------------------------------------------------------------------------

export type AdrStatus = "accepted" | "proposed" | "superseded" | "deprecated" | "rejected" | "unknown";
export interface ParsedAdr { title: string; number?: string; status: AdrStatus; supersededBy: string[]; supersedes: string[] }

const ADR_STATUSES: readonly AdrStatus[] = ["accepted", "proposed", "superseded", "deprecated", "rejected"];
const STATUS_SCAN_LINES = 40;
const FRONT_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const STATUS_LINE_RE = /^\s*(?:[*-]\s+)?(?:\*\*Status:\*\*|\*\*Status\*\*:|Status:)\s*(.*)$/i;
const STATUS_HEADING_RE = /^#{1,6}\s+Status\s*$/i;
const SUPERSEDED_BY_RE = /superseded by\s+(\[)?ADR[- ]?(\d{1,5})/gi;
const SUPERSEDES_RE = /supersedes\s+(\[)?ADR[- ]?(\d{1,5})/gi;

const pad4 = (digits: string): string => digits.padStart(4, "0");
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The matches' numbers, zero-padded, de-duplicated, in order of appearance. */
function adrNumbers(text: string, re: RegExp): string[] {
  return [...new Set([...text.matchAll(re)].map((m) => pad4(m[2]!)))];
}

/** The status value: front matter `status:`, else a status line in the first lines, else the `## Status` section. */
function statusValue(text: string): string | undefined {
  const fm = FRONT_RE.exec(text);
  if (fm) {
    try {
      const parsed: unknown = Bun.YAML.parse(fm[1]!);
      const v = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).status : undefined;
      if (typeof v === "string" && v.trim()) return v.trim();
    } catch { /* invalid front matter: fall through to the line forms */ }
  }
  const lines = text.split(/\r?\n/);
  for (const line of lines.slice(0, STATUS_SCAN_LINES)) {
    const v = STATUS_LINE_RE.exec(line)?.[1]?.trim();
    if (v) return v;
  }
  const at = lines.findIndex((l) => STATUS_HEADING_RE.test(l));
  if (at >= 0) return lines.slice(at + 1).find((l) => l.trim() !== "")?.trim();
  return undefined;
}

function statusOf(value: string | undefined): AdrStatus {
  const word = value?.replace(/^[^\p{L}]+/u, "").split(/[^\p{L}]/u)[0]?.toLowerCase();
  return ADR_STATUSES.find((s) => s === word) ?? "unknown";
}

function adrTitle(path: string, text: string): string {
  let inFence = false;
  const body = text.replace(FRONT_RE, "");
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && line.startsWith("# ")) return line.slice(2).trim() || baseName(path);
  }
  return baseName(path);
}

export function parseAdr(path: string, text: string): ParsedAdr {
  const value = statusValue(text);
  const status = statusOf(value);
  const number = /^(\d+)/.exec(baseName(path))?.[1];
  return {
    title: adrTitle(path, text),
    ...(number ? { number: pad4(number) } : {}),
    status,
    supersededBy: value ? adrNumbers(value, SUPERSEDED_BY_RE) : [],
    supersedes: adrNumbers(text, SUPERSEDES_RE),
  };
}

// ---- Terms (§4.5) -----------------------------------------------------------------------------------------------

export interface ParsedTerm { term: string; qualifier?: string; slug: string; section?: string; text: string; line: number }

const TERM_RE = /^\*\*([^*]+?)\*\*(?: \(([^)]*)\))?:(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const SLUG_MAX = 80;

function slugOf(term: string): string {
  const s = term.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+/, "").slice(0, SLUG_MAX).replace(/-+$/, "");
  return s || "term";
}

/** Terms of one CONTEXT.md. `path` is for the caller's refs; the parse reads only the text. */
export function parseTerms(_path: string, text: string): ParsedTerm[] {
  const lines = text.split(/\r?\n/);
  const out: ParsedTerm[] = [];
  const seen = new Map<string, number>();
  let section: string | undefined;
  let inFence = false;
  let open: { term: string; qualifier?: string; section?: string; line: number; body: string[] } | undefined;

  const close = () => {
    if (!open) return;
    const base = slugOf(open.term);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({
      term: open.term,
      ...(open.qualifier ? { qualifier: open.qualifier } : {}),
      slug: n === 1 ? base : `${base}-${n}`,
      ...(open.section ? { section: open.section } : {}),
      text: open.body.join("\n").trim(),
      line: open.line,
    });
    open = undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      open?.body.push(line);
      continue;
    }
    if (inFence) {
      open?.body.push(line);
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      close();
      if (heading[1]!.length === 2 || heading[1]!.length === 3) section = heading[2]!.trim();
      continue;
    }
    const m = TERM_RE.exec(line);
    const prev = i === 0 ? "" : lines[i - 1]!;
    if (m && (prev.trim() === "" || HEADING_RE.test(prev))) {
      close();
      const qualifier = m[2]?.trim();
      open = { term: m[1]!.trim(), ...(qualifier ? { qualifier } : {}), ...(section ? { section } : {}), line: i + 1, body: [m[3]!] };
      continue;
    }
    open?.body.push(line);
  }
  close();
  return out;
}

// ---- Commit records (§4.3) --------------------------------------------------------------------------------------

export interface ParsedCommit {
  sha: string; at: number; author: string; parents: string[]; subject: string; body: string; files: string[];
  trailers: TrailerValues;
}

const RS = "\x1e";
const US = "\x1f";
const GS = "\x1d";
const trailerField = (key: string): string => `%(trailers:key=${key},valueonly,separator=%x1d)`;

/**
 * The one `git log` format string; run it with `--name-only`. A record starts with RS; the fields are separated by US:
 * sha, committer time, author NAME (never the e-mail), parents, subject, body, one trailer field per Neo key, then
 * the changed files (the lines `--name-only` prints after the format).
 */
export const COMMIT_LOG_FORMAT: string = [
  "%x1e%H", "%ct", "%an", "%P", "%s", "%b",
  trailerField(TRAILER_KEYS.trace), trailerField(TRAILER_KEYS.todo), trailerField(TRAILER_KEYS.order), trailerField(TRAILER_KEYS.plan),
  "",
].join("%x1f");

const FIELD_COUNT = 11;
const SHA_RE = /^[0-9a-f]{40}$/;
const trailerList = (field: string): string[] => field.split(GS).map((v) => v.trim()).filter((v) => v !== "");

export function parseCommitLog(out: string): ParsedCommit[] {
  const commits: ParsedCommit[] = [];
  for (const record of out.split(RS)) {
    if (record.trim() === "") continue;
    const f = record.split(US);
    if (f.length !== FIELD_COUNT || !SHA_RE.test(f[0]!)) continue;
    const at = Number(f[1]);
    if (!Number.isSafeInteger(at)) continue;
    commits.push({
      sha: f[0]!,
      at,
      author: f[2]!,
      parents: f[3]!.split(" ").filter((p) => p !== ""),
      subject: f[4]!,
      body: f[5]!.trim(),
      files: f[10]!.split(/\r?\n/).filter((p) => p !== ""),
      trailers: { trace: trailerList(f[6]!), todo: trailerList(f[7]!), order: trailerList(f[8]!), plan: trailerList(f[9]!) },
    });
  }
  return commits;
}

// ---- Auto-memory notes (§4.6) -----------------------------------------------------------------------------------

export interface ParsedNote { name?: string; description?: string; type: string; modified?: number; body: string }

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

function timeOf(v: unknown): number | undefined {
  const t = v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/** A note's front matter (`name`, `description`, `metadata.type`, `metadata.modified`) and body. `file` names the note for the caller only. */
export function parseMemoryNote(_file: string, text: string): ParsedNote {
  const fm = FRONT_RE.exec(text);
  let meta: Record<string, unknown> | undefined;
  if (fm) {
    try {
      const parsed: unknown = Bun.YAML.parse(fm[1]!);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch { /* invalid front matter: the whole text is the body */ }
  }
  if (!meta) return { type: "unknown", body: text.trim() };
  const inner = meta.metadata && typeof meta.metadata === "object" ? (meta.metadata as Record<string, unknown>) : {};
  const name = str(meta.name);
  const description = str(meta.description);
  const modified = timeOf(inner.modified);
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    type: str(inner.type) ?? str(meta.type) ?? "unknown",
    ...(modified !== undefined ? { modified } : {}),
    body: text.slice(fm![0].length).trim(),
  };
}
