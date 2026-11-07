// The proposal store (WCCA W7 T27, ADR-0100, spec §3.6, §9.7, §10): ONE folder layout, ONE attention item and ONE
// apply/reject path for every proposal the loop-only tools raise, keyed by the item's kind. `memory_tidy` is the first
// kind; the rule proposals (T31/T32) register theirs with `registerProposalKind`.
//
// A proposal is a folder `<proposalDir>/<dirName>/` (mode 0700): its files, `proposal.json` (the manifest: kind,
// project, what is removed, the file order, the hash) and for a tidy `snapshot.json` (sha256 of every file the
// proposal read). The attention item's facts carry `{project, dir, hash}`; the HASH in the ledger is the trusted copy,
// so a proposal file changed on disk since it was written is refused at Apply (fail closed).
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AutoMemoryCfg } from "./learn-cfg";
import type { AttentionActionResult } from "./attention-actions";
import { raise, type AttentionRow } from "./attention";
import type { Ledger } from "./ledger";
import type { RepoTarget } from "./history/repo-feed";
import { INDEX_FILE, checkTidy, noteType, proposalLayout, type DirSnapshot, type TidyInput } from "./memory-tidy";
import { listMemoryNotes, nodeNoteFs, type NoteFs } from "./memory-dir";

/** Ledger meta: the project the running `memory-tidy` fire works on (written by the gate, read by the tool). */
export const MEMORY_TIDY_RUN_KEY = "memory-tidy:run";
export const MEMORY_TIDY_KIND = "memory_tidy";
export const MANIFEST_FILE = "proposal.json";
export const SNAPSHOT_FILE = "snapshot.json";

export interface ProposalDeps {
  ledger: Ledger;
  cfg: AutoMemoryCfg;
  /** Base for a relative `proposalDir` / `trashDir` (the daemon's working folder). */
  root: string;
  now: () => number;
  /** The tracked repositories with their auto-memory folder (the daemon's newest target list). */
  targets: () => readonly RepoTarget[];
  fs?: NoteFs;
}

const fsOf = (d: ProposalDeps): NoteFs => d.fs ?? nodeNoteFs;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const ok = (text: string): AttentionActionResult => ({ ok: true, text });
const no = (text: string): AttentionActionResult => ({ ok: false, text });
const abs = (root: string, p: string): string => (isAbsolute(p) ? p : resolve(root, p));
const stampOf = (at: number): string => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const PLAIN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where proposal folders live. */
export const proposalRoot = (d: ProposalDeps): string => abs(d.root, d.cfg.tidy.proposalDir);
/** The folder of `project`'s trashed notes. */
const trashFolder = (d: ProposalDeps, project: string): string =>
  join(abs(d.root, d.cfg.trashDir), project.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "_"));

// -------------------------------------------------------------------------------------------- reading the folder

/** The auto-memory folder as a proposal sees it: the index and every regular note (type from the front matter: nested
 *  under `metadata:` as Claude writes it, else a top-level `type:`). Throws when a listed note cannot be read. */
export function readSnapshot(dir: string, fs: NoteFs, project: string): DirSnapshot {
  const notes = listMemoryNotes(dir, fs).map((n) => {
    const text = fs.read(join(dir, n.file));
    if (text === undefined) throw new Error(`note ${n.file} cannot be read`);
    const type = n.type.toLowerCase();
    return { file: n.file, type: type === "unknown" ? noteType(text) : type, text };
  });
  return { project, dir, index: fs.read(join(dir, INDEX_FILE)) ?? "", notes };
}

/** sha256 of the index and every note, by file name: what `snapshot.json` stores and Apply compares. */
export function snapshotHashes(s: DirSnapshot): Record<string, string> {
  const out: Record<string, string> = { [INDEX_FILE]: sha256(s.index) };
  for (const n of [...s.notes].sort((a, b) => a.file.localeCompare(b.file))) out[n.file] = sha256(n.text);
  return out;
}

// ------------------------------------------------------------------------------------ the proposal folder (shared)

export interface Manifest { version: 1; kind: string; project: string; remove: string[]; files: string[]; hash: string; why: string }
export interface ProposalFolder { dirName: string; files: Array<{ path: string; content: string }>; remove: string[]; hash: string; why: string; project: string; kind: string }

