// `data/history.db`, the task history's own store (ADR-0067, spec "Data"): every SQL statement of the
// history lives here, parameterized. Sources and their chunks (original text in `chunks`, the normalized
// text and Arabic stems in `chunks_fts`), vectors by text hash and model tag, Qdrant point marks, the
// delete queue, remembered entries, tombstones, boilerplate counts, state and the writer lock. The file is
// mode 0600; its schema runs through the ledger's `migrate()` with its `.bak-v<N>` copy.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { migrate } from "../ledger-migrations";
import { openSqlite } from "../sqlite";
import { arabicStems } from "./arabic-stem";
import { STORE_DEFAULTS, type StoreCfg } from "./defaults";
import { hashText } from "./extract";
import { HISTORY_MIGRATIONS } from "./migrations";
import { normalize } from "./normalize";

export type HistoryKind =
  | "todo" | "order" | "result" | "digest" | "message" | "plan"
  | "note" | "attention" | "decision" | "remembered" | "line"
  // W7 (ADR-0099): the why sources.
  | "incident" | "cause" | "commit" | "adr" | "term" | "memory";

export interface SourceMeta {
  todo?: number;
  order?: string;
  thread?: number;
  path?: string;
  commits?: string[];
  /** A project note's sender project (the target is the source's project). */
  from?: string;
  /** A plan file that is gone: the last indexed text stays. */
  fileMissing?: boolean;
  /** The text was cut (`planMaxBytes`, `maxPerRef`). */
  cut?: boolean;
  // W7 (ADR-0099): the why sources.
  incident?: number;
  cause?: number;
  /** A result's run commits (shas), from `run_commits`. */
  runCommits?: string[];
  /** An ADR: its 4-digit number, own status line, the ADRs that supersede it / it says it supersedes. */
  adr?: string;
  status?: string;
  supersededBy?: string[];
  supersedes?: string[];
  /** A repo file kind: its repo path (a memory note: its file name), the HEAD sha it was read at, the newest commit that changed it. */
  file?: string;
  readAt?: string;
  changedIn?: string;
  noteType?: string;
  /** A commit: how it is tied to an order (spec §6.4). `plan` is null when the trailer says `none`. */
  link?: { via: "trailer" | "run" | "both"; agree: boolean; thread?: number; todo?: number; order?: string; plan?: number | null };
  /** A commit's Neo trailers as git parsed them (kept so a later `run_commits` row can relink it without git). */
  trailers?: { trace: string[]; todo: string[]; order: string[]; plan: string[] };
  /** A commit no branch reaches now. */
  unreachable?: boolean;
}

/** One repository's cursor (`repo_heads`, spec §13). */
export interface RepoHeadRow {
  project: string;
  folder: string;
  /** ref → sha at the last tip read. */
  tips: Record<string, string>;
  /** The commit the file kinds were read at. */
  filesHead?: string;
  scannedAt?: number;
  okAt?: number;
  fails: number;
}

/** A file kind of the repo feed (`repo_files`). */
export interface RepoFileRow {
  project: string;
  path: string;
  kind: "adr" | "term" | "memory";
  /** The blob sha, or `<size>:<mtimeMs>` for a note. */
  sig: string;
  /** The history refs the file gave. */
  refs: string[];
  seenAt: number;
}

/** The state of one code reference (`source_paths.state`, spec §13). */
export type PathState = "pending" | "ok" | "changed" | "moved" | "gone" | "unknown";

/** A code reference an entry names (`source_paths`); 0/0 lines = the whole file. */
export interface SourcePathRow {
  ref: string;
  project: string;
  path: string;
  from: number;
  to: number;
  anchor?: string;
  anchorHash?: string;
  state: PathState;
  nowPath?: string;
  nowFrom?: number;
  nowTo?: number;
  checkedHead?: string;
  checkedAt?: number;
}

/** What the paths step learns about one row. */
export interface SourcePathResult {
  state: Exclude<PathState, "pending">;
  anchor?: string;
  anchorHash?: string;
  nowPath?: string;
  nowFrom?: number;
  nowTo?: number;
  checkedHead: string;
  checkedAt: number;
}

export interface SourceInput {
  ref: string;
  kind: HistoryKind;
  project?: string;
  at: number;
  title: string;
  /** The hash of the extracted source text: unchanged → no work. */
  hash: string;
  meta: SourceMeta;
}

export interface SourceRow extends SourceInput {
  goneAt?: number;
  indexedAt: number;
}

export interface ChunkInput {
  text: string;
  flags?: number;
}

export interface ChunkRow {
  id: number;
  ref: string;
  seq: number;
  text: string;
  textHash: string;
  flags: number;
}

export interface PutResult {
  /** The ref has a tombstone: nothing was written. */
  tombstoned: boolean;
  added: number;
  changed: number;
  unchanged: number;
  deleted: number;
  /** The points of the deleted chunks (also queued in `pending_deletes`). */
  removedPoints: string[];
}

export interface HistoryFilter {
  project?: string;
  /** ms, inclusive */
  since?: number;
  until?: number;
  kinds?: HistoryKind[];
}

export interface WordHit {
  chunkId: number;
  ref: string;
  seq: number;
  /** bm25: lower is better. */
  rank: number;
}

export interface UploadPoint {
  pointId: string;
  chunkId: number;
  vector: Float32Array;
  kind: HistoryKind;
  project?: string;
  at: number;
}

export interface RememberedRow {
  id: number;
  text: string;
  project?: string;
  by: string;
  cause?: string;
  at: number;
}

export type LockResult = { ok: true } | { ok: false; pid: number; at: number };

