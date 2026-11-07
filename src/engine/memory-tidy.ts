// Memory tidy: the pure check of a `propose_memory_edit` proposal and the layout of its proposal folder
// (WCCA W7, ADR-0100, spec §9.7). No I/O: the caller reads the folder into a `DirSnapshot` and writes the files.
// The check is the code that enforces the tidy rules; the worker's proposal is only a suggestion.
import { createHash } from "node:crypto";
import { findSecret } from "./secret-patterns";
import { scanStoredText } from "./text-scan";
import type { AutoMemoryTidyCfg } from "./learn-cfg";
import { indexLinks, type LoadLimit as MemoryDirLoadLimit } from "./memory-dir";

export interface TidyInput { project: string; index: string; remove: string[]; rewrite: Array<{ file: string; text: string }>; why: string }
export interface SnapshotNote { file: string; type: string; text: string }
/** The auto-memory folder as the proposal saw it. */
export interface DirSnapshot { project: string; dir: string; index: string; notes: SnapshotNote[] }
export type TidyCfg = Pick<AutoMemoryTidyCfg, "keepTypes" | "maxNoteChanges">;
/** The CLI's load limit of `MEMORY.md`. */
export type LoadLimit = Pick<MemoryDirLoadLimit, "maxLines" | "maxBytes">;
export interface TidyStats {
  removed: number; rewritten: number;
  bytesBefore: number; bytesAfter: number;
  indexLinesBefore: number; indexLinesAfter: number;
  indexBytesBefore: number; indexBytesAfter: number;
}
export type TidyCheck = { ok: true; diff: string; stats: TidyStats } | { ok: false; reason: string };