/** The only folder names a proposal can have (`memory-<project>-<UTC stamp>`): anything else is never read. */
const DIR_NAME = /^[A-Za-z0-9_-]{1,64}-\d{8}T\d{6}Z$/;

/** The content hash of a proposal: its removals and its files, in order. */
export const proposalHash = (remove: string[], files: Array<{ path: string; content: string }>): string =>
  sha256(JSON.stringify([remove, files.map((f) => ({ path: f.path, content: f.content }))]));

function privateDir(fs: NoteFs, dir: string): void {
  fs.mkdirp(dir, 0o700);
  try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
}

/** Write a new proposal folder. Throws when it exists already (a proposal folder is never overwritten). */
export function writeProposalFolder(d: ProposalDeps, p: ProposalFolder): void {
  const fs = fsOf(d);
  const root = proposalRoot(d);
  privateDir(fs, root);
  const dir = join(root, p.dirName);
  if (fs.stat(dir)) throw new Error(`a proposal folder ${p.dirName} exists already`);
  privateDir(fs, dir);
  for (const f of p.files) fs.writeNew(join(dir, f.path), f.content);
  const manifest: Manifest = { version: 1, kind: p.kind, project: p.project, remove: p.remove, files: p.files.map((f) => f.path), hash: p.hash, why: p.why };
  fs.writeNew(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
}

/** Read a proposal folder back and prove it is what was raised: a name that is ours, a manifest, every file plain and
 *  unchanged (the recomputed hash must equal `expectedHash`, the ledger's copy). */
export function readProposalFolder(d: ProposalDeps, dirName: string, expectedHash: string): { ok: true; folder: ProposalFolder } | { ok: false; reason: string } {
  if (!DIR_NAME.test(dirName)) return { ok: false, reason: "the proposal folder name is not valid" };
  const fs = fsOf(d);
  const dir = join(proposalRoot(d), dirName);
  const raw = fs.read(join(dir, MANIFEST_FILE));
  if (raw === undefined) return { ok: false, reason: "the proposal folder or its manifest is missing" };
  let m: Manifest;
  try { m = JSON.parse(raw) as Manifest; } catch { return { ok: false, reason: "the proposal manifest is not valid" }; }
  if (!m || m.version !== 1 || typeof m.kind !== "string" || typeof m.project !== "string" || typeof m.why !== "string" || !Array.isArray(m.files) || !Array.isArray(m.remove)
    || !m.files.every((f) => typeof f === "string" && PLAIN_FILE.test(f) && f !== MANIFEST_FILE) || !m.remove.every((f) => typeof f === "string" && PLAIN_FILE.test(f))) {
    return { ok: false, reason: "the proposal manifest is not valid" };
  }
  const files: Array<{ path: string; content: string }> = [];
  for (const path of m.files) {
    const content = fs.read(join(dir, path));
    if (content === undefined) return { ok: false, reason: `the proposal file ${path} is missing` };
    files.push({ path, content });
  }
  const hash = proposalHash(m.remove, files);
  if (hash !== expectedHash || m.hash !== expectedHash) return { ok: false, reason: "a proposal file changed since it was written" };
  return { ok: true, folder: { dirName, files, remove: m.remove, hash, why: m.why, project: m.project, kind: m.kind } };
}

// -------------------------------------------------------------------------------------------- kinds and the taps

export interface ProposalKind {
  kind: string;
  /** Events recorded with `{project, hash}`. */
  appliedEvent: string;
  rejectedEvent: string;
  apply(deps: ProposalDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> | AttentionActionResult;
}
const KINDS = new Map<string, ProposalKind>();
/** Register a proposal kind (T31/T32 add the rule proposals here). */
export function registerProposalKind(k: ProposalKind): void { KINDS.set(k.kind, k); }
export const isProposalKind = (kind: string): boolean => KINDS.has(kind);

const factStr = (row: AttentionRow, key: string): string => {
  const v = row.facts?.[key];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
};

/** Apply the proposal an item stands for. Never throws on a refusal: the answer says why and nothing is written. */
export async function applyProposal(deps: ProposalDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const kind = KINDS.get(row.kind);
  if (!kind) return no(`${row.kind} is not a proposal`);
  if (row.resolvedAt !== undefined) return no(`#${row.id} is already resolved`);
  return await kind.apply(deps, row, now);
}

/** Reject: the item resolves and the proposal's files stay for the audit (until the folder's retention). */
export function rejectProposal(deps: ProposalDeps, row: AttentionRow, now: number): AttentionActionResult {
  const kind = KINDS.get(row.kind);
  if (!kind) return no(`${row.kind} is not a proposal`);
  if (row.resolvedAt !== undefined) return no(`#${row.id} is already resolved`);
  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  deps.ledger.recordEvent(kind.rejectedEvent, { folder: row.folder, at: now, data: { project: row.project, hash: factStr(row, "hash") } });
  return ok(`${row.kind} proposal rejected — the files stay in ${factStr(row, "dir") || "the proposal folder"} for the audit`);
}

// ---------------------------------------------------------------------------------------------------- memory tidy

const STALE = "memory changed since the proposal; run /memory tidy again";

/** Validate a tidy proposal (`checkTidy`), write its folder, raise ONE `memory_tidy` item per project (a newer
 *  proposal refreshes the open one in place: same key, new facts). A refusal raises nothing and writes nothing. */
export function raiseTidyProposal(deps: ProposalDeps, t: TidyInput, before: DirSnapshot): { ok: boolean; text: string; id?: number; dir?: string } {
  const limits = { maxLines: deps.cfg.indexMaxLines, maxBytes: deps.cfg.indexMaxBytes };
  const checked = checkTidy(t, before, deps.cfg.tidy, limits);
  if (!checked.ok) return { ok: false, text: checked.reason };
  const now = deps.now();
  const layout = proposalLayout(t, before, now);
  try {
    writeProposalFolder(deps, { dirName: layout.dirName, files: layout.files, remove: t.remove, hash: layout.hash, why: t.why.trim(), project: before.project, kind: MEMORY_TIDY_KIND });
  } catch (e) {
    return { ok: false, text: `the proposal could not be written: ${errMsg(e)}` };
  }
  const s = checked.stats;
  const target = deps.targets().find((x) => x.project === before.project);
  const id = raise(deps.ledger, {
    project: before.project, folder: target?.folder ?? before.dir, source: "loop", kind: MEMORY_TIDY_KIND, key: before.project, severity: "high",
    title: `memory tidy proposed for ${before.project}: ${s.removed} removed, ${s.rewritten} rewritten, index ${s.indexLinesBefore} → ${s.indexLinesAfter} lines`,
    detail: t.why.trim(),
    facts: {
      project: before.project, dir: layout.dirName, hash: layout.hash, removed: s.removed, rewritten: s.rewritten, count: s.removed + s.rewritten,
      lines: s.indexLinesAfter, linesBefore: s.indexLinesBefore, bytes: s.indexBytesAfter, bytesBefore: s.bytesBefore, bytesAfter: s.bytesAfter,
    },
  }, now, { reopenOnChange: true });
  deps.ledger.recordEvent("memory_tidy_proposed", { folder: before.dir, at: now, data: { project: before.project, hash: layout.hash, dir: layout.dirName } });
  return { ok: true, text: `proposal ${layout.dirName} recorded as attention item #${id}`, id, dir: layout.dirName };
}

interface Done { file: string; original: string | undefined; trashed?: string }

async function applyTidy(deps: ProposalDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const fs = fsOf(deps);
  const project = factStr(row, "project");
  const dirName = factStr(row, "dir");
  const hash = factStr(row, "hash");
  if (!project || !dirName || !hash) return no("the item holds no proposal to apply");
  const target = deps.targets().find((x) => x.project === project && x.memoryDir);
  if (!target?.memoryDir) return no(`${project} has no auto-memory folder now`);
  const dir = target.memoryDir;

  const read = readProposalFolder(deps, dirName, hash);
  if (!read.ok) return no(`proposal refused: ${read.reason}`);
  const p = read.folder;
  if (p.kind !== MEMORY_TIDY_KIND || p.project !== project) return no("proposal refused: it is not this item's tidy");
  const file = (name: string): string | undefined => p.files.find((f) => f.path === name)?.content;

  // The folder must still be exactly what the proposal read: every file, by hash. Fail closed on any drift.
  let snap: { project?: string; dir?: string; files?: Record<string, string> };
  try { snap = JSON.parse(file(SNAPSHOT_FILE) ?? "") as typeof snap; } catch { return no("proposal refused: its snapshot is not valid"); }
  if (snap.project !== project || snap.dir !== dir || !snap.files) return no("proposal refused: its snapshot is for another folder");
  const now0 = readSnapshot(dir, fs, project);
  const have = snapshotHashes(now0);
  const sameFiles = JSON.stringify(Object.entries(have).sort()) === JSON.stringify(Object.entries(snap.files).sort());
  if (!sameFiles) return no(STALE);

  // The proposal is checked once more against the folder as it is now and the config as it is now.
  const rewrite = p.files.filter((f) => f.path !== INDEX_FILE && f.path.endsWith(".md"));
  const input: TidyInput = { project, index: file(INDEX_FILE) ?? "", remove: p.remove, rewrite: rewrite.map((f) => ({ file: f.path, text: f.content })), why: p.why };
  const again = checkTidy(input, now0, deps.cfg.tidy, { maxLines: deps.cfg.indexMaxLines, maxBytes: deps.cfg.indexMaxBytes });
  if (!again.ok) return no(`proposal refused: ${again.reason}`);

  const textOf = (name: string): string => (name === INDEX_FILE ? now0.index : now0.notes.find((n) => n.file === name)?.text ?? "");
  const touched = [INDEX_FILE, ...p.remove, ...rewrite.map((f) => f.path)];
  const pdir = join(proposalRoot(deps), dirName);
  const done: Done[] = [];
  const written: Array<{ file: string; sha256: string; removed?: true }> = [];
  try {
    // 1. the backup, so the operator can restore by hand
    privateDir(fs, join(pdir, "before"));
    for (const f of touched) fs.writeAtomic(join(pdir, "before", f), textOf(f));
    // 2. rewritten notes, atomically
    for (const f of rewrite) {
      fs.writeAtomic(join(dir, f.path), f.content);
      done.push({ file: f.path, original: textOf(f.path) });
      written.push({ file: f.path, sha256: sha256(f.content) });
    }
    // 3. removed notes go to the trash folder
    const trash = trashFolder(deps, project);
    privateDir(fs, trash);
    for (const name of p.remove) {
      let moved = join(trash, `${stampOf(now)}-${name}`);
      for (let i = 2; fs.stat(moved) && i < 100; i++) moved = join(trash, `${stampOf(now)}-${i}-${name}`);
      fs.move(join(dir, name), moved);
      done.push({ file: name, original: undefined, trashed: moved });
      written.push({ file: name, sha256: sha256(textOf(name)), removed: true });
    }
    // 4. the index last: until it is written the old one still links every note it did
    fs.writeAtomic(join(dir, INDEX_FILE), input.index);
    done.push({ file: INDEX_FILE, original: now0.index });
    written.push({ file: INDEX_FILE, sha256: sha256(input.index) });
  } catch (e) {
    for (const d of done.reverse()) {
      try {
        if (d.trashed) fs.move(d.trashed, join(dir, d.file));
        else if (d.original !== undefined) fs.writeAtomic(join(dir, d.file), d.original);
      } catch { /* best effort: the backup in before/ holds the originals */ }
    }
    return no(`apply failed and was rolled back: ${errMsg(e)}`);
  }
  for (const w of written) deps.ledger.recordEvent("memory_write", { folder: row.folder, at: now, data: { project, ...w } });
  deps.ledger.recordEvent("memory_tidy_applied", { folder: row.folder, at: now, data: { project, hash } });
  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  const s = again.stats;
  return ok(`memory tidy of ${project} applied: ${s.removed} removed, ${s.rewritten} rewritten, index ${s.indexLinesBefore} → ${s.indexLinesAfter} lines`);
}

registerProposalKind({ kind: MEMORY_TIDY_KIND, appliedEvent: "memory_tidy_applied", rejectedEvent: "memory_tidy_rejected", apply: applyTidy });