export interface HistoryStore {
  readonly path: string;
  /** Run `fn` in one write transaction. */
  transaction<T>(fn: () => T): T;
  getSource(ref: string): SourceRow | undefined;
  /** Write a source and its chunks (seq = index). An unchanged `text_hash` keeps the chunk and its points; a
   *  changed one keeps its id (so its point id), replaces its FTS row and needs a new upload; removed seqs
   *  are deleted with their FTS rows and points, and the points are queued for deletion. Clears `gone_at`. */
  putSource(src: SourceInput, chunks: ChunkInput[], now: number): PutResult;
  /** Delete a source everywhere in this file: chunks, FTS rows, points (queued), and the vectors no other
   *  chunk uses. */
  removeSource(ref: string, at: number): { chunks: number; points: string[]; vectors: number };
  /** Mark sources the ledger no longer has (archived). Keeps an earlier mark. Returns the rows marked. */
  markGone(refs: string[], at: number): number;
  chunksOf(ref: string): ChunkRow[];
  chunkById(id: number): ChunkRow | undefined;
  /** Every chunk in id order after `afterId`, at most `limit` (the admin's secret rescan walks them all). */
  scanChunks(afterId: number, limit: number): ChunkRow[];
  /** Every source in ref order after `afterRef`, at most `limit` (the admin's secret rescan checks titles and commits). */
  scanSources(afterRef: string | undefined, limit: number): SourceRow[];
  /** Replace the stored commit list of one source (the rescan drops a commit its kept text does not hold). */
  setCommits(ref: string, commits: string[]): void;
  /** The refs of `kinds` that are not archived, in ref order after `afterRef` (the reconcile's archive walk). */
  listRefs(kinds: string[], afterRef: string | undefined, limit: number): string[];
  /** How many sources of `kind` the project has indexed and not archived (one indexed COUNT, no scan of the texts). */
  countSources(kind: HistoryKind, project: string): number;
  /** Refs that start with `prefix` (a decision id prefix), in ref order. */
  refsWithPrefix(prefix: string, limit: number): string[];
  /** Refs whose meta names this todo, order or thread, newest first. */
  refsByMeta(field: "todo" | "order" | "thread" | "adr", value: string | number, limit: number): string[];
  /** The chunks behind Qdrant point ids (any tag), in the order of `pointIds`; unknown ids are left out. */
  chunksByPointIds(pointIds: string[]): Array<{ pointId: string; chunkId: number; ref: string; textHash: string }>;
  /** Which of `pointIds` this file does not know (Qdrant orphans). */
  unknownPointIds(pointIds: string[]): string[];
  /** FTS5 on `body` and/or `stems` (FTS5 query strings, e.g. from `safeFtsQuery`), best bm25 first, with the
   *  filters applied through the join to `sources`. Neither column → []. */
  searchWords(q: { body?: string; stems?: string }, filter: HistoryFilter, limit: number): WordHit[];
  /** Distinct chunk texts with no vector for `tag`. */
  textsWithoutVector(tag: string, limit: number): Array<{ textHash: string; text: string }>;
  /** Yield between transactions when a fresh work index must be built. */
  prepareWork(tag: string, rows: number, yieldNow?: () => Promise<void>): Promise<void>;
  /** How many distinct chunk texts have no vector for `tag` (the embed backlog). */
  countWithoutVector(tag: string): number;
  /** How many points of `tag` wait for their upload (the upload backlog). */
  countToUpload(tag: string): number;
  putVectors(tag: string, rows: Array<{ textHash: string; vec: Float32Array }>): void;
  getVector(textHash: string, tag: string): Float32Array | undefined;
  /** Give a point id (`pointIdOf`) to chunks that have a vector for `tag` and no point yet. Returns how many. */
  addMissingPoints(tag: string, limit: number): number;
  /** Walk the stored points (from a saved position) and give each the id `pointIdOf` derives: a point
   *  stored before ids were derived gets its new id, is sent again, and its old id is queued for deletion. */
  rederivePointIds(limit: number, at: number): { checked: number; changed: number };
  /** Uploaded points of `tag` in chunk order after `afterChunkId`, at most `limit` (the weekly sweep). */
  uploadedPoints(tag: string, afterChunkId: number, limit: number): Array<{ pointId: string; chunkId: number }>;
  /** Forget that these points were uploaded (the weekly sweep found them missing in Qdrant). */
  unmarkPoints(pointIds: string[]): void;
  /** Points of `tag` not yet uploaded whose vector exists, with their payload fields, in chunk order after
   *  `afterChunk` (so a point that stays pending does not hide the ones behind it). */
  pointsToUpload(tag: string, limit: number, afterChunk?: number): UploadPoint[];
  markUploaded(pointIds: string[], at: number): void;
  /** Forget which points of `tag` were uploaded (the collection lost them). Returns how many. */
  clearUploadMarks(tag: string): number;
  pointIdsOfTag(tag: string): string[];
  countUploaded(tag: string): number;
  /** Retire a model tag: delete its point rows and vectors here. Returns the point ids for Qdrant. */
  dropTag(tag: string): { points: string[]; vectors: number };
  /** The share of chunks with an uploaded point of `tag` (1 when there are no chunks). */
  coverage(tag: string): { chunks: number; uploaded: number; ratio: number };
  queueDeletes(pointIds: string[], at: number): void;
  /** Queued point ids, oldest first. */
  pendingDeletes(limit: number): string[];
  clearPendingDeletes(pointIds: string[]): void;
  countPendingDeletes(): number;
  /** Save an explicit entry; the same text in the same project gives the existing id. */
  addRemembered(r: { text: string; project?: string; by: string; cause?: string; at: number }): { id: number; duplicate: boolean };
  getRemembered(id: number): RememberedRow | undefined;
  deleteRemembered(id: number): boolean;
  addTombstone(ref: string, reason: string, at: number): void;
  /** Which of `refs` have a tombstone. */
  tombstoned(refs: string[]): Set<string>;
  /** Count each paragraph hash of one source row once. */
  countParagraphs(hashes: string[]): void;
  /** A recount starts: the staged counts are cleared. */
  startParagraphCount(): void;
  /** Count each paragraph hash of one source row once, in the staged counts. */
  stageParagraphs(hashes: string[]): void;
  /** The recount is complete: the staged counts replace the counts. */
  publishParagraphCount(): void;
  /** The paragraph hashes seen in at least `minRows` rows. */
  boilerplate(minRows: number): Set<string>;
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
  // ---- The repo feed's cursors (W7 §13) ----
  repoHead(project: string): RepoHeadRow | undefined;
  repoHeads(): RepoHeadRow[];
  putRepoHead(row: RepoHeadRow): void;
  /** Shas still to read for a project, in sha order, at most `limit`. */
  repoWalk(project: string, limit: number): string[];
  /** Shas waiting, for one project or (no argument) all. */
  repoWalkCount(project?: string): number;
  addRepoWalk(project: string, shas: string[]): void;
  dropRepoWalk(project: string, shas: string[]): void;
  repoFiles(project: string): RepoFileRow[];
  putRepoFile(row: RepoFileRow): void;
  dropRepoFile(project: string, path: string): void;
  /** Forget every file signature of a project, so the next scan reads all its files again. */
  resetRepoFileSigs(project: string): void;
  // ---- Code references (W7 §13, `source_paths`) ----
  /** Make `refs` the rows of one source: new ones are `pending`, a row that is still named keeps its state, the rest go. */
  setSourcePaths(ref: string, refs: Array<{ project: string; path: string; from: number; to: number }>): void;
  /** The rows of these sources, in ref and path order. */
  sourcePathsOf(refs: string[]): SourcePathRow[];
  /** Pending rows of projects that have a repository cursor, at most `limit`, skipping `skipProjects`. */
  pendingSourcePaths(limit: number, skipProjects?: string[]): SourcePathRow[];
  /** Pending rows of projects that have a repository cursor. */
  countPendingSourcePaths(): number;
  /** Write what the check found for one row. */
  resolveSourcePath(row: Pick<SourcePathRow, "ref" | "path" | "from" | "to">, result: SourcePathResult): void;
  /** Delete one row (the path never existed). */
  dropSourcePath(row: Pick<SourcePathRow, "ref" | "path" | "from" | "to">): void;
  /** A move of HEAD touched these files: every row of the project that names one (as its path or where it went) is
   *  `pending` again; a rename also records the new path. Returns the rows marked. */
  touchSourcePaths(project: string, changes: Array<{ path: string; newPath?: string }>): number;
  /** Take or refresh the writer lock for `pid`. A lock of another pid whose heartbeat is younger than
   *  `lockStaleMs` is live: the answer names it. */
  takeLock(pid: number, now: number): LockResult;
  lockHolder(): { pid: number; at: number } | undefined;
  /** Free the lock if `pid` holds it. */
  releaseLock(pid: number): void;
  close(): void;
}

export type HistoryStoreErrorCode = "corrupt" | "unreadable";
export type HistoryStoreError = Error & { code: HistoryStoreErrorCode; path: string };