export const INDEX_FILE = "MEMORY.md";
export const TIDY_WHY_MAX_CHARS = 600;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const lineCount = (s: string): number => (s === "" ? 0 : s.replace(/\n$/, "").split("\n").length);
const PLAIN_MD = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/** The `type:` of a note's front matter; "unknown" when there is none. */
export function noteType(text: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const m = fm && /^type:\s*["']?([A-Za-z_-]+)["']?\s*$/m.exec(fm[1] ?? "");
  return m?.[1]?.toLowerCase() ?? "unknown";
}

const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Unified diff of one file by line (LCS); `a` or `b` empty means created/deleted. */
function fileDiff(name: string, a: string, b: string): string {
  const x = a === "" ? [] : a.replace(/\n$/, "").split("\n");
  const y = b === "" ? [] : b.replace(/\n$/, "").split("\n");
  const n = x.length, m = y.length;
  const t: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    t[i]![j] = x[i] === y[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  }
  const body: string[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { body.push(` ${x[i]}`); i++; j++; }
    else if (i < n && (j >= m || t[i + 1]![j]! >= t[i]![j + 1]!)) { body.push(`-${x[i]}`); i++; }
    else { body.push(`+${y[j]}`); j++; }
  }
  return [`--- a/${name}`, `+++ b/${name}`, `@@ -${n ? 1 : 0},${n} +${m ? 1 : 0},${m} @@`, ...body].join("\n") + "\n";
}

function buildDiff(t: TidyInput, before: DirSnapshot): string {
  const byFile = new Map(before.notes.map((n) => [n.file, n]));
  const parts = [fileDiff(INDEX_FILE, before.index, t.index)];
  for (const f of t.remove) parts.push(fileDiff(f, byFile.get(f)?.text ?? "", ""));
  for (const r of t.rewrite) parts.push(fileDiff(r.file, byFile.get(r.file)?.text ?? "", r.text));
  return parts.join("");
}

/** Validate a tidy proposal against the folder as it was read. Every refusal carries its reason. */
export function checkTidy(t: TidyInput, before: DirSnapshot, cfg: TidyCfg, limits: LoadLimit): TidyCheck {
  if (t.project !== before.project) return refuse(`project "${t.project}" is not "${before.project}", the project of this run`);
  const why = t.why.trim();
  if (!why) return refuse("why is empty");
  if (why.length > TIDY_WHY_MAX_CHARS) return refuse(`why is over ${TIDY_WHY_MAX_CHARS} characters`);

  const byFile = new Map(before.notes.map((n) => [n.file, n]));
  const touched = [...t.remove, ...t.rewrite.map((r) => r.file)];
  for (const f of touched) {
    if (!PLAIN_MD.test(f) || f === INDEX_FILE) return refuse(`file name "${f}" is not a plain .md note name`);
    if (!byFile.has(f)) return refuse(`note "${f}" does not exist in the memory folder`);
  }
  if (new Set(touched).size !== touched.length) return refuse("a note is named more than once (removed and rewritten, or repeated)");
  if (touched.length === 0 && t.index === before.index) return refuse("the proposal changes nothing");

  const keep = new Set(cfg.keepTypes);
  for (const f of touched) {
    const type = byFile.get(f)!.type;
    if (keep.has(type)) return refuse(`note "${f}" has type ${type}; a tidy never removes or rewrites that type`);
  }
  for (const r of t.rewrite) {
    const was = byFile.get(r.file)!.type;
    if (noteType(r.text) !== was) return refuse(`the rewrite of "${r.file}" changes its type (${was})`);
  }
  if (cfg.maxNoteChanges > 0 && touched.length > cfg.maxNoteChanges) {
    return refuse(`the proposal changes ${touched.length} notes; at most ${cfg.maxNoteChanges} are allowed`);
  }

  const removed = new Set(t.remove);
  const links = new Set(indexLinks(t.index));
  for (const l of links) {
    if (!byFile.has(l) || removed.has(l)) return refuse(`the index links "${l}", which is missing or removed`);
  }
  for (const n of before.notes) {
    if (!removed.has(n.file) && !links.has(n.file)) return refuse(`note "${n.file}" would be not linked by any index line`);
  }

  const linesAfter = lineCount(t.index), bytesAfterIndex = bytes(t.index);
  if (linesAfter > limits.maxLines || bytesAfterIndex > limits.maxBytes) {
    return refuse(`the index is over the load limit (${linesAfter} lines, ${bytesAfterIndex} bytes; limit ${limits.maxLines} lines, ${limits.maxBytes} bytes)`);
  }

  const bytesBefore = bytes(before.index) + touched.reduce((s, f) => s + bytes(byFile.get(f)!.text), 0);
  const bytesAfter = bytesAfterIndex + t.rewrite.reduce((s, r) => s + bytes(r.text), 0);
  if (bytesAfter > bytesBefore) return refuse(`the total size would grow (${bytesBefore} to ${bytesAfter} bytes)`);

  for (const [label, text] of [["why", t.why], ["index", t.index], ...t.rewrite.map((r) => [r.file, r.text] as const)] as const) {
    const s = findSecret(text);
    if (s) return refuse(`${label} holds a secret shape (${s})`);
    const bad = scanStoredText(text);
    if (bad) return refuse(`${label} is refused: ${bad}`);
  }

  return {
    ok: true,
    diff: buildDiff(t, before),
    stats: {
      removed: t.remove.length, rewritten: t.rewrite.length, bytesBefore, bytesAfter,
      indexLinesBefore: lineCount(before.index), indexLinesAfter: linesAfter,
      indexBytesBefore: bytes(before.index), indexBytesAfter: bytesAfterIndex,
    },
  };
}

export interface ProposalFile { path: string; content: string }
export interface ProposalLayout {
  /** `memory-<project>-<UTC stamp>` */
  dirName: string;
  files: ProposalFile[];
  /** sha256 of the whole proposal (snapshot, new files, removals): the attention fact `hash`. */
  hash: string;
}

const stamp = (at: number): string => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** The files of a proposal folder: the new index, the rewritten notes, the diff, and `snapshot.json` (the sha256 of
 *  every file the proposal read, so an Apply can refuse when the folder changed). Call after `checkTidy` accepted. */
export function proposalLayout(t: TidyInput, before: DirSnapshot, at: number): ProposalLayout {
  const hashes: Record<string, string> = { [INDEX_FILE]: sha256(before.index) };
  for (const n of [...before.notes].sort((a, b) => a.file.localeCompare(b.file))) hashes[n.file] = sha256(n.text);
  const snapshot = JSON.stringify({ project: before.project, dir: before.dir, files: hashes }, null, 2) + "\n";
  const safe = before.project.replace(/[^A-Za-z0-9_-]/g, "-");
  const files: ProposalFile[] = [
    { path: INDEX_FILE, content: t.index },
    ...t.rewrite.map((r) => ({ path: r.file, content: r.text })),
    { path: "tidy.diff", content: buildDiff(t, before) },
    { path: "snapshot.json", content: snapshot },
  ];
  return { dirName: `memory-${safe}-${stamp(at)}`, files, hash: sha256(JSON.stringify([t.remove, files])) };
}
