// The proposal store (WCCA W7 T27, ADR-0100, spec §3.6, §9.7, §10): ONE folder layout, ONE attention item and ONE
// apply/reject path for every proposal the loop-only tools raise, keyed by the item's kind. `memory_tidy` is the first
// kind; the rule proposals (T31/T32) register theirs with `registerProposalKind`.
//
// A proposal is a folder `<proposalDir>/<dirName>/` (mode 0700): its files, `proposal.json` (the manifest: kind,
// project, what is removed, the file order, the hash) and for a tidy `snapshot.json` (sha256 of every file the
// proposal read). The attention item's facts carry `{project, dir, hash}`; the HASH in the ledger is the trusted copy,
// so a proposal file changed on disk since it was written is refused at Apply (fail closed).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AutoMemoryCfg } from "./learn-cfg";
import type { AttentionActionResult } from "./attention-actions";
import { raise, type AttentionRow } from "./attention";
import type { Ledger } from "./ledger";
import type { RepoTarget } from "./history/repo-feed";
import { INDEX_FILE, checkTidy, noteType, proposalLayout, type DirSnapshot, type TidyInput } from "./memory-tidy";
import { listMemoryNotes, nodeNoteFs, type NoteFs } from "./memory-dir";
import { checkRuleProposal, type KnownProposal, type RuleProposalInput } from "./corrections";
import type { CorrectionsCfg } from "./learn-cfg";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { createDetachedWorktree, gitWrite, removeWorktree } from "./lane-worktree";
import { runCommand } from "./run-command";
import { msgRef } from "./trace";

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
  /** The rule proposals' seams (T31); absent = `propose_rule` answers that it is not available. */
  rules?: RuleDeps;
  /** A new tidy card was raised (spec §9.7): the daemon sends the proposal's `tidy.diff` with it. A throw is contained. */
  announce?: (card: TidyCard) => void;
}

/** What `announce` gets: the raised item and where its diff file is. */
export interface TidyCard { id: number; project: string; title: string; diffPath: string }

/** What a rule proposal (`corrections-review`, spec §10) needs besides the store. */
export interface RuleDeps {
  cfg: CorrectionsCfg;
  /** W5.4's governor rule store exists (`policy_rule` needs it). */
  policyRules: boolean;
  /** Where a proposed check runs, and its timeout (the verify config's). Absent = the shipped defaults. */
  verify?: Pick<VerifyCfg, "worktreeRoot" | "checkTimeoutMs">;
  /** The check at the project's HEAD (tests replace it; the default is `runCheckAtHead`). */
  runCheck?: (folder: string, argv: string[]) => Promise<CheckRun>;
  /** Apply of a `rule_line` / `check` (spec §10.5): queue ONE operator-caused quick todo in the project's folder. The
   *  tap supplies it (attention-actions) when the todo queue is wired; absent = Apply says it is unavailable. */
  queueTodo?: (req: { project: string; folder: string; brief: string; title: string }) => Promise<{ ok: true; todoId: number } | { ok: false; text: string }>;
  /** Apply of a `policy_rule`: one row in W5.4's rule store. Absent = "governor rules are not available". */
  addPolicyRule?: (r: { folder: string; tool: string; pattern: string; effect: "ask" | "deny"; createdBy: string }) => number;
  /** The remembered history entry an applied proposal leaves (a failure never undoes the apply). */
  remember?: (text: string, project: string) => unknown;
}
export type CheckRun = { ok: true; sha: string } | { ok: false; reason: string };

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
  // A rule proposal's evidence rows settle to `rejected`, so the gate honours the cooldown (spec §10.5, C.7).
  deps.ledger.settleCorrections(`att:${row.id}`, "rejected", now);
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
  try {
    deps.announce?.({ id, project: before.project, title: `memory tidy proposed for ${before.project}: ${s.removed} removed, ${s.rewritten} rewritten`, diffPath: join(proposalRoot(deps), layout.dirName, "tidy.diff") });
  } catch { /* the card is also in the digest and the console: the proposal stands */ }
  return { ok: true, text: `proposal ${layout.dirName} recorded as attention item #${id}`, id, dir: layout.dirName };
}

/** Retention (`autoMemory.tidy.keepDays`): remove proposal folders whose stamp is older than that, except the folder an
 *  open `memory_tidy` item still points at. Returns the names removed; best effort, a failure keeps the folder. */