export function isHistoryStoreError(e: unknown): e is HistoryStoreError {
  return e instanceof Error && ((e as Partial<HistoryStoreError>).code === "corrupt" || (e as Partial<HistoryStoreError>).code === "unreadable") && typeof (e as Partial<HistoryStoreError>).path === "string";
}

function storeError(path: string, cause: unknown): HistoryStoreError {
  const why = cause instanceof Error ? cause.message : String(cause);
  const code: HistoryStoreErrorCode = /not a database|malformed|corrupt/i.test(why) ? "corrupt" : "unreadable";
  return Object.assign(new Error(`history store ${path} is ${code}: ${why}`, { cause }), { code, path });
}

const LOCK_KEY = "lock";
/** The `state` key of the point-id walk: the last `points.rowid` checked. */
const REDERIVE_KEY = "points.rederived";

/** The namespace of the task history's point ids (RFC 4122 name-based ids). */
const POINT_NAMESPACE = Buffer.from("6f1c2a4e8b3d4f5aa7c9e0d1b2f3a4c5", "hex");

/** The Qdrant point id of one chunk under one model tag: a UUID v5 (SHA-1, RFC 4122) of the tag, the ref
 *  and the chunk seq, so the same chunk always has the same id (ADR-0067 Decision 4). */
export function pointIdOf(tag: string, ref: string, seq: number): string {
  const h = createHash("sha1").update(POINT_NAMESPACE).update(`${tag}\u0000${ref}\u0000${seq}`).digest().subarray(0, 16);
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** bm25 column weights: `body`, then `stems` (spec "Search"). */
const BM25_WEIGHTS = [1.0, 0.6] as const;

const toBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
const fromBlob = (b: Uint8Array): Float32Array => new Float32Array(b.slice().buffer);
const inList = (n: number): string => Array.from({ length: n }, () => "?").join(",");

interface SourceDbRow {
  ref: string; kind: HistoryKind; project: string | null; at: number; title: string; hash: string; meta: string;
  gone_at: number | null; indexed_at: number;
}

interface RepoHeadDbRow { project: string; folder: string; tips: string; files_head: string | null; scanned_at: number | null; ok_at: number | null; fails: number }
const mapHead = (r: RepoHeadDbRow): RepoHeadRow => ({
  project: r.project, folder: r.folder, tips: JSON.parse(r.tips) as Record<string, string>,
  ...(r.files_head !== null ? { filesHead: r.files_head } : {}), ...(r.scanned_at !== null ? { scannedAt: r.scanned_at } : {}),
  ...(r.ok_at !== null ? { okAt: r.ok_at } : {}), fails: r.fails,
});

interface PathDbRow {
  ref: string; project: string; path: string; line_from: number; line_to: number; anchor: string | null; anchor_hash: string | null; state: PathState;
  now_path: string | null; now_from: number | null; now_to: number | null; checked_head: string | null; checked_at: number | null;
}
const mapPath = (r: PathDbRow): SourcePathRow => ({
  ref: r.ref, project: r.project, path: r.path, from: r.line_from, to: r.line_to, state: r.state,
  ...(r.anchor !== null ? { anchor: r.anchor } : {}), ...(r.anchor_hash !== null ? { anchorHash: r.anchor_hash } : {}),
  ...(r.now_path !== null ? { nowPath: r.now_path } : {}), ...(r.now_from !== null ? { nowFrom: r.now_from } : {}), ...(r.now_to !== null ? { nowTo: r.now_to } : {}),
  ...(r.checked_head !== null ? { checkedHead: r.checked_head } : {}), ...(r.checked_at !== null ? { checkedAt: r.checked_at } : {}),
});

/** A connection-local index of incomplete or excluded chunks. Most passes add just a few chunks.
 *  Track their ids in SQLite so an aborted transaction rolls back both the data and the index.
 *  Other connections do not run our TEMP triggers. A changed data_version forces a fresh scan.
 *  The tables contain only model tags, ids and flags. No source text or vectors are copied. */
export function createHistoryWorkIndex(db: Database, keywordOnlyKinds: readonly string[] = []) {
  db.run(`CREATE TEMP TABLE work_tags(tag TEXT PRIMARY KEY, version INTEGER NOT NULL,
          total INTEGER NOT NULL, next_id INTEGER) WITHOUT ROWID`);
  db.run("CREATE TEMP TABLE work_dirty(tag TEXT, chunk_id INTEGER, PRIMARY KEY(tag, chunk_id)) WITHOUT ROWID");
  db.run(`CREATE TEMP TABLE work_due(tag TEXT, chunk_id INTEGER, excluded INTEGER, need_vector INTEGER,
          need_point INTEGER, need_upload INTEGER, PRIMARY KEY(tag, chunk_id)) WITHOUT ROWID`);

  // Only watch models that have been read. Shared texts can affect several chunks at once.
  const watch = (name: string, event: string, ids: string) => db.run(
    `CREATE TEMP TRIGGER ${name} AFTER ${event} BEGIN
       INSERT INTO work_dirty(tag, chunk_id) ${ids} ON CONFLICT DO NOTHING;
     END`);
  watch("work_chunk_add", "INSERT ON main.chunks", "SELECT tag, NEW.id FROM work_tags WHERE true");
  watch("work_chunk_edit", "UPDATE OF text_hash ON main.chunks", "SELECT tag, NEW.id FROM work_tags WHERE true");
  watch("work_chunk_drop", "DELETE ON main.chunks", "SELECT tag, OLD.id FROM work_tags WHERE true");
  db.run("CREATE TEMP TRIGGER work_grow AFTER INSERT ON main.chunks BEGIN UPDATE work_tags SET total = total + 1; END");
  db.run("CREATE TEMP TRIGGER work_shrink AFTER DELETE ON main.chunks BEGIN UPDATE work_tags SET total = total - 1; END");
  watch("work_point_add", "INSERT ON main.points", "SELECT tag, NEW.chunk_id FROM work_tags WHERE tag = NEW.tag");
  watch("work_point_edit", "UPDATE OF uploaded_at ON main.points", "SELECT tag, NEW.chunk_id FROM work_tags WHERE tag = NEW.tag");
  watch("work_point_drop", "DELETE ON main.points", "SELECT tag, OLD.chunk_id FROM work_tags WHERE tag = OLD.tag");
  watch("work_vector_add", "INSERT ON main.vectors", "SELECT tag, c.id FROM work_tags CROSS JOIN chunks c WHERE tag = NEW.tag AND c.text_hash = NEW.text_hash");
  watch("work_vector_drop", "DELETE ON main.vectors", "SELECT tag, c.id FROM work_tags CROSS JOIN chunks c WHERE tag = OLD.tag AND c.text_hash = OLD.text_hash");
  if (keywordOnlyKinds.length) {
    const changed = "SELECT tag, c.id FROM work_tags CROSS JOIN chunks c WHERE c.ref = ";
    watch("work_source_add", "INSERT ON main.sources", changed + "NEW.ref");
    watch("work_source_edit", "UPDATE OF kind ON main.sources WHEN OLD.kind <> NEW.kind", changed + "NEW.ref");
    watch("work_source_drop", "DELETE ON main.sources", changed + "OLD.ref");
  }

  const version = db.query("PRAGMA main.data_version");
  const current = db.query("SELECT next_id FROM work_tags WHERE tag = ? AND version = ?");
  const tracked = db.query(`INSERT OR REPLACE INTO work_tags
    VALUES (?, ?, (SELECT count(*) FROM chunks), (SELECT min(id) FROM chunks))`);
  const cursor = db.query("UPDATE work_tags SET next_id = ? WHERE tag = ?");
  const boundary = db.query("SELECT id FROM chunks WHERE id >= ? ORDER BY id LIMIT 1 OFFSET ?");
  const dirty = "SELECT chunk_id FROM work_dirty WHERE tag = ?";
  const remove = db.query(`DELETE FROM work_due WHERE tag = ? AND chunk_id IN (${dirty})`);
  const clean = db.query("DELETE FROM work_dirty WHERE tag = ?");
  const excluded = keywordOnlyKinds.length
    ? "EXISTS (SELECT 1 FROM sources s WHERE s.ref = c.ref AND s.kind IN (SELECT value FROM json_each(?)))" : "0";
  const kinds = keywordOnlyKinds.length ? [JSON.stringify(keywordOnlyKinds)] : [];
  const scan = (subset: string) => db.query(`
    INSERT INTO work_due
    SELECT ?, id, excluded, need_vector, need_point, need_upload FROM (
      SELECT c.id, ${excluded} AS excluded, v.text_hash IS NULL AS need_vector,
             p.chunk_id IS NULL AS need_point, p.uploaded_at IS NULL AS need_upload
        FROM chunks c
        LEFT JOIN vectors v INDEXED BY vectors_tag_hash ON v.tag = ? AND v.text_hash = c.text_hash
        LEFT JOIN points p ON p.tag = ? AND p.chunk_id = c.id
        ${subset}
    ) WHERE excluded OR need_vector OR need_upload`);
  const initial = scan("WHERE c.id >= ?");
  const slice = scan("WHERE c.id >= ? AND c.id < ?");
  const delta = scan(`WHERE c.id IN (${dirty})`);

  /** Refresh and consume in the same transaction. The return value also exposes the amount
   *  of work for deterministic tests without relying on wall-clock timings. */
  function refresh(tag: string, limit?: number): number | "rebuilt" | "more" {
    const v = (version.get() as { data_version: number }).data_version;
    let row = current.get(tag, v) as { next_id: number | null } | null;
    const rebuild = !row || row.next_id !== null;
    if (!row) {
      db.query("DELETE FROM work_due WHERE tag = ?").run(tag);
      clean.run(tag);
      tracked.run(tag, v);
      row = current.get(tag, v) as { next_id: number | null };
    }
    if (row.next_id !== null) {
      const end = limit ? (boundary.get(row.next_id, limit) as { id: number } | null)?.id : undefined;
      if (end !== undefined) {
        slice.run(tag, ...kinds, tag, tag, row.next_id, end);
        cursor.run(end, tag);
        return "more";
      }
      initial.run(tag, ...kinds, tag, tag, row.next_id);
      cursor.run(null, tag);
    }
    // Include edits to earlier slices that arrived while the event loop was running.
    remove.run(tag, tag);
    delta.run(tag, ...kinds, tag, tag, tag);
    const changed = clean.run(tag).changes;
    return rebuild ? "rebuilt" : changed;
  }

  const prepareSlice = db.transaction((tag: string, limit: number) => refresh(tag, limit));
  return {
    refresh,
    async prepare(tag: string, rows: number, yieldNow: () => Promise<void> = () => new Promise(resolve => setImmediate(resolve))) {
      const start = (version.get() as { data_version: number }).data_version;
      while (prepareSlice(tag, Math.max(1, Math.floor(rows))) === "more") {
        await yieldNow();
        // A competing writer cannot keep this loop alive. A synchronous read will check
        // the new version and finish any remaining work before exposing a result.
        if ((version.get() as { data_version: number }).data_version !== start) return;
      }
    },
    close() {
      for (const stmt of [version, current, tracked, cursor, boundary, remove, clean, initial, slice, delta]) stmt.finalize();
    },
    forget(tag: string) {
      db.query("DELETE FROM work_tags WHERE tag = ?").run(tag);
      db.query("DELETE FROM work_due WHERE tag = ?").run(tag);
      clean.run(tag);
    },
  };
}

/** Open (or create) `history.db` at `path`, migrated to the newest version and set to mode 0600. A file that
 *  is not a database, or cannot be read, throws a `HistoryStoreError`. */
export function openHistoryStore(path: string, opts: Partial<StoreCfg> & { busyTimeoutMs?: number; noMigrate?: boolean } = {}): HistoryStore {
  const lockStaleMs = opts.lockStaleMs ?? STORE_DEFAULTS.lockStaleMs;
  const priorityJson = JSON.stringify(opts.embedPriority ?? STORE_DEFAULTS.embedPriority);
  const keywordOnly = opts.keywordOnlyKinds ?? STORE_DEFAULTS.keywordOnlyKinds;
  const onDisk = path !== ":memory:" && path !== "";
  let db: Database;
  try {
    if (onDisk && !opts.noMigrate) {
      mkdirSync(dirname(path), { recursive: true });
      // Made 0600 before SQLite opens it, so the -wal and -shm files it creates take the same mode.
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
      chmodSync(path, 0o600);
    }
    const current = opts.noMigrate
      ? { version: Math.max(...HISTORY_MIGRATIONS.map(m => m.version)), label: "history" } : undefined;
    db = openSqlite(path, { busyTimeoutMs: opts.busyTimeoutMs, current });
  } catch (err) {
    throw storeError(path, err);
  }
  try {
    if (!opts.noMigrate) migrate(db, { path, migrations: HISTORY_MIGRATIONS, label: "history" });
  } catch (err) {
    db.close();
    throw storeError(path, err);
  }

  const work = createHistoryWorkIndex(db, keywordOnly);
  // Bun's run().changes includes writes by the temporary triggers. SQLite changes()
  // counts only the rows of the statement whose result the caller requested.
  const affected = () => (db.query("SELECT changes() AS n").get() as { n: number }).n;
  const q = {
    source: db.query(`SELECT * FROM sources WHERE ref = ?`),
    upsertSource: db.query(
      `INSERT INTO sources (ref, kind, project, at, title, hash, meta, gone_at, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(ref) DO UPDATE SET kind = excluded.kind, project = excluded.project, at = excluded.at, title = excluded.title,
         hash = excluded.hash, meta = excluded.meta, gone_at = NULL, indexed_at = excluded.indexed_at`,
    ),
    chunksOf: db.query(`SELECT id, ref, seq, text, text_hash, flags FROM chunks WHERE ref = ? ORDER BY seq`),
    insertChunk: db.query(`INSERT INTO chunks (ref, seq, text, text_hash, flags) VALUES (?, ?, ?, ?, ?)`),
    updateChunk: db.query(`UPDATE chunks SET text = ?, text_hash = ?, flags = ? WHERE id = ?`),
    updateFlags: db.query(`UPDATE chunks SET flags = ? WHERE id = ?`),
    deleteChunk: db.query(`DELETE FROM chunks WHERE id = ?`),
    insertFts: db.query(`INSERT INTO chunks_fts (rowid, body, stems) VALUES (?, ?, ?)`),
    deleteFts: db.query(`DELETE FROM chunks_fts WHERE rowid = ?`),
    pointsOfChunk: db.query(`SELECT point_id FROM points WHERE chunk_id = ?`),
    deletePointsOfChunk: db.query(`DELETE FROM points WHERE chunk_id = ?`),
    unmarkChunk: db.query(`UPDATE points SET uploaded_at = NULL WHERE chunk_id = ?`),
    unmarkRef: db.query(`UPDATE points SET uploaded_at = NULL WHERE chunk_id IN (SELECT id FROM chunks WHERE ref = ?)`),
    unqueueDelete: db.query(`DELETE FROM pending_deletes WHERE point_id = ?`),
    queueDelete: db.query(`INSERT OR IGNORE INTO pending_deletes (point_id, at) VALUES (?, ?)`),
    tombstone: db.query(`SELECT 1 FROM tombstones WHERE ref = ?`),
    getState: db.query(`SELECT value FROM state WHERE key = ?`),
    setState: db.query(`INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  };

  const ftsRow = (id: number, text: string): void => {
    q.insertFts.run(id, normalize(text), arabicStems(text));
  };

  /** Delete one chunk with its FTS row and points; returns the point ids (queued for Qdrant). */
  const dropChunk = (id: number, at: number): string[] => {
    const pts = (q.pointsOfChunk.all(id) as Array<{ point_id: string }>).map((r) => r.point_id);
    for (const p of pts) q.queueDelete.run(p, at);
    q.deletePointsOfChunk.run(id);
    q.deleteFts.run(id);
    q.deleteChunk.run(id);
    return pts;
  };

  const mapChunk = (r: { id: number; ref: string; seq: number; text: string; text_hash: string; flags: number }): ChunkRow => ({
    id: r.id, ref: r.ref, seq: r.seq, text: r.text, textHash: r.text_hash, flags: r.flags,
  });

  const mapSource = (r: SourceDbRow): SourceRow => ({
    ref: r.ref, kind: r.kind, ...(r.project !== null ? { project: r.project } : {}), at: r.at, title: r.title, hash: r.hash,
    meta: JSON.parse(r.meta) as SourceMeta, ...(r.gone_at !== null ? { goneAt: r.gone_at } : {}), indexedAt: r.indexed_at,
  });

  const lockHolder = (): { pid: number; at: number } | undefined => {
    const v = (q.getState.get(LOCK_KEY) as { value: string } | null)?.value;
    if (!v) return undefined;
    try {
      const l = JSON.parse(v) as { pid?: unknown; at?: unknown };
      return typeof l.pid === "number" && typeof l.at === "number" ? { pid: l.pid, at: l.at } : undefined;
    } catch {
      return undefined; // an unreadable lock row is no lock
    }
  };

  return {
    path,
    transaction: (fn) => db.transaction(fn)(),
    prepareWork: work.prepare,

    getSource(ref) {
      const r = q.source.get(ref) as SourceDbRow | null;
      return r ? mapSource(r) : undefined;
    },

    scanSources(afterRef, limit) {
      const rows = db.query(`SELECT * FROM sources WHERE (? IS NULL OR ref > ?) ORDER BY ref LIMIT ?`).all(afterRef ?? null, afterRef ?? null, limit);
      return (rows as SourceDbRow[]).map(mapSource);
    },

    setCommits(ref, commits) {
      db.query(`UPDATE sources SET meta = json_set(meta, '$.commits', json(?)) WHERE ref = ?`).run(JSON.stringify(commits), ref);
    },

    putSource(src, chunks, now) {
      const result: PutResult = { tombstoned: false, added: 0, changed: 0, unchanged: 0, deleted: 0, removedPoints: [] };
      db.transaction(() => {
        if (q.tombstone.get(src.ref)) {
          result.tombstoned = true;
          return;
        }
        const before = q.source.get(src.ref) as SourceDbRow | null;
        // The payload carries kind, project and at: when one changes, the kept points are sent again.
        if (before && (before.kind !== src.kind || before.project !== (src.project ?? null) || before.at !== src.at)) q.unmarkRef.run(src.ref);
        q.upsertSource.run(src.ref, src.kind, src.project ?? null, src.at, src.title, src.hash, JSON.stringify(src.meta), now);
        const old = new Map((q.chunksOf.all(src.ref) as Parameters<typeof mapChunk>[0][]).map((r) => [r.seq, mapChunk(r)]));
        chunks.forEach((c, seq) => {
          const textHash = hashText(c.text);
          const flags = c.flags ?? 0;
          const prev = old.get(seq);
          if (!prev) {
            const id = Number(q.insertChunk.run(src.ref, seq, c.text, textHash, flags).lastInsertRowid);
            ftsRow(id, c.text);
            result.added++;
          } else if (prev.textHash === textHash) {
            if (prev.flags !== flags) q.updateFlags.run(flags, prev.id);
            result.unchanged++;
          } else {
            q.updateChunk.run(c.text, textHash, flags, prev.id);
            q.deleteFts.run(prev.id);
            ftsRow(prev.id, c.text);
            q.unmarkChunk.run(prev.id); // same point id, sent again once the new text has a vector
            result.changed++;
          }
        });
        for (const [seq, prev] of old) {
          if (seq < chunks.length) continue;
          result.removedPoints.push(...dropChunk(prev.id, now));
          result.deleted++;
        }
      })();
      return result;
    },

    removeSource(ref, at) {
      return db.transaction(() => {
        const rows = (q.chunksOf.all(ref) as Parameters<typeof mapChunk>[0][]).map(mapChunk);
        const points: string[] = [];
        for (const c of rows) points.push(...dropChunk(c.id, at));
        let vectors = 0;
        const hashes = [...new Set(rows.map((c) => c.textHash))];
        if (hashes.length) {
          db.query(`DELETE FROM vectors WHERE text_hash IN (${inList(hashes.length)}) AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.text_hash = vectors.text_hash)`)
            .run(...hashes);
          vectors = affected();
        }
        db.query(`DELETE FROM source_paths WHERE ref = ?`).run(ref);
        db.query(`DELETE FROM sources WHERE ref = ?`).run(ref);
        return { chunks: rows.length, points, vectors };
      })();
    },

    markGone(refs, at) {
      if (!refs.length) return 0;
      return db.transaction(() => {
        const stmt = db.query(`UPDATE sources SET gone_at = ? WHERE ref = ? AND gone_at IS NULL`);
        return refs.reduce((n, ref) => n + stmt.run(at, ref).changes, 0);
      })();
    },

    chunksOf(ref) {
      return (q.chunksOf.all(ref) as Parameters<typeof mapChunk>[0][]).map(mapChunk);
    },

    scanChunks(afterId, limit) {
      const rows = db.query(`SELECT id, ref, seq, text, text_hash, flags FROM chunks WHERE id > ? ORDER BY id LIMIT ?`).all(afterId, limit);
      return (rows as Parameters<typeof mapChunk>[0][]).map(mapChunk);
    },

    chunkById(id) {
      const r = db.query(`SELECT id, ref, seq, text, text_hash, flags FROM chunks WHERE id = ?`).get(id) as Parameters<typeof mapChunk>[0] | null;
      return r ? mapChunk(r) : undefined;
    },

    listRefs(kinds, afterRef, limit) {
      if (!kinds.length) return [];
      return (
        db
          .query(
            `SELECT ref FROM sources WHERE kind IN (SELECT value FROM json_each(?)) AND gone_at IS NULL AND (? IS NULL OR ref > ?)
             ORDER BY ref LIMIT ?`,
          )
          .all(JSON.stringify(kinds), afterRef ?? null, afterRef ?? null, limit) as Array<{ ref: string }>
      ).map((r) => r.ref);
    },

    countSources(kind, project) {
      return (db.query(`SELECT COUNT(*) AS n FROM sources WHERE kind = ? AND project = ? AND gone_at IS NULL`).get(kind, project) as { n: number }).n;
    },

    refsWithPrefix(prefix, limit) {
      if (!prefix) return [];
      // A range on the primary key: every ref that starts with `prefix` sorts between it and prefix + U+FFFF.
      return (db.query(`SELECT ref FROM sources WHERE ref >= ? AND ref < ? ORDER BY ref LIMIT ?`).all(prefix, `${prefix}￿`, limit) as Array<{ ref: string }>).map((r) => r.ref);
    },

    refsByMeta(field, value, limit) {
      const path = { todo: "$.todo", order: "$.order", thread: "$.thread", adr: "$.adr" }[field];
      return (
        db.query(`SELECT ref FROM sources WHERE json_extract(meta, ?) = ? ORDER BY at DESC, ref LIMIT ?`).all(path, value, limit) as Array<{ ref: string }>
      ).map((r) => r.ref);
    },

    chunksByPointIds(pointIds) {
      if (!pointIds.length) return [];
      const rows = db
        .query(
          `SELECT p.point_id AS pointId, c.id AS chunkId, c.ref AS ref, c.text_hash AS textHash
           FROM points p JOIN chunks c ON c.id = p.chunk_id WHERE p.point_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(pointIds)) as Array<{ pointId: string; chunkId: number; ref: string; textHash: string }>;
      const byId = new Map(rows.map((r) => [r.pointId, r]));
      return pointIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    },

    unknownPointIds(pointIds) {
      if (!pointIds.length) return [];
      const known = new Set(
        (db.query(`SELECT point_id FROM points WHERE point_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(pointIds)) as Array<{ point_id: string }>).map((r) => r.point_id),
      );
      return pointIds.filter((id) => !known.has(id));
    },

    searchWords(match, filter, limit) {
      const parts: string[] = [];
      if (match.body) parts.push(`body : (${match.body})`);
      if (match.stems) parts.push(`stems : (${match.stems})`);
      if (!parts.length) return [];
      const kinds = filter.kinds?.length ? JSON.stringify(filter.kinds) : null;
      return db
        .query(
          `SELECT c.id AS chunkId, c.ref AS ref, c.seq AS seq, bm25(chunks_fts, ?, ?) AS rank
           FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN sources s ON s.ref = c.ref
           WHERE chunks_fts MATCH ?
             AND (? IS NULL OR s.project = ?)
             AND (? IS NULL OR s.at >= ?)
             AND (? IS NULL OR s.at <= ?)
             AND (? IS NULL OR s.kind IN (SELECT value FROM json_each(?)))
           ORDER BY rank LIMIT ?`,
        )
        .all(
          BM25_WEIGHTS[0], BM25_WEIGHTS[1], parts.join(" OR "),
          filter.project ?? null, filter.project ?? null,
          filter.since ?? null, filter.since ?? null,
          filter.until ?? null, filter.until ?? null,
          kinds, kinds, limit,
        ) as WordHit[];
    },

    textsWithoutVector(tag, limit) {
      // Best rank first: the lowest index of the source's kind in the priority list (an unlisted kind ranks last),
      // then chunk id. A text shared by several chunks takes the best rank among its embeddable chunks.
      return db.transaction(() => {
        work.refresh(tag);
        return db.query(
          `SELECT c.text_hash AS textHash, MIN(c.text) AS text
           FROM work_due w JOIN chunks c ON c.id = w.chunk_id LEFT JOIN sources s ON s.ref = c.ref
           WHERE w.tag = ? AND NOT w.excluded AND w.need_vector
           GROUP BY c.text_hash
           ORDER BY MIN(COALESCE((SELECT p.key FROM json_each(?) p WHERE p.value = s.kind), 1000000)), MIN(c.id) LIMIT ?`,
        ).all(tag, priorityJson, limit) as Array<{ textHash: string; text: string }>;
      })();
    },

    countWithoutVector(tag) {
      return db.transaction(() => {
        work.refresh(tag);
        return (db.query(`SELECT count(DISTINCT c.text_hash) AS n FROM work_due w JOIN chunks c ON c.id = w.chunk_id
                          WHERE w.tag = ? AND NOT w.excluded AND w.need_vector`).get(tag) as { n: number }).n;
      })();
    },

    countToUpload(tag) {
      return (db.query(`SELECT count(*) AS n FROM points WHERE tag = ? AND uploaded_at IS NULL`).get(tag) as { n: number }).n;
    },

    putVectors(tag, rows) {
      const stmt = db.query(`INSERT OR REPLACE INTO vectors (text_hash, tag, vec) VALUES (?, ?, ?)`);
      db.transaction(() => {
        for (const r of rows) stmt.run(r.textHash, tag, toBlob(r.vec));
      })();
    },

    getVector(textHash, tag) {
      const r = db.query(`SELECT vec FROM vectors WHERE text_hash = ? AND tag = ?`).get(textHash, tag) as { vec: Uint8Array } | null;
      return r ? fromBlob(r.vec) : undefined;
    },

    addMissingPoints(tag, limit) {
      return db.transaction(() => {
        work.refresh(tag);
        const ids = db
          .query(
            `SELECT c.id, c.ref, c.seq FROM work_due w JOIN chunks c ON c.id = w.chunk_id
             WHERE w.tag = ? AND NOT w.excluded AND NOT w.need_vector AND w.need_point ORDER BY w.chunk_id LIMIT ?`,
          )
          .all(tag, limit) as Array<{ id: number; ref: string; seq: number }>;
        const ins = db.query(`INSERT INTO points (chunk_id, tag, point_id, uploaded_at) VALUES (?, ?, ?, NULL)`);
        for (const c of ids) {
          const pointId = pointIdOf(tag, c.ref, c.seq);
          // The same id may wait in the delete queue (the seq was dropped before): the new upsert wins.
          q.unqueueDelete.run(pointId);
          ins.run(c.id, tag, pointId);
        }
        return ids.length;
      })();
    },

    rederivePointIds(limit, at) {
      return db.transaction(() => {
        const after = Number((q.getState.get(REDERIVE_KEY) as { value: string } | null)?.value ?? "0");
        const rows = db
          .query(
            `SELECT p.rowid AS rid, p.point_id, p.tag, c.ref, c.seq FROM points p JOIN chunks c ON c.id = p.chunk_id
             WHERE p.rowid > ? ORDER BY p.rowid LIMIT ?`,
          )
          .all(after, limit) as Array<{ rid: number; point_id: string; tag: string; ref: string; seq: number }>;
        const set = db.query(`UPDATE points SET point_id = ?, uploaded_at = NULL WHERE rowid = ?`);
        let changed = 0;
        for (const r of rows) {
          const id = pointIdOf(r.tag, r.ref, r.seq);
          if (id === r.point_id) continue;
          q.queueDelete.run(r.point_id, at);
          q.unqueueDelete.run(id);
          set.run(id, r.rid);
          changed++;
        }
        if (rows.length) q.setState.run(REDERIVE_KEY, String(rows.at(-1)!.rid));
        return { checked: rows.length, changed };
      })();
    },

    uploadedPoints(tag, afterChunkId, limit) {
      return db
        .query(`SELECT point_id AS pointId, chunk_id AS chunkId FROM points WHERE tag = ? AND uploaded_at IS NOT NULL AND chunk_id > ? ORDER BY chunk_id LIMIT ?`)
        .all(tag, afterChunkId, limit) as Array<{ pointId: string; chunkId: number }>;
    },

    unmarkPoints(pointIds) {
      const stmt = db.query(`UPDATE points SET uploaded_at = NULL WHERE point_id = ?`);
      db.transaction(() => {
        for (const id of pointIds) stmt.run(id);
      })();
    },

    pointsToUpload(tag, limit, afterChunk = 0) {
      const rows = db
        .query(
          `SELECT p.point_id, p.chunk_id, v.vec, s.kind, s.project, s.at
           FROM points p JOIN chunks c ON c.id = p.chunk_id JOIN sources s ON s.ref = c.ref
             JOIN vectors v ON v.text_hash = c.text_hash AND v.tag = p.tag
           WHERE p.tag = ? AND p.uploaded_at IS NULL AND p.chunk_id > ? ORDER BY p.chunk_id LIMIT ?`,
        )
        .all(tag, afterChunk, limit) as Array<{ point_id: string; chunk_id: number; vec: Uint8Array; kind: HistoryKind; project: string | null; at: number }>;
      return rows.map((r) => ({
        pointId: r.point_id, chunkId: r.chunk_id, vector: fromBlob(r.vec), kind: r.kind,
        ...(r.project !== null ? { project: r.project } : {}), at: r.at,
      }));
    },

    markUploaded(pointIds, at) {
      const stmt = db.query(`UPDATE points SET uploaded_at = ? WHERE point_id = ?`);
      db.transaction(() => {
        for (const id of pointIds) stmt.run(at, id);
      })();
    },

    clearUploadMarks(tag) {
      db.query(`UPDATE points SET uploaded_at = NULL WHERE tag = ? AND uploaded_at IS NOT NULL`).run(tag);
      return affected();
    },

    pointIdsOfTag(tag) {
      return (db.query(`SELECT point_id FROM points WHERE tag = ? ORDER BY chunk_id`).all(tag) as Array<{ point_id: string }>).map((r) => r.point_id);
    },

    countUploaded(tag) {
      return (db.query(`SELECT count(*) AS n FROM points WHERE tag = ? AND uploaded_at IS NOT NULL`).get(tag) as { n: number }).n;
    },

    dropTag(tag) {
      return db.transaction(() => {
        work.forget(tag);
        const points = (db.query(`SELECT point_id FROM points WHERE tag = ? ORDER BY chunk_id`).all(tag) as Array<{ point_id: string }>).map((r) => r.point_id);
        db.query(`DELETE FROM points WHERE tag = ?`).run(tag);
        db.query(`DELETE FROM vectors WHERE tag = ?`).run(tag);
        return { points, vectors: affected() };
      })();
    },

    coverage(tag) {
      return db.transaction(() => {
        work.refresh(tag);
        const total = (db.query("SELECT total FROM work_tags WHERE tag = ?").get(tag) as { total: number }).total;
        const counts = db.query(`SELECT count(*) FILTER (WHERE excluded) AS excluded,
          count(*) FILTER (WHERE NOT excluded AND need_upload) AS missing FROM work_due WHERE tag = ?`)
          .get(tag) as { excluded: number; missing: number };
        const chunks = total - counts.excluded;
        const uploaded = chunks - counts.missing;
        return { chunks, uploaded, ratio: chunks === 0 ? 1 : uploaded / chunks };
      })();
    },

    queueDeletes(pointIds, at) {
      db.transaction(() => {
        for (const id of pointIds) q.queueDelete.run(id, at);
      })();
    },

    pendingDeletes(limit) {
      return (db.query(`SELECT point_id FROM pending_deletes ORDER BY at, rowid LIMIT ?`).all(limit) as Array<{ point_id: string }>).map((r) => r.point_id);
    },

    clearPendingDeletes(pointIds) {
      const stmt = db.query(`DELETE FROM pending_deletes WHERE point_id = ?`);
      db.transaction(() => {
        for (const id of pointIds) stmt.run(id);
      })();
    },

    countPendingDeletes() {
      return (db.query(`SELECT count(*) AS n FROM pending_deletes`).get() as { n: number }).n;
    },

    addRemembered(r) {
      const textHash = hashText(r.text.trim());
      return db.transaction(() => {
        const dup = db.query(`SELECT id FROM remembered WHERE text_hash = ? AND project IS ?`).get(textHash, r.project ?? null) as { id: number } | null;
        if (dup) return { id: dup.id, duplicate: true };
        const id = Number(
          db
            .query(`INSERT INTO remembered (text, project, by, cause, at, text_hash) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(r.text, r.project ?? null, r.by, r.cause ?? null, r.at, textHash).lastInsertRowid,
        );
        return { id, duplicate: false };
      })();
    },

    getRemembered(id) {
      const r = db.query(`SELECT id, text, project, by, cause, at FROM remembered WHERE id = ?`).get(id) as
        | { id: number; text: string; project: string | null; by: string; cause: string | null; at: number }
        | null;
      if (!r) return undefined;
      return { id: r.id, text: r.text, ...(r.project !== null ? { project: r.project } : {}), by: r.by, ...(r.cause !== null ? { cause: r.cause } : {}), at: r.at };
    },

    deleteRemembered(id) {
      return db.query(`DELETE FROM remembered WHERE id = ?`).run(id).changes > 0;
    },

    addTombstone(ref, reason, at) {
      db.query(`INSERT INTO tombstones (ref, reason, at) VALUES (?, ?, ?) ON CONFLICT(ref) DO UPDATE SET reason = excluded.reason, at = excluded.at`).run(ref, reason, at);
    },

    tombstoned(refs) {
      if (!refs.length) return new Set();
      const rows = db.query(`SELECT ref FROM tombstones WHERE ref IN (SELECT value FROM json_each(?))`).all(JSON.stringify(refs)) as Array<{ ref: string }>;
      return new Set(rows.map((r) => r.ref));
    },

    countParagraphs(hashes) {
      const stmt = db.query(`INSERT INTO boilerplate (hash, rows) VALUES (?, 1) ON CONFLICT(hash) DO UPDATE SET rows = rows + 1`);
      db.transaction(() => {
        for (const h of new Set(hashes)) stmt.run(h);
      })();
    },

    startParagraphCount() {
      db.query(`DELETE FROM boilerplate_next`).run();
    },

    stageParagraphs(hashes) {
      const stmt = db.query(`INSERT INTO boilerplate_next (hash, rows) VALUES (?, 1) ON CONFLICT(hash) DO UPDATE SET rows = rows + 1`);
      db.transaction(() => {
        for (const h of new Set(hashes)) stmt.run(h);
      })();
    },

    publishParagraphCount() {
      db.transaction(() => {
        db.query(`DELETE FROM boilerplate`).run();
        db.query(`INSERT INTO boilerplate (hash, rows) SELECT hash, rows FROM boilerplate_next`).run();
        db.query(`DELETE FROM boilerplate_next`).run();
      })();
    },

    boilerplate(minRows) {
      return new Set((db.query(`SELECT hash FROM boilerplate WHERE rows >= ?`).all(minRows) as Array<{ hash: string }>).map((r) => r.hash));
    },

    getState(key) {
      return (q.getState.get(key) as { value: string } | null)?.value;
    },

    setState(key, value) {
      q.setState.run(key, value);
    },

    takeLock(pid, now) {
      // IMMEDIATE: two processes never both read "free" and both write.
      return db.transaction((): LockResult => {
        const held = lockHolder();
        if (held && held.pid !== pid && now - held.at < lockStaleMs) return { ok: false, pid: held.pid, at: held.at };
        q.setState.run(LOCK_KEY, JSON.stringify({ pid, at: now }));
        return { ok: true };
      }).immediate();
    },

    lockHolder,

    releaseLock(pid) {
      if (lockHolder()?.pid === pid) db.query(`DELETE FROM state WHERE key = ?`).run(LOCK_KEY);
    },

    repoHead(project) {
      const r = db.query(`SELECT * FROM repo_heads WHERE project = ?`).get(project) as RepoHeadDbRow | null;
      return r ? mapHead(r) : undefined;
    },

    repoHeads() {
      return (db.query(`SELECT * FROM repo_heads ORDER BY project`).all() as RepoHeadDbRow[]).map(mapHead);
    },

    putRepoHead(h) {
      db.query(
        `INSERT INTO repo_heads (project, folder, tips, files_head, scanned_at, ok_at, fails) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET folder = excluded.folder, tips = excluded.tips, files_head = excluded.files_head,
           scanned_at = excluded.scanned_at, ok_at = excluded.ok_at, fails = excluded.fails`,
      ).run(h.project, h.folder, JSON.stringify(h.tips), h.filesHead ?? null, h.scannedAt ?? null, h.okAt ?? null, h.fails);
    },

    repoWalk(project, limit) {
      return (db.query(`SELECT sha FROM repo_walk WHERE project = ? ORDER BY sha LIMIT ?`).all(project, limit) as Array<{ sha: string }>).map((r) => r.sha);
    },

    repoWalkCount(project) {
      const r = (project === undefined
        ? db.query(`SELECT COUNT(*) AS n FROM repo_walk`).get()
        : db.query(`SELECT COUNT(*) AS n FROM repo_walk WHERE project = ?`).get(project)) as { n: number };
      return r.n;
    },

    addRepoWalk(project, shas) {
      const stmt = db.query(`INSERT OR IGNORE INTO repo_walk (project, sha) VALUES (?, ?)`);
      for (const sha of shas) stmt.run(project, sha);
    },

    dropRepoWalk(project, shas) {
      const stmt = db.query(`DELETE FROM repo_walk WHERE project = ? AND sha = ?`);
      for (const sha of shas) stmt.run(project, sha);
    },

    repoFiles(project) {
      return (db.query(`SELECT * FROM repo_files WHERE project = ? ORDER BY path`).all(project) as Array<{ project: string; path: string; kind: RepoFileRow["kind"]; sig: string; refs: string; seen_at: number }>)
        .map((r) => ({ project: r.project, path: r.path, kind: r.kind, sig: r.sig, refs: JSON.parse(r.refs) as string[], seenAt: r.seen_at }));
    },

    putRepoFile(f) {
      db.query(
        `INSERT INTO repo_files (project, path, kind, sig, refs, seen_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project, path) DO UPDATE SET kind = excluded.kind, sig = excluded.sig, refs = excluded.refs, seen_at = excluded.seen_at`,
      ).run(f.project, f.path, f.kind, f.sig, JSON.stringify(f.refs), f.seenAt);
    },

    dropRepoFile(project, path) {
      db.query(`DELETE FROM repo_files WHERE project = ? AND path = ?`).run(project, path);
    },

    resetRepoFileSigs(project) {
      db.query(`UPDATE repo_files SET sig = '' WHERE project = ?`).run(project);
    },

    setSourcePaths(ref, refs) {
      const keep = new Set<string>();
      const ins = db.query(`INSERT OR IGNORE INTO source_paths (ref, project, path, line_from, line_to) VALUES (?, ?, ?, ?, ?)`);
      for (const r of refs) {
        ins.run(ref, r.project, r.path, r.from, r.to);
        keep.add(`${r.path}\0${r.from}\0${r.to}`);
      }
      const have = db.query(`SELECT path, line_from, line_to FROM source_paths WHERE ref = ?`).all(ref) as Array<{ path: string; line_from: number; line_to: number }>;
      const del = db.query(`DELETE FROM source_paths WHERE ref = ? AND path = ? AND line_from = ? AND line_to = ?`);
      for (const h of have) if (!keep.has(`${h.path}\0${h.line_from}\0${h.line_to}`)) del.run(ref, h.path, h.line_from, h.line_to);
    },

    sourcePathsOf(refs) {
      const out: SourcePathRow[] = [];
      for (let i = 0; i < refs.length; i += 500) {
        const part = refs.slice(i, i + 500);
        out.push(...(db.query(`SELECT * FROM source_paths WHERE ref IN (${inList(part.length)}) ORDER BY ref, path, line_from, line_to`).all(...part) as PathDbRow[]).map(mapPath));
      }
      return out;
    },

    pendingSourcePaths(limit, skipProjects = []) {
      const skip = skipProjects.length ? ` AND project NOT IN (${inList(skipProjects.length)})` : "";
      return (db
        .query(`SELECT * FROM source_paths WHERE state = 'pending' AND project IN (SELECT project FROM repo_heads)${skip} ORDER BY project, ref, path, line_from, line_to LIMIT ?`)
        .all(...skipProjects, limit) as PathDbRow[]).map(mapPath);
    },

    countPendingSourcePaths() {
      return (db.query(`SELECT COUNT(*) AS n FROM source_paths WHERE state = 'pending' AND project IN (SELECT project FROM repo_heads)`).get() as { n: number }).n;
    },

    resolveSourcePath(row, x) {
      db.query(
        `UPDATE source_paths SET state = ?, anchor = COALESCE(?, anchor), anchor_hash = COALESCE(?, anchor_hash), now_path = ?, now_from = ?, now_to = ?,
           checked_head = ?, checked_at = ? WHERE ref = ? AND path = ? AND line_from = ? AND line_to = ?`,
      ).run(x.state, x.anchor ?? null, x.anchorHash ?? null, x.nowPath ?? null, x.nowFrom ?? null, x.nowTo ?? null, x.checkedHead, x.checkedAt, row.ref, row.path, row.from, row.to);
    },

    dropSourcePath(row) {
      db.query(`DELETE FROM source_paths WHERE ref = ? AND path = ? AND line_from = ? AND line_to = ?`).run(row.ref, row.path, row.from, row.to);
    },

    touchSourcePaths(project, changes) {
      return db.transaction(() => {
        let n = 0;
        const stmt = db.query(
          `UPDATE source_paths SET state = 'pending', now_path = COALESCE(?, now_path) WHERE project = ? AND (path = ? OR now_path = ?)`,
        );
        for (const c of changes) n += stmt.run(c.newPath ?? null, project, c.path, c.path).changes;
        return n;
      })();
    },

    close() {
      // Prepared statements beyond Bun's connection cache can survive close_v2.
      // Release all retained statements, including the read used to check availability.
      work.close();
      for (const stmt of Object.values(q)) stmt.finalize();
      db.close();
    },
  };
}
