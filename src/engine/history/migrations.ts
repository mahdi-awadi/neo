// The `history.db` schema (ADR-0067, spec "Data"). Numbered like the ledger's and run by the same
// `migrate()` (with its `.bak-v<N>` copy): a change is a new entry here, never an edit to an old one.
import type { Database } from "bun:sqlite";
import type { Migration } from "../ledger-migrations";

function base(db: Database): void {
  // One row per indexed source (a todo, an order, a result, a plan, …). `meta` is JSON: todo, order,
  // thread, path, commits, fileMissing, cut. `gone_at`: the ledger no longer has the row (archived).
  db.run(
    `CREATE TABLE sources (
       ref TEXT PRIMARY KEY, kind TEXT NOT NULL, project TEXT, at INTEGER NOT NULL,
       title TEXT NOT NULL, hash TEXT NOT NULL, meta TEXT NOT NULL,
       gone_at INTEGER, indexed_at INTEGER NOT NULL
     )`,
  );
  // The original chunk text (display only); its normalized copy and Arabic stems live in chunks_fts.
  db.run(
    `CREATE TABLE chunks (
       id INTEGER PRIMARY KEY, ref TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
       text_hash TEXT NOT NULL, flags INTEGER NOT NULL DEFAULT 0, UNIQUE (ref, seq)
     )`,
  );
  // rowid = chunks.id. Contentless with delete support: the text is stored once, in chunks.
  db.run(
    `CREATE VIRTUAL TABLE chunks_fts USING fts5(body, stems, content='', contentless_delete=1,
       tokenize='porter unicode61 remove_diacritics 2')`,
  );
  // float32, one per text and model tag: the same text under two refs is embedded once.
  db.run(
    `CREATE TABLE vectors (
       text_hash TEXT NOT NULL, tag TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (text_hash, tag)
     ) WITHOUT ROWID`,
  );
  // One Qdrant point per chunk and tag; `uploaded_at` NULL = still to send.
  db.run(
    `CREATE TABLE points (
       chunk_id INTEGER NOT NULL, tag TEXT NOT NULL, point_id TEXT NOT NULL UNIQUE,
       uploaded_at INTEGER, PRIMARY KEY (chunk_id, tag)
     )`,
  );
  db.run(`CREATE TABLE pending_deletes (point_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
  db.run(
    `CREATE TABLE remembered (
       id INTEGER PRIMARY KEY, text TEXT NOT NULL, project TEXT, by TEXT NOT NULL,
       cause TEXT, at INTEGER NOT NULL, text_hash TEXT NOT NULL
     )`,
  );
  db.run(`CREATE TABLE tombstones (ref TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)`);
  db.run(`CREATE TABLE boilerplate (hash TEXT PRIMARY KEY, rows INTEGER NOT NULL)`);
  // The feed cursor, the reconcile position, the active tag, the writer lock.
  db.run(`CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.run(`CREATE INDEX sources_kind_at ON sources (kind, at)`);
  db.run(`CREATE INDEX sources_project_at ON sources (project, at)`);
  db.run(`CREATE INDEX chunks_text_hash ON chunks (text_hash)`);
  db.run(`CREATE INDEX points_tag_uploaded ON points (tag, uploaded_at)`);
  // The duplicate check of `remember` (not in the spec's list; it keeps that check off a table scan).
  db.run(`CREATE INDEX remembered_hash ON remembered (text_hash, project)`);
}

function boilerplateRecount(db: Database): void {
  // The paragraph counts of a reconcile in progress; they replace `boilerplate` when the count ends, so a
  // recount (weekly, or a first count restarted) never adds to the old counts and never shows half of them.
  db.run(`CREATE TABLE boilerplate_next (hash TEXT PRIMARY KEY, rows INTEGER NOT NULL)`);
}

/** v3 (W7, ADR-0099, spec §13): the repo feed's cursors (`repo_heads`, `repo_walk`, `repo_files`) and the code
 *  references of each source (`source_paths`). Only new tables, so every row stays as it was. Frozen once shipped. */
function whyIndex(db: Database): void {
  db.run(
    `CREATE TABLE repo_heads (
       project TEXT PRIMARY KEY, folder TEXT NOT NULL,
       tips TEXT NOT NULL DEFAULT '{}',
       files_head TEXT,
       scanned_at INTEGER, ok_at INTEGER, fails INTEGER NOT NULL DEFAULT 0
     )`,
  );
  db.run(`CREATE TABLE repo_walk (project TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (project, sha)) WITHOUT ROWID`);
  db.run(
    `CREATE TABLE repo_files (
       project TEXT NOT NULL, path TEXT NOT NULL,
       kind TEXT NOT NULL,
       sig TEXT NOT NULL,
       refs TEXT NOT NULL,
       seen_at INTEGER NOT NULL,
       PRIMARY KEY (project, path)
     )`,
  );
  db.run(
    `CREATE TABLE source_paths (
       ref TEXT NOT NULL, project TEXT NOT NULL, path TEXT NOT NULL,
       line_from INTEGER NOT NULL DEFAULT 0, line_to INTEGER NOT NULL DEFAULT 0,
       anchor TEXT, anchor_hash TEXT,
       state TEXT NOT NULL DEFAULT 'pending',
       now_path TEXT, now_from INTEGER, now_to INTEGER, checked_head TEXT, checked_at INTEGER,
       PRIMARY KEY (ref, path, line_from, line_to)
     )`,
  );
  db.run(`CREATE INDEX source_paths_project_path ON source_paths (project, path)`);
  db.run(`CREATE INDEX source_paths_state ON source_paths (state)`);
}

export const HISTORY_MIGRATIONS: Migration[] = [
  { version: 1, name: "task history", up: base },
  { version: 2, name: "boilerplate recount", up: boilerplateRecount },
  { version: 3, name: "index the why", up: whyIndex },
  // vectors is WITHOUT ROWID. Its primary tree also stores large embedding blobs.
  // Keep the membership checks on a small, key-only tree instead.
  { version: 4, name: "vector membership", up(db) {
    db.run("CREATE INDEX vectors_tag_hash ON vectors (tag, text_hash)");
  } },
];