export function pruneProposals(deps: ProposalDeps): string[] {
  const fs = fsOf(deps);
  const root = proposalRoot(deps);
  const cutoff = deps.now() - deps.cfg.tidy.keepDays * 86_400_000;
  const inUse = new Set<string>();
  for (const t of deps.targets()) {
    for (const r of deps.ledger.attentionRows(t.project, "loop")) {
      if (r.kind === MEMORY_TIDY_KIND && r.resolvedAt === undefined) inUse.add(factStr(r, "dir"));
    }
  }
  const removed: string[] = [];
  for (const name of fs.list(root)) {
    const m = DIR_NAME.exec(name);
    const s = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(name);
    if (!m || !s || inUse.has(name)) continue;
    const at = Date.UTC(+s[1]!, +s[2]! - 1, +s[3]!, +s[4]!, +s[5]!, +s[6]!);
    if (!(at < cutoff)) continue;
    try { rmSync(join(root, name), { recursive: true, force: true }); removed.push(name); } catch { /* keep it */ }
  }
  return removed.sort();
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

// ------------------------------------------------------------------------------------------------- rule proposals

/** Ledger meta: the running `corrections-review` fire — `{ at, ids, raised }`: the correction ids the gate listed (the
 *  only evidence a proposal may cite) and how many proposals the fire has raised. Written by the gate, cleared at the
 *  fire's end (loops.ts). */
export const CORRECTIONS_REVIEW_RUN_KEY = "corrections-review:run";
/** The attention item every rule proposal is raised as (spec §10.4); `facts.kind` tells which rule kind. */
export const RULE_PROPOSAL_ITEM_KIND = "proposal";
export const RULE_PROPOSAL_REJECTED_EVENT = "proposal_rejected";

export interface ReviewRun { at: number; ids: number[]; raised: number }
export function readReviewRun(ledger: Pick<Ledger, "getMeta">): ReviewRun | undefined {
  const v = ledger.getMeta(CORRECTIONS_REVIEW_RUN_KEY)?.value as Partial<ReviewRun> | undefined;
  if (!v || !Array.isArray(v.ids)) return undefined;
  return { at: typeof v.at === "number" ? v.at : 0, ids: v.ids.filter((n): n is number => Number.isInteger(n)), raised: typeof v.raised === "number" ? v.raised : 0 };
}

/** Run `argv` in a clean detached worktree of the project at HEAD, through `runCommand` (the one bounded runner).
 *  Fail closed: anything but a clean exit 0 is a refusal with its reason; the worktree is always removed. */
export async function runCheckAtHead(folder: string, argv: string[], v: Pick<VerifyCfg, "worktreeRoot" | "checkTimeoutMs"> = DEFAULT_VERIFY_CFG): Promise<CheckRun> {
  const sha = gitWrite(folder, ["rev-parse", "HEAD"])?.trim();
  if (!sha) return { ok: false, reason: "the project's HEAD cannot be read, so the check cannot be tried" };
  const made = createDetachedWorktree(folder, sha, v.worktreeRoot, `rule-${randomBytes(4).toString("hex")}`, gitWrite);
  if ("error" in made) return { ok: false, reason: `the check cannot be tried: ${made.error}` };
  try {
    const r = await runCommand(argv, { cwd: made.path, timeoutMs: v.checkTimeoutMs });
    if (r.spawnError) return { ok: false, reason: `the check cannot be started (${r.spawnError})` };
    if (r.timedOut) return { ok: false, reason: `the check timed out at ${sha.slice(0, 7)}, so it would block all work` };
    if (r.exit !== 0) return { ok: false, reason: `the check fails at ${sha.slice(0, 7)}, so it would block all work` };
    return { ok: true, sha };
  } finally {
    removeWorktree(folder, made.path, { force: true }, gitWrite);
  }
}

/** Proposals already made for `project`: open items, and resolved ones whose evidence rows say applied or rejected. */
function knownProposals(ledger: Ledger, project: string): KnownProposal[] {
  const outcomeOf = new Map<string, "applied" | "rejected">();
  for (const c of ledger.correctionsSince(0, { project })) if (c.proposal && c.outcome) outcomeOf.set(c.proposal, c.outcome);
  const out: KnownProposal[] = [];
  for (const row of ledger.attentionRows(project, "loop")) {
    const hash = factStr(row, "hash");
    if (row.kind !== RULE_PROPOSAL_ITEM_KIND || !hash) continue;
    if (row.resolvedAt === undefined) out.push({ project, hash, state: "open", at: row.firstSeen });
    else {
      const state = outcomeOf.get(`att:${row.id}`);
      if (state) out.push({ project, hash, state, at: row.resolvedAt });
    }
  }
  return out;
}

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Validate a rule proposal (`checkRuleProposal`, then the check at HEAD), raise ONE `proposal` item and link its
 *  evidence rows to it. A refusal raises nothing. Never throws on a refusal. */
export async function raiseRuleProposal(deps: ProposalDeps, p: RuleProposalInput): Promise<{ ok: boolean; text: string; id?: number }> {
  const rules = deps.rules;
  if (!rules) return { ok: false, text: "rule proposals are not available" };
  const run = readReviewRun(deps.ledger);
  if (!run) return { ok: false, text: "no corrections-review run is in progress" };
  const now = deps.now();
  const rows = new Map(deps.ledger.correctionsSince(0).map((c) => [c.id, c]));
  const checked = checkRuleProposal(p, {
    cfg: rules.cfg, now, policyRules: rules.policyRules, rows, gateIds: new Set(run.ids),
    proposals: knownProposals(deps.ledger, p.project), raisedThisRun: run.raised,
  });
  if (!checked.ok) return { ok: false, text: checked.reason };

  const target = deps.targets().find((t) => t.project === p.project);
  let checkedAt: string | undefined;
  if (p.kind === "check" && rules.cfg.verifyChecks) {
    if (!target?.folder) return { ok: false, text: `${p.project} has no folder to run the check in` };
    const argv = p.check!.run;
    const r = await (rules.runCheck ?? ((f, a) => runCheckAtHead(f, a, rules.verify)))(target.folder, argv);
    if (!r.ok) return { ok: false, text: r.reason };
    checkedAt = r.sha.slice(0, 7);
  }

  const evidence = [...new Set(p.evidence)];
  const where = p.kind === "rule_line" ? p.rule!.file : p.kind === "check" ? ".neo/checks.json" : `${p.policy!.tool} ${p.policy!.pattern} → ${p.policy!.effect}`;
  const lines = evidence.map((id) => {
    const c = rows.get(id)!;
    return `#${id} ${c.kind} ${day(c.at)}${c.threadId !== undefined ? ` thread ${msgRef(c.threadId)}` : ""}${c.tool ? ` [${c.tool}${c.pattern ? ` ${c.pattern}` : ""}]` : ""}`;
  });
  const id = raise(deps.ledger, {
    project: p.project, folder: target?.folder ?? "", source: "loop", kind: RULE_PROPOSAL_ITEM_KIND, key: `${p.project}:${checked.hash}`, severity: "high",
    title: `Turn ${evidence.length} repeated corrections in ${p.project} into a rule`,
    detail: [`Where: ${where}`, `Proposed (${p.kind}), quoted as data:`, checked.body, `Why: ${p.why.trim()}`, "Corrections:", ...lines].join("\n"),
    facts: {
      kind: p.kind, project: p.project, target: where, body: checked.body, hash: checked.hash, why: p.why.trim(), evidence: evidence.join(","),
      ...(p.kind === "rule_line" && p.rule!.paths?.length ? { paths: JSON.stringify(p.rule!.paths) } : {}),
      ...(checkedAt ? { checkedAt } : {}),
    },
  }, now, { reopenOnChange: true });
  deps.ledger.linkCorrections(evidence, `att:${id}`);
  deps.ledger.recordEvent("proposal_raised", { folder: target?.folder, at: now, data: { project: p.project, kind: p.kind, hash: checked.hash, item: id } });
  deps.ledger.setMeta(CORRECTIONS_REVIEW_RUN_KEY, { ...run, raised: run.raised + 1 }, now);
  return { ok: true, text: `proposal recorded as attention item #${id}`, id };
}

// ---------------------------------------------------------------------------------------- applying a rule proposal

/** The only files a rule line may name (the same shape `checkRuleProposal` accepts), re-checked at Apply. */
const RULE_FILE = /^\.claude\/rules\/[A-Za-z0-9-]+\.md$/;

const ruleLineBrief = (file: string, text: string, paths: string[] | undefined): string =>
  `Add exactly this rule to \`${file}\` (create it with front matter \`paths: ${JSON.stringify(paths ?? [])}\` when it is missing; keep the front matter it has when it exists): ` +
  `${JSON.stringify(text)}. Change nothing else. Commit it.`;
const checkBrief = (name: string, run: string[]): string =>
  `Add exactly this check to \`.neo/checks.json\`: ${JSON.stringify({ name, run })}. Run it. Commit.`;

const strList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/** Apply a rule proposal (spec §10.5): re-hash the stored body, then queue one quick todo (rule_line, check) or write
 *  one governor rule row (policy_rule). Nothing is written into a repository here: the todo's worker does it through
 *  ADR-0094's approved route, and W1 still needs the operator's Accept for a changed check. Fail closed. */
async function applyRule(deps: ProposalDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const rules = deps.rules;
  if (!rules) return no("rule proposals are not available");
  const project = factStr(row, "project");
  const body = factStr(row, "body");
  const hash = factStr(row, "hash");
  if (!project || !body || !hash) return no("the item holds no proposal to apply");
  if (sha256(body) !== hash) return no("proposal refused: its text changed since it was raised");
  let b: Record<string, unknown>;
  try { b = JSON.parse(body) as Record<string, unknown>; } catch { return no("proposal refused: its text is not valid"); }
  if (b.kind !== factStr(row, "kind")) return no("proposal refused: its kind does not match its text");
  const folder = row.folder || deps.targets().find((t) => t.project === project)?.folder || "";
  if (!folder) return no(`${project} has no folder to apply the proposal in`);
  const ref = `att:${row.id}`;

  let done: string;
  let where: string;
  let text: string;
  if (b.kind === "policy_rule") {
    const { tool, pattern, effect } = b;
    if (typeof tool !== "string" || typeof pattern !== "string" || (effect !== "ask" && effect !== "deny")) return no("proposal refused: its text is not valid");
    if (!rules.addPolicyRule) return no("governor rules are not available");
    const id = rules.addPolicyRule({ folder, tool, pattern, effect, createdBy: `proposal:${ref}` });
    done = `governor rule #${id} added (${tool} ${pattern} → ${effect})`;
    where = `the governor rules: ${tool} ${pattern} → ${effect}`;
    text = `${tool} ${pattern} → ${effect}`;
  } else {
    let brief: string;
    if (b.kind === "rule_line") {
      const paths = b.paths === undefined ? undefined : strList(b.paths);
      if (typeof b.file !== "string" || !RULE_FILE.test(b.file) || typeof b.text !== "string" || (b.paths !== undefined && !paths)) return no("proposal refused: its text is not valid");
      brief = ruleLineBrief(b.file, b.text, paths);
      where = `\`${b.file}\``;
      text = b.text;
    } else if (b.kind === "check") {
      const run = strList(b.run);
      if (typeof b.name !== "string" || !run || run.length === 0) return no("proposal refused: its text is not valid");
      brief = checkBrief(b.name, run);
      where = "`.neo/checks.json`";
      text = `${b.name}: ${run.join(" ")}`;
    } else return no("proposal refused: its kind is not known");
    if (!rules.queueTodo) return no("the todo queue is unavailable — apply needs it");
    const q = await rules.queueTodo({ project, folder, brief, title: row.title });
    if (!q.ok) return no(q.text);
    done = `queued as todo #${q.todoId}`;
    deps.ledger.updateAttention(row.id, { todoId: q.todoId });
  }

  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  deps.ledger.settleCorrections(ref, "applied", now);
  deps.ledger.recordEvent("proposal_applied", { folder, at: now, data: { project, kind: b.kind, hash, item: row.id } });
  const ids = factStr(row, "evidence").split(",").filter(Boolean).map((n) => `#${n}`);
  try {
    rules.remember?.(
      `${b.kind === "check" ? "Check" : b.kind === "policy_rule" ? "Governor rule" : "Rule"} added for ${project} at ${where.replace(/`/g, "")}: '${text}' — after corrections ${ids.join(", ")}; applied by the operator ${day(now)}`,
      project,
    );
  } catch { /* the history entry is a convenience: the apply stands */ }
  return ok(`${project}: ${done}`);
}

registerProposalKind({ kind: RULE_PROPOSAL_ITEM_KIND, appliedEvent: "proposal_applied", rejectedEvent: RULE_PROPOSAL_REJECTED_EVENT, apply: applyRule });
