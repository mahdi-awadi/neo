/**
 * Provenance at index time (W7 spec §3.3, §6.3): the code references an entry names, anchored to the commit of the
 * entry's own date and re-checked when HEAD moves. `candidateRefs` runs inside `apply()` (pure, no git); the paths
 * step (`createPathChecker`) reads git only through the bounded `GitRead`, never inside a write transaction, and never
 * during a search. A read that fails leaves the row `pending` (retried next pass); a path that exists neither at the
 * anchor nor at HEAD is dropped.
 */
import type { GitRead } from "../git-read";
import type { HistoryCfg, ProvenanceCfg } from "./defaults";
import { findCodeRefs, lineWindowState, type CodeRef } from "./code-refs";
import { hashText } from "./extract";
import type { HeadMove } from "./repo-feed";
import type { AdrStatus } from "./repo-parse";
import type { HistoryStore, SourceInput, SourceMeta, SourcePathResult, SourcePathRow, SourceRow } from "./store";

/** How a commit is tied to an order (spec §6.4); the stored form of `SourceMeta.link`. */
export interface CommitLink { via: "trailer" | "run" | "both"; agree: boolean; thread?: number; todo?: number; order?: string; plan?: number | null }

/** A code reference of an entry that a later change touched (spec §6.3); `head` is the commit it was last checked at. */
export interface StaleRef { path: string; from?: number; to?: number; state: "changed" | "moved" | "gone"; nowPath?: string; nowFrom?: number; nowTo?: number; head: string }

/** Where a hit comes from and what a reader must weigh about it (spec §6.1). Built from stored rows only: no git call. */
export interface Provenance {
  origin: "ledger" | "repo" | "memory" | "remembered";
  file?: string;
  readAt?: string;
  changedIn?: string;
  indexedAt: number;
  adr?: { number?: string; status: AdrStatus; supersededBy: string[]; mentionedBy: string[] };
  link?: CommitLink;
  unreachable?: boolean;
  noteType?: string;
  stale: StaleRef[];
}

const ADR_STATUSES: ReadonlySet<string> = new Set<AdrStatus>(["accepted", "proposed", "superseded", "deprecated", "rejected", "unknown"]);

function originOf(kind: SourceRow["kind"]): Provenance["origin"] {
  if (kind === "commit" || kind === "adr" || kind === "term") return "repo";
  if (kind === "memory") return "memory";
  return kind === "remembered" ? "remembered" : "ledger";
}

/** The provenance of one stored entry. `rows` are its `source_paths` rows; `inbound` maps an ADR ref to the numbers of
 *  the ADRs that say they supersede it (`inboundAdrMentions`). Pure. */
export function provenanceOf(src: SourceRow, rows: SourcePathRow[], inbound: ReadonlyMap<string, string[]>): Provenance {
  const m: SourceMeta = src.meta;
  const origin = originOf(src.kind);
  const stale: StaleRef[] = [];
  // A commit's message names no code to weigh: its references are never shown as stale.
  if (src.kind !== "commit") {
    for (const r of rows) {
      if (r.ref !== src.ref || (r.state !== "changed" && r.state !== "moved" && r.state !== "gone")) continue;
      stale.push({
        path: r.path, ...(r.from > 0 ? { from: r.from, to: r.to } : {}), state: r.state,
        ...(r.nowPath ? { nowPath: r.nowPath } : {}), ...(r.nowFrom !== undefined ? { nowFrom: r.nowFrom, nowTo: r.nowTo ?? r.nowFrom } : {}),
        head: r.checkedHead ?? "",
      });
    }
  }
  const file = origin === "ledger" ? m.path : m.file;
  const supersededBy = m.supersededBy ?? [];
  return {
    origin, indexedAt: src.indexedAt,
    ...(file !== undefined && src.kind !== "commit" ? { file } : {}),
    ...(src.kind === "adr" || src.kind === "term" ? { ...(m.readAt ? { readAt: m.readAt } : {}), ...(m.changedIn ? { changedIn: m.changedIn } : {}) } : {}),
    ...(src.kind === "adr"
      ? {
          adr: {
            ...(m.adr ? { number: m.adr } : {}), status: ADR_STATUSES.has(m.status ?? "") ? (m.status as AdrStatus) : "unknown",
            supersededBy, mentionedBy: (inbound.get(src.ref) ?? []).filter((n) => !supersededBy.includes(n)),
          },
        }
      : {}),
    ...(src.kind === "commit" && m.link ? { link: m.link } : {}),
    ...(src.kind === "commit" && m.unreachable ? { unreachable: true } : {}),
    ...(src.kind === "memory" && m.noteType ? { noteType: m.noteType } : {}),
    stale,
  };
}

/** For each ADR source: the numbers of the ADR entries of its project that say they supersede it (spec §6.2).
 *  The `supersedes` list is in the meta, so this reads the project's ADR entries once, never git. */
export function inboundAdrMentions(store: Pick<HistoryStore, "listRefs" | "getSource">, sources: SourceRow[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const wanted = sources.filter((s) => s.kind === "adr" && s.meta.adr);
  if (!wanted.length) return out;
  const projects = new Set(wanted.map((s) => s.project));
  const all: SourceRow[] = [];
  for (let after: string | undefined; ; ) {
    const refs = store.listRefs(["adr"], after, 500);
    if (!refs.length) break;
    for (const ref of refs) {
      const s = store.getSource(ref);
      if (s && projects.has(s.project)) all.push(s);
    }
    after = refs[refs.length - 1];
  }
  for (const w of wanted) {
    const by = all.filter((a) => a.project === w.project && a.ref !== w.ref && a.meta.adr && a.meta.supersedes?.includes(w.meta.adr!)).map((a) => a.meta.adr!);
    if (by.length) out.set(w.ref, [...new Set(by)].sort());
  }
  return out;
}

/** The code references of an entry that is to be anchored: none when provenance is off or the kind is not listed. */
export function candidateRefs(src: Pick<SourceInput, "kind" | "project" | "title"> & { text: string }, cfg: ProvenanceCfg, workRoot: string): CodeRef[] {
  if (!cfg.enabled || !cfg.kinds.includes(src.kind)) return [];
  const refs = findCodeRefs(`${src.title}\n${src.text}`, src.project, workRoot);
  return cfg.maxPathsPerSource > 0 ? refs.slice(0, cfg.maxPathsPerSource) : refs;
}

export interface PathCheckerDeps {
  read: GitRead;
  store: HistoryStore;
  cfg: HistoryCfg;
  /** Renew the writer lock before each Git call and each write transaction. May throw to stop the step. */
  beforeEach?: () => void;
}

export interface PathCheckReport { checked: number; stale: number; backlog: number }

type FileRead = { kind: "lines"; lines: string[] } | { kind: "absent" } | { kind: "error" };
type CheckedHead = { head: string; folder: string; log?: Array<{ sha: string; at: number }> };
type PathUpdate = { row: SourcePathRow; result?: SourcePathResult }; // no result drops a nonexistent path

// git's wording when the path (or the revision) is not there, as opposed to a timeout or a broken repository.
const ABSENT = /does not exist|exists on disk, but not in|not a valid object name|invalid object name|bad revision|unknown revision/i;

/** Run in the transaction that advances the repository cursor. A crash
 *  before the checks run must leave durable pending work. */
export function markChangedPaths(store: Pick<HistoryStore, "touchSourcePaths">, moves: HeadMove[]): void {
  for (const move of moves) {
    if (move.changed.length) store.touchSourcePaths(move.project, move.changed);
  }
}

export function createPathChecker(d: PathCheckerDeps): { step(moves: HeadMove[], now: number): Promise<PathCheckReport> } {
  const { read, store } = d;
  function git(folder: string, args: string[]) {
    d.beforeEach?.();
    return read.git(folder, args);
  }

  async function readFile(folder: string, rev: string, path: string): Promise<FileRead> {
    const r = await git(folder, ["show", `${rev}:${path}`]);
    if (r.ok) return { kind: "lines", lines: r.out.split("\n") };
    return r.err && ABSENT.test(r.err) ? { kind: "absent" } : { kind: "error" };
  }

  async function step(moves: HeadMove[], now: number): Promise<PathCheckReport> {
    const limit = Math.max(1, d.cfg.provenance.checksPerPass);
    // 4. A move of HEAD marks the rows that name a changed file as pending again.
    if (moves.some(m => m.changed.length)) {
      d.beforeEach?.();
      store.transaction(() => markChangedPaths(store, moves));
    }
    const out: PathCheckReport = { checked: 0, stale: 0, backlog: 0 };
    const skip: string[] = [];
    // Pin the checkout once per project. An already anchored row needs no commit log.
    const heads = new Map<string, CheckedHead>();
    const files = new Map<string, FileRead>();

    async function headOf(row: SourcePathRow): Promise<CheckedHead | undefined> {
      let h = heads.get(row.project);
      if (!h) {
        const folder = store.repoHead(row.project)?.folder;
        if (!folder) return undefined;
        const rev = await git(folder, ["rev-parse", "--verify", "HEAD"]);
        if (!rev.ok || !rev.out.trim()) return undefined;
        h = { head: rev.out.trim(), folder };
        heads.set(row.project, h);
      }
      if (!row.anchor && !h.log) {
        const log = await git(h.folder, ["log", "--first-parent", "--format=%H %ct", h.head]);
        if (!log.ok) return undefined;
        h.log = log.out.split("\n").filter(Boolean).flatMap(l => {
          const [sha, ct] = l.split(" ");
          const at = Number(ct) * 1000;
          return sha && Number.isFinite(at) ? [{ sha, at }] : [];
        });
      }
      return h;
    }

    async function cached(folder: string, rev: string, path: string): Promise<FileRead> {
      const key = `${folder}\0${rev}\0${path}`;
      let f = files.get(key);
      if (!f) files.set(key, (f = await readFile(folder, rev, path)));
      return f;
    }

    async function prefetch(project: string, h: CheckedHead, rows: SourcePathRow[]): Promise<void> {
      if (!read.blobs) return;
      const wanted = new Map<string, string>();
      const add = (rev: string, path: string) => {
        const key = `${h.folder}\0${rev}\0${path}`;
        if (!files.has(key)) wanted.set(`${rev}:${path}`, key);
      };
      for (const row of rows) {
        if (row.project !== project) continue;
        if (row.anchor) add(row.anchor, row.path);
        add(h.head, row.path);
        if (row.nowPath) add(h.head, row.nowPath);
      }
      if (wanted.size < 2) return;
      d.beforeEach?.();
      const blobs = await read.blobs(h.folder, [...wanted.keys()]);
      for (const [spec, key] of wanted) {
        const body = blobs.get(spec);
        if (body !== undefined) files.set(key, { kind: "lines", lines: body.split("\n") });
      }
    }

    const slice = Math.max(1, Math.min(50, d.cfg.indexer.sliceRows));
    while (out.checked < limit) {
      const rows = store.pendingSourcePaths(Math.min(slice, limit - out.checked), skip);
      if (!rows.length) break;
      const updates: PathUpdate[] = [];
      let prepared: string | undefined;
      for (const row of rows) {
        if (skip.includes(row.project)) continue;
        const h = await headOf(row);
        if (h && row.project !== prepared) {
          await prefetch(row.project, h, rows);
          prepared = row.project;
        }
        const update = h && await check(row, h, now);
        if (!update) {
          skip.push(row.project); // a failing repository does not starve the others; its rows stay pending
          continue;
        }
        updates.push(update);
      }
      if (!updates.length) continue;
      // Git can outlive the lock. Recheck ownership after the last await, then
      // commit a bounded slice without holding SQLite open across any I/O.
      d.beforeEach?.();
      store.transaction(() => {
        for (const { row, result } of updates) {
          if (result) store.resolveSourcePath(row, result);
          else store.dropSourcePath(row);
          if (result && (result.state === "changed" || result.state === "moved" || result.state === "gone")) out.stale++;
        }
      });
      out.checked += updates.length;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    out.backlog = store.countPendingSourcePaths();
    return out;

    async function check(row: SourcePathRow, h: CheckedHead, now: number): Promise<PathUpdate | undefined> {
      const src = row.anchor ? undefined : store.getSource(row.ref);
      // 1. Anchor: the newest first-parent commit at or before the entry's date. None (older than the history, or a
      // shallow clone) = unknown, never shown as stale.
      const anchor = row.anchor ?? (src ? h.log?.find((c) => c.at <= src.at)?.sha : undefined);
      const atAnchor = anchor ? await cached(h.folder, anchor, row.path) : undefined;
      // 3. The file at HEAD: where a rename took it, else its own path.
      let headPath = row.path;
      let atHead: FileRead = await cached(h.folder, h.head, row.path);
      if (row.nowPath && row.nowPath !== row.path) {
        const moved = await cached(h.folder, h.head, row.nowPath);
        if (moved.kind !== "absent" || atHead.kind === "absent") {
          atHead = moved;
          headPath = row.nowPath;
        }
      }
      if (atHead.kind === "error" || atAnchor?.kind === "error") return undefined;
      const anchorLines = atAnchor?.kind === "lines" ? atAnchor.lines : undefined;
      const headLines = atHead.kind === "lines" ? atHead.lines : undefined;
      if (!anchorLines && !headLines) {
        return { row }; // the path never existed
      }
      const w = lineWindowState(anchorLines, headLines, row.from, row.to);
      let state: SourcePathResult["state"] = w.state;
      let nowFrom = w.nowFrom;
      let nowTo = w.nowTo;
      const renamed = headPath !== row.path && headLines !== undefined;
      if (renamed && state === "ok") {
        state = "moved"; // same lines in a renamed file
        nowFrom = row.from;
        nowTo = row.to;
      }
      let anchorHash = row.anchorHash;
      if (anchor && anchorLines && !anchorHash) {
        if (row.from === 0) {
          const blob = await git(h.folder, ["rev-parse", `${anchor}:${row.path}`]);
          anchorHash = blob.ok ? blob.out.trim() : undefined;
        } else if (row.from <= row.to && row.to <= anchorLines.length) {
          anchorHash = hashText(anchorLines.slice(row.from - 1, row.to).map(line => line.trimEnd()).join("\n"));
        }
      }
      return { row, result: {
        state, ...(anchor ? { anchor } : {}), ...(anchorHash ? { anchorHash } : {}),
        ...(renamed ? { nowPath: headPath } : {}),
        ...(state === "moved" && nowFrom !== undefined ? { nowFrom, nowTo: nowTo! } : {}),
        checkedHead: h.head, checkedAt: now,
      } };
    }
  }

  return { step };
}
