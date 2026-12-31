// Numbered ledger migrations (spec §3.1). The schema lives here and nowhere else: a change is a new
// entry in MIGRATIONS, never an edit to an old one. `user_version` records how far a db has got.
import { Database } from "bun:sqlite";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { integrityOf, syncFile } from "./backup/files";
import { todoTitle } from "./todo-title";

export interface Migration {
  version: number;
  name: string;
  up(db: Database): void;
}

/** v1 = every table, index and column the ledger had before migrations existed, moved verbatim.
 *  All statements are idempotent, so a pre-migration db (user_version 0, tables + data) and a fresh
 *  one both end at v1 with the same schema. */
function baseline(db: Database): void {
  db.run(
    `CREATE TABLE IF NOT EXISTS orders (
       id TEXT PRIMARY KEY, source TEXT NOT NULL, folder TEXT NOT NULL,
       task TEXT NOT NULL, chat_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
       sdk_session_id TEXT
     )`,
  );
  // Migrate dbs created before sdk_session_id / sdk_provider existed. Rows written before
  // sdk_provider have a NULL provider: unprovable ownership, so a provider-filtered read skips
  // them (one fresh start) rather than risking a cross-SDK resume that kills the session.
  const cols = db.query(`PRAGMA table_info(orders)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "sdk_session_id")) {
    db.run(`ALTER TABLE orders ADD COLUMN sdk_session_id TEXT`);
  }
  if (!cols.some((c) => c.name === "sdk_provider")) {
    db.run(`ALTER TABLE orders ADD COLUMN sdk_provider TEXT`);
  }
  db.run(
    `CREATE TABLE IF NOT EXISTS outcomes (
       order_id TEXT PRIMARY KEY, status TEXT NOT NULL, summary TEXT, at INTEGER NOT NULL
     )`,
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS auto_approvals (
       order_id TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL
     )`,
  );
  // The full conversation transcript — every line in/out of a chat, durable across restarts.
  db.run(
    `CREATE TABLE IF NOT EXISTS messages (
       chat_id INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, at INTEGER NOT NULL
     )`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (chat_id, at)`);
  // Loop scheduler state — last fire time + explicit enable override, so cron loops survive restart.
  db.run(
    `CREATE TABLE IF NOT EXISTS loop_state (
       name TEXT PRIMARY KEY, last_run INTEGER, enabled INTEGER
     )`,
  );
  // Custom (operator-authored) loop definitions — opaque JSON, merged with the built-in library.
  db.run(`CREATE TABLE IF NOT EXISTS loop_defs (name TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  // Sessions that were open at the last graceful shutdown — restored (and cleared) at boot.
  db.run(
    `CREATE TABLE IF NOT EXISTS open_sessions (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL, chat_id INTEGER NOT NULL,
       sdk_session_id TEXT NOT NULL, task TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL
     )`,
  );
  const openCols = db.query(`PRAGMA table_info(open_sessions)`).all() as Array<{ name: string }>;
  if (!openCols.some((c) => c.name === "sdk_provider")) {
    db.run(`ALTER TABLE open_sessions ADD COLUMN sdk_provider TEXT`);
  }
  // Audit trail of context-policy verdicts (handoff/clear/…) fired per folder (ADR-0021).
  db.run(
    `CREATE TABLE IF NOT EXISTS context_events (
       folder TEXT NOT NULL, verdict TEXT NOT NULL, occupancy REAL NOT NULL, at INTEGER NOT NULL
     )`,
  );
  const ctxCols = db.query(`PRAGMA table_info(context_events)`).all() as Array<{ name: string }>;
  for (const col of ["reason", "boundary", "session_id", "detail"]) {
    if (!ctxCols.some((c) => c.name === col)) db.run(`ALTER TABLE context_events ADD COLUMN ${col} TEXT`);
  }
  db.run(`CREATE INDEX IF NOT EXISTS context_events_folder_at ON context_events(folder, at)`);
  // LEARNED cache-TTL inputs: one row per resume, recording the idle gap beforehand and whether
  // the prompt cache was still warm (see context-policy.ts effectiveCacheTtlMs).
  db.run(
    `CREATE TABLE IF NOT EXISTS cache_observations (
       gap_ms INTEGER NOT NULL, hit INTEGER NOT NULL, at INTEGER NOT NULL
     )`,
  );
  // The context window the SDK reports per model, newest only (ADR-0013). The transcript names the
  // canonical model id but not its window, so the context policy reads the window from here.
  db.run(
    `CREATE TABLE IF NOT EXISTS model_windows (
       model TEXT PRIMARY KEY, tokens INTEGER NOT NULL, at INTEGER NOT NULL
     )`,
  );
  // Reply-routing map: which project each sent channel message belongs to, so a REPLY to a specific
  // worker message routes into that project even after a /reload (in-memory cache was lost before).
  db.run(
    `CREATE TABLE IF NOT EXISTS message_routes (
       chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
       session_id TEXT NOT NULL, folder TEXT NOT NULL, project TEXT NOT NULL, at INTEGER NOT NULL,
       PRIMARY KEY (chat_id, message_id)
     )`,
  );
  // Structured diagnostic event log — API errors/retries + session and dispatch lifecycle
  // transitions. The persistent trail to diagnose instability from (throttle loops, wedged
  // dispatches, stalls); kinds + small metadata only, never message bodies (those live in messages).
  db.run(
    `CREATE TABLE IF NOT EXISTS events (
       kind TEXT NOT NULL, at INTEGER NOT NULL,
       order_id TEXT, session_id TEXT, folder TEXT, data TEXT
     )`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_events_kind_at ON events (kind, at)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_events_order_at ON events (order_id, at)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_events_at ON events (at)`);

  // Pending-decisions queue: blocking worker questions + governor escalations (kind 'decision') and
  // failure alerts (kind 'alert'). Each stays OPEN until the operator answers/dismisses it, so a
  // blocking question is never lost across a daemon restart (unlike the in-memory approval resolver).
  db.run(
    `CREATE TABLE IF NOT EXISTS decisions (
       id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       project TEXT,
       folder TEXT,
       order_id TEXT,
       session_id TEXT,
       chat_id INTEGER,
       question TEXT NOT NULL,
       options TEXT,
       spec TEXT,
       status TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       answered_at INTEGER,
       answer TEXT,
       decision_chat_id INTEGER,
       decision_message_id INTEGER,
       last_reminded_at INTEGER,
       reminder_count INTEGER NOT NULL DEFAULT 0
     )`,
  );
  // Migrate dbs created before the structured-ask `spec` column existed (Feature 1). A NULL spec is
  // a plain/flat decision — read back as undefined, so legacy rows are unaffected.
  const decisionCols = db.query(`PRAGMA table_info(decisions)`).all() as Array<{ name: string }>;
  if (!decisionCols.some((c) => c.name === "spec")) {
    db.run(`ALTER TABLE decisions ADD COLUMN spec TEXT`);
  }
  db.run(`CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions (status, created_at)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_decisions_msg ON decisions (decision_chat_id, decision_message_id)`);

  // Dispatcher inbox (ADR-0007): final dispatch results waiting for the company. A row leaves the
  // pending set only once delivered; delivered rows are kept short (pruned on each queue).
  db.run(
    `CREATE TABLE IF NOT EXISTS dispatcher_inbox (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       project TEXT NOT NULL,
       text TEXT NOT NULL,
       at INTEGER NOT NULL,
       delivered_at INTEGER
     )`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_dispatcher_inbox_pending ON dispatcher_inbox (delivered_at, id)`);

  // Todo queue (ADR-0008): one row per dispatched brief, per project (keyed by folder). `position`
  // orders the queued rows of one folder; it is renumbered on every move.
  db.run(
    `CREATE TABLE IF NOT EXISTS project_todos (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       project TEXT NOT NULL,
       folder TEXT NOT NULL,
       brief TEXT NOT NULL,
       team TEXT,
       work_class TEXT NOT NULL,
       created_by TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       status TEXT NOT NULL,
       position INTEGER NOT NULL,
       order_id TEXT,
       result TEXT,
       started_at INTEGER,
       ended_at INTEGER
     )`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_project_todos_folder ON project_todos (folder, status, position)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_project_todos_order ON project_todos (order_id)`);
  db.run(`CREATE TABLE IF NOT EXISTS todo_paused (folder TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)`);
}

/** v2 (spec §3.2): messages get an id (the message ref) plus thread/cause/channel columns; threads;
 *  full-text search over message content. Set-based throughout: production has ~300k messages. */
function messageIdsAndThreads(db: Database): void {
  db.run(
    `CREATE TABLE messages_v2 (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       chat_id INTEGER NOT NULL,
       role TEXT NOT NULL,
       content TEXT NOT NULL,
       at INTEGER NOT NULL,
       thread_id INTEGER,
       cause_id INTEGER,
       surface TEXT,
       channel_msg_id INTEGER,
       project TEXT, folder TEXT, order_id TEXT,
       kind TEXT NOT NULL DEFAULT 'text',
       priority TEXT
     )`,
  );
  db.run(`INSERT INTO messages_v2 (chat_id, role, content, at, kind) SELECT chat_id, role, content, at, 'text' FROM messages ORDER BY rowid`);
  db.run(`DROP TABLE messages`);
  db.run(`ALTER TABLE messages_v2 RENAME TO messages`);
  db.run(`CREATE INDEX idx_messages_chat ON messages (chat_id, at)`);
  db.run(`CREATE INDEX idx_messages_thread ON messages (thread_id, id)`);
  db.run(`CREATE INDEX idx_messages_channel ON messages (chat_id, channel_msg_id)`);

  db.run(
    `CREATE TABLE threads (
       id INTEGER PRIMARY KEY,
       origin TEXT NOT NULL,
       project TEXT, folder TEXT,
       title TEXT NOT NULL,
       state TEXT NOT NULL,
       closed_by_operator INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
       last_msg_id INTEGER
     )`,
  );
  db.run(`CREATE INDEX idx_threads_project ON threads (project, updated_at DESC)`);
  db.run(`CREATE INDEX idx_threads_state ON threads (state, updated_at DESC)`);

  // Legacy rows: one 'legacy' thread per (chat, UTC day), rooted at the day's first row, state done.
  // No cause is set — old rows never recorded which line answered which, so none is claimed.
  db.run(
    `CREATE TEMP TABLE legacy_days AS
       SELECT chat_id, CAST(at / 86400000 AS INTEGER) AS day,
              MIN(id) AS tid, MIN(at) AS first_at, MAX(at) AS last_at, MAX(id) AS last_id
       FROM messages GROUP BY chat_id, CAST(at / 86400000 AS INTEGER)`,
  );
  db.run(`CREATE UNIQUE INDEX temp.legacy_days_key ON legacy_days (chat_id, day)`);
  db.run(
    `INSERT INTO threads (id, origin, title, state, created_at, updated_at, last_msg_id)
       SELECT tid, 'legacy', '', 'done', first_at, last_at, last_id FROM legacy_days`,
  );
  db.run(
    `UPDATE messages SET thread_id = d.tid FROM legacy_days d
       WHERE d.chat_id = messages.chat_id AND d.day = CAST(messages.at / 86400000 AS INTEGER)`,
  );
  db.run(`DROP TABLE temp.legacy_days`);
  // Titles use the todo title rule, which lives in TS — one UPDATE per legacy thread (one per
  // chat-day, a few hundred), not per message.
  const setTitle = db.query(`UPDATE threads SET title = ? WHERE id = ?`);
  const roots = db
    .query(`SELECT t.id AS id, m.content AS content FROM threads t JOIN messages m ON m.id = t.id WHERE t.origin = 'legacy'`)
    .all() as Array<{ id: number; content: string }>;
  for (const r of roots) setTitle.run(todoTitle(r.content), r.id);

  // External-content FTS5 index over messages.content (unicode61 tokenizes Arabic, spec §11.10).
  // Triggers keep it in step; 'rebuild' indexes the copied rows once.
  db.run(`CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id', tokenize='unicode61')`);
  db.run(
    `CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
       INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
     END`,
  );
  db.run(
    `CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
       INSERT INTO messages_fts (messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
     END`,
  );
  db.run(
    `CREATE TRIGGER messages_fts_au AFTER UPDATE OF content ON messages BEGIN
       INSERT INTO messages_fts (messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
       INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
     END`,
  );
  db.run(`INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')`);
}

/** v3 (spec §3.3): cause columns on the tables that already exist, so every artifact links straight
 *  to the message (and thread) that caused it. Legacy rows keep NULL. */
function causeColumns(db: Database): void {
  const add: Array<[table: string, cols: string[]]> = [
    ["orders", ["cause_msg_id INTEGER", "thread_id INTEGER", "parent_order_id TEXT"]],
    ["project_todos", ["cause_msg_id INTEGER", "thread_id INTEGER", "attention_id INTEGER", "plan_id INTEGER"]],
    ["decisions", ["cause_msg_id INTEGER", "thread_id INTEGER"]],
    ["dispatcher_inbox", ["cause_msg_id INTEGER", "thread_id INTEGER"]],
    ["message_routes", ["msg_id INTEGER", "thread_id INTEGER"]],
    ["events", ["msg_id INTEGER"]],
    ["open_sessions", ["cause_msg_id INTEGER", "thread_id INTEGER"]],
  ];
  for (const [table, cols] of add) for (const col of cols) db.run(`ALTER TABLE ${table} ADD COLUMN ${col}`);
  db.run(`CREATE INDEX idx_orders_thread ON orders (thread_id)`);
  db.run(`CREATE INDEX idx_project_todos_thread ON project_todos (thread_id)`);
  db.run(`CREATE INDEX idx_decisions_thread ON decisions (thread_id)`);
  db.run(`CREATE INDEX idx_events_msg ON events (msg_id)`);
}

/** v4 (spec §3.4): one row per governed tool call — the label only, never the full input. Its own
 *  table with its own retention, so a busy worker cannot push diagnostic events out of `events`. */
function toolActions(db: Database): void {
  db.run(
    `CREATE TABLE tool_actions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       order_id TEXT NOT NULL, msg_id INTEGER, thread_id INTEGER, folder TEXT,
       tool TEXT NOT NULL, label TEXT NOT NULL,
       verdict TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
  );
  db.run(`CREATE INDEX idx_tool_actions_thread ON tool_actions (thread_id, id)`);
}

/** Version 5 — the plan registry (spec §3.5, ADR-0019). Frozen once shipped: later changes are new versions. */
function plans(db: Database): void {
  db.run(
    `CREATE TABLE plans (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       project TEXT NOT NULL, folder TEXT NOT NULL, path TEXT NOT NULL,
       title TEXT NOT NULL, sha256 TEXT NOT NULL,
       status TEXT NOT NULL,
       steps_total INTEGER NOT NULL DEFAULT 0, steps_done INTEGER NOT NULL DEFAULT 0,
       thread_id INTEGER, order_id TEXT, todo_id INTEGER, decision_id TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sent_at INTEGER,
       version INTEGER NOT NULL DEFAULT 0, sent_sha256 TEXT,
       UNIQUE (folder, path)
     )`,
  );
}

/** Version 6 — the console's history reads (ADR-0017): the newest-first thread list and a thread's plans. */
function consoleIndexes(db: Database): void {
  // IF NOT EXISTS: a ledger opened by an earlier branch build may already have them.
  db.run(`CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads (updated_at DESC, id DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_plans_thread ON plans (thread_id)`);
}

/** Version 7 — what needs the operator (spec §3.5, ADR-0018): one row per (project, kind, key) that
 *  producers reconcile, and the boot record the restart producer compares against. `dismissed`: the
 *  operator closed it; it stays closed until its key disappears and comes back. A row is one
 *  producer's (source's) finding. Both tables stay small: resolved items are pruned after
 *  `attention.keepResolvedDays`; boots are pruned to the newest 100. */
function attention(db: Database): void {
  db.run(
    `CREATE TABLE attention_items (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       project TEXT NOT NULL, folder TEXT NOT NULL,
       source TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
       title TEXT NOT NULL, detail TEXT, url TEXT,
       severity TEXT NOT NULL,
       first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
       resolved_at INTEGER, snoozed_until INTEGER, todo_id INTEGER,
       dismissed INTEGER NOT NULL DEFAULT 0,
       UNIQUE (project, source, kind, key)
     )`,
  );
  db.run(`CREATE INDEX idx_attention_open ON attention_items (resolved_at, project, severity)`);
  db.run(`CREATE INDEX idx_attention_source ON attention_items (source, project)`);
  db.run(
    `CREATE TABLE engine_boots (
       at INTEGER PRIMARY KEY, head_sha TEXT NOT NULL, branch TEXT NOT NULL,
       sdk_version TEXT, config_hash TEXT
     )`,
  );
}

/** Version 8 — small per-key engine state as JSON (spec §3.5): `gh:<project>` holds a scan's last
 *  time, last good time, counts and error for the dashboard. One row per key; naturally small. */
function meta(db: Database): void {
  db.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
}

/** Version 9 — todo retries (ADR-0027): a todo that ended for a passing reason waits as `retry` until
 *  `retry_at`; `attempts` counts its automatic retries; `failure` is the last end's reason. */
function todoRetries(db: Database): void {
  db.run(`ALTER TABLE project_todos ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`);
  db.run(`ALTER TABLE project_todos ADD COLUMN retry_at INTEGER`);
  db.run(`ALTER TABLE project_todos ADD COLUMN failure TEXT`);
  db.run(`CREATE INDEX idx_project_todos_retry ON project_todos (status, retry_at)`);
}

/** Version 10 — a continuation parked on a decision (ADR-0029): status `waiting`, `waiting_on` = the
 *  decision id it resumes on. */
function todoWaiting(db: Database): void {
  db.run(`ALTER TABLE project_todos ADD COLUMN waiting_on TEXT`);
  db.run(`CREATE INDEX idx_project_todos_waiting ON project_todos (waiting_on)`);
}

/** Version 11 — the plan approval gate (ADR-0036): the gate a version got (`approval` | `info`), when a
 *  worker was held on it, the commit a finished plan was seen done at, and the card's message (edited
 *  on every state change). */
function planGate(db: Database): void {
  db.run(`ALTER TABLE plans ADD COLUMN gate TEXT`);
  db.run(`ALTER TABLE plans ADD COLUMN card_chat_id INTEGER`);
  db.run(`ALTER TABLE plans ADD COLUMN card_message_id INTEGER`);
  db.run(`ALTER TABLE plans ADD COLUMN held_at INTEGER`);
  db.run(`ALTER TABLE plans ADD COLUMN done_sha TEXT`);
  // Cards posted before this version: their message is the one their review decision was posted as.
  db.run(
    `UPDATE plans SET
       card_chat_id = (SELECT d.decision_chat_id FROM decisions d WHERE d.id = plans.decision_id),
       card_message_id = (SELECT d.decision_message_id FROM decisions d WHERE d.id = plans.decision_id)
     WHERE decision_id IS NOT NULL`,
  );
}

/** Version 12 — project notes (ADR-0043): a note is an attention item (source `note`) that also knows
 *  its sender project, the operator message it traces to, how it was resolved (JSON) and when its
 *  target acknowledged it. The index serves the sender's view of the notes it sent. */
function projectNotes(db: Database): void {
  db.run(`ALTER TABLE attention_items ADD COLUMN from_project TEXT`);
  db.run(`ALTER TABLE attention_items ADD COLUMN cause_msg_id INTEGER`);
  db.run(`ALTER TABLE attention_items ADD COLUMN resolution TEXT`);
  db.run(`ALTER TABLE attention_items ADD COLUMN acked_at INTEGER`);
  db.run(`CREATE INDEX idx_attention_from ON attention_items (from_project, source)`);
}

/** Version 13 — questions and live notes (ADR-0050 rev. 2): a question's answer, when a live note or a
 *  held answer reached a worker (empty = still held), and the asking session (who takes the answer).
 *  The index serves the live-delivery read (held rows of source `note`). */
function noteQuestions(db: Database): void {
  db.run(`ALTER TABLE attention_items ADD COLUMN answer TEXT`);
  db.run(`ALTER TABLE attention_items ADD COLUMN delivered_at INTEGER`);
  db.run(`ALTER TABLE attention_items ADD COLUMN from_session TEXT`);
  db.run(`CREATE INDEX idx_attention_delivery ON attention_items (source, delivered_at)`);
}

/** v14 (ADR-0057): a todo's lane and, for a side lane, its kind. Old rows are the main lane. */
function todoLanes(db: Database): void {
  db.run(`ALTER TABLE project_todos ADD COLUMN lane TEXT NOT NULL DEFAULT 'main'`);
  db.run(`ALTER TABLE project_todos ADD COLUMN lane_kind TEXT`);
}

/** Version 15 — self-explaining attention items and todos (ADR-0059): an item's structured facts (JSON,
 *  written by its producer, refreshed on every scan) and a todo's short human summary. Both nullable: an
 *  older row derives them when it is read. Frozen once shipped. */
function explainColumns(db: Database): void {
  db.run(`ALTER TABLE attention_items ADD COLUMN facts TEXT`);
  db.run(`ALTER TABLE project_todos ADD COLUMN summary TEXT`);
}

/** Version 16 — pins (ADR-0065): the operator's server-side marks on the "Pinned — needs you" strip. `ref` is
 *  `att:<id>`, `dec:<id>` or `todo:<id>`; `state` is `pinned` (keep it on the strip) or `unpinned` (keep a
 *  needs-you item off it). Frozen once shipped. */
function pins(db: Database): void {
  db.run(`CREATE TABLE pins (ref TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('pinned', 'unpinned')), at INTEGER NOT NULL)`);
}

/** Version 17 — the task history's change feed (ADR-0067 Decision 4): one row for each insert, update and
 *  delete of a history source row, read in id order by the history indexer from its own cursor (it never
 *  writes here). Each trigger body is one INSERT; every condition is in its WHEN clause, so a write that is
 *  not a source (a worker's streamed line, an engine attention item, a `last_seen` or `position` bump, an
 *  unchanged rewrite) runs no statement. The feed has no constraint a valid write can break: the text keys
 *  are guarded `IS NOT NULL` in WHEN. The table starts empty (the history backfill reads the existing rows).
 *  Frozen once shipped. */
function historyFeed(db: Database): void {
  db.run(
    `CREATE TABLE history_feed (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       tbl TEXT NOT NULL, key TEXT NOT NULL,
       op TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
  );
  const now = `CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER)`;
  /** `cond(row)` is the source condition on `new` or `old`; `changed` the watched columns of an update. */
  const feed = (spec: {
    name: string; table: string; key: string; update: string[];
    del?: boolean; cond?: (row: "new" | "old") => string; textKey?: boolean;
  }): void => {
    const when = (row: "new" | "old", extra?: string): string => {
      const parts = [
        ...(spec.cond ? [spec.cond(row)] : []),
        ...(spec.textKey ? [`${row}.${spec.key} IS NOT NULL`] : []),
        ...(extra ? [extra] : []),
      ];
      if (parts.length === 0) return "";
      return `WHEN ${parts.length === 1 ? parts[0] : parts.map((p) => `(${p})`).join(" AND ")}`;
    };
    const insert = (row: "new" | "old", op: "u" | "d"): string =>
      `INSERT INTO history_feed (tbl, key, op, at) VALUES ('${spec.table}', ${row}.${spec.key}, '${op}', ${now});`;
    db.run(`CREATE TRIGGER history_feed_${spec.name}_ai AFTER INSERT ON ${spec.table} ${when("new")} BEGIN ${insert("new", "u")} END`);
    const changed = spec.update.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ");
    db.run(
      `CREATE TRIGGER history_feed_${spec.name}_au AFTER UPDATE OF ${spec.update.join(", ")} ON ${spec.table}
       ${when("new", changed)} BEGIN ${insert("new", "u")} END`,
    );
    if (spec.del) db.run(`CREATE TRIGGER history_feed_${spec.name}_ad AFTER DELETE ON ${spec.table} ${when("old")} BEGIN ${insert("old", "d")} END`);
  };
  feed({ name: "orders", table: "orders", key: "id", textKey: true, update: ["task", "folder", "chat_id", "source", "thread_id", "parent_order_id"] });
  // `INSERT OR REPLACE` deletes and inserts: its INSERT trigger fires (DELETE triggers do not, without recursive triggers).
  feed({ name: "outcomes", table: "outcomes", key: "order_id", textKey: true, update: ["summary", "status"] });
  feed({ name: "todos", table: "project_todos", key: "id", del: true, update: ["brief", "summary", "result", "status", "order_id", "thread_id", "project"] });
  feed({ name: "plans", table: "plans", key: "id", update: ["title", "sha256", "status", "path", "thread_id", "order_id"] });
  feed({
    name: "attention", table: "attention_items", key: "id", del: true,
    update: ["title", "detail", "facts", "resolution", "answer", "resolved_at", "dismissed"],
    cond: (row) => `${row}.source IN ('note', 'github', 'git')`,
  });
  feed({ name: "decisions", table: "decisions", key: "id", textKey: true, del: true, update: ["question", "spec", "options", "answer", "status", "thread_id", "order_id"] });
  // The busiest table: only operator lines and digests feed. A worker's text or progress line fails WHEN.
  feed({
    name: "messages", table: "messages", key: "id", update: ["thread_id"],
    cond: (row) => `(${row}.role = 'user' AND coalesce(${row}.surface, '') <> 'engine') OR ${row}.kind = 'digest'`,
  });
}

/** Version 18 — todo sizes (ADR-0072 spec §11): how much process a todo gets (`quick`, `standard`, `big`; old
 *  rows are big), who set it (`operator`, `company`, `engine`; NULL on rows before v18) and the facts of its
 *  latest move up (JSON `SizeUp`; NULL = never moved). The history feed's triggers (v17) watch other columns,
 *  so a size change writes no feed row. Frozen once shipped. */
function todoSizes(db: Database): void {
  db.run(`ALTER TABLE project_todos ADD COLUMN size TEXT NOT NULL DEFAULT 'big'`);
  db.run(`ALTER TABLE project_todos ADD COLUMN size_by TEXT`);
  db.run(`ALTER TABLE project_todos ADD COLUMN size_up TEXT`);
}

/** Version 19 — verification (WCCA W1, ADR-0085, spec §8): per-order start facts (todo, work kind, base commit,
 *  policy hash, verify mode), per-outcome end facts (claim, verdict, head commit, verification id, tokens), the
 *  `verifications` and `verify_policies` tables, and the todo's work kind, acceptance items and passes. The
 *  todo `status` column has no CHECK, so `awaiting-acceptance` needs no table change. The v17 history-feed
 *  triggers watch other columns, so these writes add no feed row. Frozen once shipped. */
function verification(db: Database): void {
  db.run(`ALTER TABLE orders ADD COLUMN todo_id INTEGER`);
  db.run(`ALTER TABLE orders ADD COLUMN work_kind TEXT`);
  db.run(`ALTER TABLE orders ADD COLUMN base_sha TEXT`);
  db.run(`ALTER TABLE orders ADD COLUMN policy_hash TEXT`);
  db.run(`ALTER TABLE orders ADD COLUMN verify_mode TEXT`);
  db.run(`CREATE INDEX idx_orders_todo ON orders (todo_id)`);

  db.run(`ALTER TABLE outcomes ADD COLUMN claim TEXT`);
  db.run(`ALTER TABLE outcomes ADD COLUMN verdict TEXT`);
  db.run(`ALTER TABLE outcomes ADD COLUMN verdict_reason TEXT`);
  db.run(`ALTER TABLE outcomes ADD COLUMN head_sha TEXT`);
  db.run(`ALTER TABLE outcomes ADD COLUMN verification_id INTEGER`);
  db.run(`ALTER TABLE outcomes ADD COLUMN tokens TEXT`);

  db.run(
    `CREATE TABLE verifications (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       order_id TEXT NOT NULL, todo_id INTEGER, folder TEXT NOT NULL, project TEXT NOT NULL,
       trigger TEXT NOT NULL, work_kind TEXT NOT NULL, required TEXT NOT NULL,
       base_sha TEXT, head_sha TEXT NOT NULL, policy_hash TEXT, env_id TEXT NOT NULL,
       result TEXT NOT NULL, reason TEXT NOT NULL,
       evidence TEXT NOT NULL,
       findings TEXT NOT NULL,
       tokens TEXT,
       started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL
     )`,
  );
  db.run(`CREATE INDEX idx_verifications_order ON verifications (order_id, id)`);
  db.run(`CREATE INDEX idx_verifications_head ON verifications (folder, head_sha)`);

  db.run(
    `CREATE TABLE verify_policies (
       folder TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL,
       created_at INTEGER NOT NULL, accepted_at INTEGER, accepted_by TEXT,
       PRIMARY KEY (folder, hash)
     )`,
  );
  db.run(`CREATE INDEX idx_verify_policies_accepted ON verify_policies (folder, accepted_at)`);

  db.run(`ALTER TABLE project_todos ADD COLUMN work_kind TEXT`);
  db.run(`ALTER TABLE project_todos ADD COLUMN acceptance TEXT`);
  db.run(`ALTER TABLE project_todos ADD COLUMN passes TEXT`);
}

/** Version 20 — find the bug (WCCA W2, ADR-0086, spec §9): `causes` (a recorded cause per todo or order, with
 *  revisions), `incidents` (one row per project and fingerprint, unique), the todo's `incident_id` link, `loop_runs`
 *  (one row per loop fire, the daily cap sums it) and four `loop_state` columns (observe, quiet runs, the cap and
 *  gate notice days). No history-feed trigger watches these tables or columns (the v17 triggers watch other
 *  columns), so these writes add no feed row. Frozen once shipped. */
function findTheBug(db: Database): void {
  db.run(`CREATE TABLE causes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL, todo_id INTEGER, project TEXT NOT NULL, folder TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    file TEXT, line INTEGER,
    cause_project TEXT,
    body TEXT NOT NULL,
    head_sha TEXT,
    recorded_at INTEGER NOT NULL, supported_at INTEGER, supported_by INTEGER
  )`);
  db.run(`CREATE INDEX idx_causes_order ON causes (order_id, id)`);
  db.run(`CREATE INDEX idx_causes_todo ON causes (todo_id, id)`);
  db.run(`CREATE TABLE incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL, folder TEXT NOT NULL, fingerprint TEXT NOT NULL,
    source TEXT NOT NULL,
    env TEXT NOT NULL,
    title TEXT NOT NULL, excerpt TEXT, url TEXT, trace_id TEXT,
    events INTEGER NOT NULL DEFAULT 0, users INTEGER,
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    cause_id INTEGER, fix_sha TEXT, fix_order_id TEXT, test_path TEXT,
    what_changed_from TEXT, what_changed_to TEXT,
    state TEXT NOT NULL,
    opened_at INTEGER NOT NULL, fix_verified_at INTEGER,
    deployed_at INTEGER, deployed_sha TEXT, deployed_by TEXT,
    observed_until INTEGER, observed_at INTEGER,
    resolved_at INTEGER, resolved_by TEXT,
    reopened_count INTEGER NOT NULL DEFAULT 0, sweep_attempts INTEGER NOT NULL DEFAULT 0,
    ticket_note_id TEXT, updated_at INTEGER NOT NULL,
    UNIQUE (project, fingerprint)
  )`);
  db.run(`CREATE INDEX idx_incidents_state ON incidents (state, project)`);
  db.run(`ALTER TABLE project_todos ADD COLUMN incident_id INTEGER`);
  db.run(`CREATE INDEX idx_todos_incident ON project_todos (incident_id)`);
  db.run(`CREATE TABLE loop_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loop TEXT NOT NULL, folder TEXT NOT NULL,
    how TEXT NOT NULL,
    mode TEXT NOT NULL,
    observe INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL, ended_at INTEGER,
    gate TEXT NOT NULL,
    gate_detail TEXT,
    outcome TEXT,
    iterations INTEGER NOT NULL DEFAULT 0,
    tokens TEXT,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    denials TEXT,
    output INTEGER NOT NULL DEFAULT 0,
    detail TEXT, thread_id INTEGER
  )`);
  db.run(`CREATE INDEX idx_loop_runs_loop ON loop_runs (loop, started_at)`);
  db.run(`CREATE INDEX idx_loop_runs_folder ON loop_runs (folder, started_at)`);
  db.run(`ALTER TABLE loop_state ADD COLUMN observe INTEGER`);
  db.run(`ALTER TABLE loop_state ADD COLUMN quiet_runs INTEGER NOT NULL DEFAULT 0`);
  db.run(`ALTER TABLE loop_state ADD COLUMN cap_notice_day TEXT`);
  db.run(`ALTER TABLE loop_state ADD COLUMN gate_notice_day TEXT`);
}

/** v21 (ADR-0097, spec §12): PR links, PR events, the todo's PR round and an index on the end HEAD. Only
 *  new tables, two nullable columns and indexes, so existing rows are untouched. The unique index lets
 *  one (link, round) make one todo, whatever crashes between the round's claim and its submit; a continuation of a
 *  round's todo (a question or a handoff, `pr_cont`) is exempt. `delivered_round` is the newest round that got a todo
 *  (durable, so a pruned todo never re-runs a round); `rounds_base` is `rounds` at the last resume, so the round
 *  budget counts rounds since then. Frozen once shipped. */
function ownThePr(db: Database): void {
  db.run(`CREATE TABLE pr_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL, number INTEGER NOT NULL,
    project TEXT NOT NULL, folder TEXT NOT NULL,
    origin TEXT NOT NULL,
    title TEXT NOT NULL, url TEXT NOT NULL,
    head_branch TEXT NOT NULL, base_branch TEXT NOT NULL, head_sha TEXT,
    todo_id INTEGER, order_id TEXT, sdk_session_id TEXT, sdk_provider TEXT, thread_id INTEGER,
    state TEXT NOT NULL,
    paused_reason TEXT, rounds INTEGER NOT NULL DEFAULT 0, last_round_verdict TEXT,
    delivered_round INTEGER NOT NULL DEFAULT 0, rounds_base INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    merged_at INTEGER, closed_at INTEGER, merge_sha TEXT,
    notice_claimed_at INTEGER, notice_sent_at INTEGER,
    UNIQUE (repo, number)
  )`);
  db.run(`CREATE INDEX idx_pr_links_state ON pr_links (state, project)`);
  db.run(`CREATE TABLE pr_events (
    link_id INTEGER NOT NULL, key TEXT NOT NULL,
    kind TEXT NOT NULL,
    head_sha TEXT, author TEXT, association TEXT,
    state TEXT NOT NULL,
    reason TEXT, round INTEGER, seen_at INTEGER NOT NULL,
    PRIMARY KEY (link_id, key)
  )`);
  db.run(`CREATE INDEX idx_pr_events_state ON pr_events (link_id, state)`);
  db.run(`ALTER TABLE project_todos ADD COLUMN pr_link_id INTEGER`);
  db.run(`ALTER TABLE project_todos ADD COLUMN pr_round INTEGER`);
  db.run(`ALTER TABLE project_todos ADD COLUMN pr_cont INTEGER`);
  db.run(`CREATE UNIQUE INDEX idx_todos_pr_round ON project_todos (pr_link_id, pr_round) WHERE pr_link_id IS NOT NULL AND pr_cont IS NULL`);
  db.run(`CREATE INDEX idx_outcomes_head ON outcomes (head_sha)`);
}

/** v22 (ADR-0099/0100, spec §12): "index the why". `run_commits` (the commits a run made, kept by the engine),
 *  `corrections` (what the operator corrected; no text column, the note file holds the words) and the change-feed
 *  triggers for `incidents`, `causes` and `run_commits`. Every trigger condition is in WHEN, as in v17: an incident
 *  update that touches only `last_seen`, `events`, `users`, `sweep_attempts` or `updated_at` writes no feed row.
 *  The run_commits feed key is `folder || char(31) || sha`. Frozen once shipped. */
function indexTheWhy(db: Database): void {
  db.run(`CREATE TABLE run_commits (
    folder TEXT NOT NULL,
    sha TEXT NOT NULL,
    order_id TEXT NOT NULL,
    todo_id INTEGER, thread_id INTEGER, msg_id INTEGER,
    committed_at INTEGER NOT NULL,
    trailers TEXT,
    trailers_ok INTEGER,
    at INTEGER NOT NULL,
    PRIMARY KEY (folder, sha, order_id)
  )`);
  db.run(`CREATE INDEX idx_run_commits_order ON run_commits (order_id)`);
  db.run(`CREATE INDEX idx_run_commits_key ON run_commits ((folder || char(31) || sha))`);
  db.run(`CREATE TABLE corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    project TEXT NOT NULL, folder TEXT,
    order_id TEXT, todo_id INTEGER, thread_id INTEGER, msg_id INTEGER,
    tool TEXT, pattern TEXT,
    note TEXT, ref TEXT,
    group_key TEXT NOT NULL,
    at INTEGER NOT NULL,
    reviewed_at INTEGER, review_run INTEGER,
    proposal TEXT,
    outcome TEXT
  )`);
  db.run(`CREATE INDEX idx_corrections_group ON corrections (group_key, at)`);
  db.run(`CREATE INDEX idx_corrections_project ON corrections (project, at)`);

  const now = `CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER)`;
  const feed = (name: string, table: string, key: (row: "new") => string, update: string[]): void => {
    const insert = `INSERT INTO history_feed (tbl, key, op, at) VALUES ('${table}', ${key("new")}, 'u', ${now});`;
    db.run(`CREATE TRIGGER history_feed_${name}_ai AFTER INSERT ON ${table} BEGIN ${insert} END`);
    const changed = update.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ");
    db.run(`CREATE TRIGGER history_feed_${name}_au AFTER UPDATE OF ${update.join(", ")} ON ${table} WHEN ${changed} BEGIN ${insert} END`);
  };
  feed("incidents", "incidents", (r) => `${r}.id`, [
    "title", "excerpt", "state", "env", "cause_id", "fix_sha", "fix_order_id", "test_path", "deployed_sha", "resolved_at",
    "reopened_count", "what_changed_from", "what_changed_to",
  ]);
  feed("causes", "causes", (r) => `${r}.id`, ["status", "supported_at"]);
  feed("run_commits", "run_commits", (r) => `${r}.folder || char(31) || ${r}.sha`, ["trailers_ok"]);
}

/** v23 (ADR-0090, W4 spec §12): "efficiency". `spend` (the per-result spend journal, one row per booked SDK
 *  result), `transcript_archives` (copies of session transcripts kept before compaction), `replay_entries`
 *  (the cohorts: past todos to replay) and `replay_runs` (one row per replayed entry). Frozen once shipped. */
function efficiency(db: Database): void {
  db.run(`
CREATE TABLE spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  provider TEXT NOT NULL,                      -- claude | codex
  sdk_session_id TEXT NOT NULL,
  resumed_from TEXT,
  run_key TEXT NOT NULL, seq INTEGER NOT NULL,
  rule TEXT NOT NULL,                          -- §4.1
  source TEXT NOT NULL, work_class TEXT NOT NULL,
  folder TEXT, project TEXT, order_id TEXT, todo_id INTEGER, loop_run_id INTEGER, replay_run_id INTEGER,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,            -- input + output + cache_read + cache_write
  cost_usd REAL NOT NULL DEFAULT 0,            -- the USD proxy (ADR-0001)
  reading TEXT NOT NULL,                       -- JSON Reading as reported: the session's booked total after this entry
  by_model TEXT,                               -- JSON: the change per model
  streamed INTEGER NOT NULL DEFAULT 0, api_calls INTEGER NOT NULL DEFAULT 0, subagent_calls INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER, model TEXT,
  first_call TEXT,                             -- JSON; the first entry of a fresh query only
  w5h_reset INTEGER, w7d_reset INTEGER         -- epoch seconds as reported; NULL = unknown
);
CREATE INDEX idx_spend_at ON spend (at);
CREATE INDEX idx_spend_session ON spend (sdk_session_id, id);
CREATE INDEX idx_spend_order ON spend (order_id);
CREATE INDEX idx_spend_loop_run ON spend (loop_run_id);
CREATE INDEX idx_spend_replay_run ON spend (replay_run_id);
CREATE INDEX idx_spend_w5h ON spend (w5h_reset);
CREATE INDEX idx_spend_w7d ON spend (w7d_reset);

CREATE TABLE transcript_archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sdk_session_id TEXT NOT NULL, folder TEXT NOT NULL, project TEXT NOT NULL,
  order_id TEXT, todo_id INTEGER, source TEXT NOT NULL,
  trigger TEXT NOT NULL, at INTEGER NOT NULL,
  path TEXT NOT NULL, state TEXT NOT NULL,     -- copied | compressed | failed | pruned
  source_bytes INTEGER NOT NULL, bytes INTEGER, sha256 TEXT,
  pre_tokens INTEGER, post_tokens INTEGER,
  facts TEXT,                                  -- JSON TaskFacts
  detail TEXT
);
CREATE INDEX idx_tarch_session ON transcript_archives (sdk_session_id, id);
CREATE INDEX idx_tarch_at ON transcript_archives (at);

CREATE TABLE replay_entries (
  cohort TEXT NOT NULL, todo_id INTEGER NOT NULL, label TEXT NOT NULL,
  project TEXT NOT NULL, folder TEXT NOT NULL, work_kind TEXT NOT NULL, size TEXT NOT NULL,
  brief TEXT NOT NULL, base_sha TEXT NOT NULL, policy_hash TEXT NOT NULL, acceptance TEXT, verify_mode TEXT NOT NULL,
  recorded TEXT NOT NULL,                      -- JSON: verdict, tokens, tokensSource, interventions, minutes, orderIds
  added_at INTEGER NOT NULL,
  PRIMARY KEY (cohort, todo_id)
);

CREATE TABLE replay_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch TEXT NOT NULL, cohort TEXT NOT NULL, todo_id INTEGER NOT NULL, label TEXT,
  harness_sha TEXT NOT NULL, harness_cfg TEXT NOT NULL,
  order_id TEXT, state TEXT NOT NULL,          -- queued | running | done | skipped | unavailable | failed
  verdict TEXT, tokens INTEGER, interventions INTEGER, minutes REAL,
  fresh_cache_read INTEGER, fresh_input_side INTEGER,
  detail TEXT, started_at INTEGER, ended_at INTEGER
);
CREATE INDEX idx_replay_runs_cohort ON replay_runs (cohort, batch);
CREATE INDEX idx_replay_runs_state ON replay_runs (state);
  `);
}

/** v24 (ADR-0096, W5 spec §11): "hosts and deploys". `hosts` (one row per deploy host: reachability, shim facts,
 *  freeze), `deploys` (one row per proposed deploy or rollback, with its state machine; a partial unique index
 *  allows one active and one open row per project and environment) and `policy_rules` (the built-in and operator
 *  deploy-policy rules). Frozen once shipped. */
function hostsAndDeploys(db: Database): void {
  db.run(`
CREATE TABLE hosts (
  name TEXT PRIMARY KEY, env TEXT NOT NULL,
  reachable INTEGER, fails INTEGER NOT NULL DEFAULT 0,
  last_ok_at INTEGER, last_error TEXT, last_error_at INTEGER,
  shim_version TEXT, shim_build TEXT, protocol INTEGER, docker_version TEXT, platform TEXT, disk_free_mb INTEGER,
  status TEXT,
  frozen INTEGER NOT NULL DEFAULT 0, frozen_reason TEXT, frozen_at INTEGER, acked_by TEXT, acked_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE deploys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL, folder TEXT NOT NULL, env TEXT NOT NULL, host TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL, step TEXT, attempt INTEGER NOT NULL DEFAULT 0,
  manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, proposal_key TEXT NOT NULL,
  sha TEXT NOT NULL, prev_sha TEXT, digests TEXT NOT NULL, prev_digests TEXT,
  evidence_id INTEGER, policy_hash TEXT, migration_compat TEXT NOT NULL,
  break_glass INTEGER NOT NULL DEFAULT 0, reason TEXT, cause TEXT,
  proposed_by TEXT NOT NULL,
  order_id TEXT, session_id TEXT, thread_id INTEGER, cause_msg_id INTEGER,
  decision_id TEXT, card_chat_id INTEGER, card_message_id INTEGER,
  approved_by TEXT, approved_ref TEXT, approved_at INTEGER,
  ops TEXT,
  host_job TEXT, restore_point TEXT, baseline TEXT, samples TEXT,
  outcome TEXT,
  rollback_of INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
);
CREATE UNIQUE INDEX idx_deploys_active ON deploys (project, env)
  WHERE state IN ('approved','deploying','verifying','rolling_back','needs_operator','rollback_failed');
CREATE UNIQUE INDEX idx_deploys_open ON deploys (project, env) WHERE state IN ('checking','proposed');
CREATE INDEX idx_deploys_target ON deploys (project, env, id);
CREATE INDEX idx_deploys_state ON deploys (state);

CREATE TABLE policy_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_key TEXT NOT NULL UNIQUE, origin TEXT NOT NULL,
  matcher TEXT NOT NULL, effect TEXT NOT NULL,
  project TEXT, note TEXT,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT, updated_at INTEGER
);
`);
}

/** v25 (ADR-0103, W6 spec §11): "cross-project change-sets". `catalog_versions` (the operator-accepted `neo.yaml`
 *  catalogue per project, by hash), `changesets` and `changeset_legs` (one change across projects, one leg per
 *  project), the todo's `changeset_leg_id` with a unique index (one open todo per leg), and `compat_cells` (the
 *  consumer-by-contract check results). No history-feed trigger watches these tables. Frozen once shipped. */
function crossProjectChangesets(db: Database): void {
  db.run(`
CREATE TABLE catalog_versions (
  project TEXT NOT NULL, hash TEXT NOT NULL, folder TEXT NOT NULL,
  entry TEXT,
  warnings TEXT,
  branch TEXT NOT NULL, source_sha TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  accepted_at INTEGER, accepted_by TEXT, rejected_at INTEGER, rejected_by TEXT,
  PRIMARY KEY (project, hash)
);
CREATE INDEX idx_catalog_versions_accepted ON catalog_versions (project, accepted_at);

CREATE TABLE changesets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, kind TEXT NOT NULL, provider TEXT NOT NULL,
  apis TEXT NOT NULL,
  envs TEXT NOT NULL,
  plan TEXT NOT NULL, plan_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  order_id TEXT, session_id TEXT, thread_id INTEGER, cause_msg_id INTEGER,
  approved_by TEXT, approved_ref TEXT, approved_at INTEGER,
  outcome TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX idx_changesets_state ON changesets (state);

CREATE TABLE changeset_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  changeset_id INTEGER NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL,
  project TEXT NOT NULL, folder TEXT NOT NULL, role TEXT NOT NULL,
  after TEXT NOT NULL,
  state TEXT NOT NULL,
  todo_id INTEGER, order_id TEXT, base_sha TEXT, head_sha TEXT, verification_id INTEGER,
  no_change INTEGER NOT NULL DEFAULT 0,
  live TEXT,
  gate TEXT,
  handoff_path TEXT, handoff TEXT,
  proposals TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  started_at INTEGER, ready_at INTEGER, live_at INTEGER, ended_at INTEGER,
  UNIQUE (changeset_id, key)
);
CREATE INDEX idx_changeset_legs_state ON changeset_legs (state);
CREATE INDEX idx_changeset_legs_project ON changeset_legs (project, state);

ALTER TABLE project_todos ADD COLUMN changeset_leg_id INTEGER;
CREATE UNIQUE INDEX idx_todos_changeset_leg ON project_todos (changeset_leg_id)
  WHERE changeset_leg_id IS NOT NULL AND status IN ('queued', 'running', 'retry', 'waiting', 'awaiting-acceptance');

CREATE TABLE compat_cells (
  consumer TEXT NOT NULL, consumer_sha TEXT NOT NULL,
  api TEXT NOT NULL, contract_hash TEXT NOT NULL,
  env TEXT NOT NULL, policy_hash TEXT NOT NULL,
  provider TEXT NOT NULL, provider_sha TEXT NOT NULL,
  result TEXT NOT NULL,
  reason TEXT, verification_id INTEGER, at INTEGER NOT NULL,
  PRIMARY KEY (consumer, consumer_sha, api, contract_hash, env, policy_hash)
);
CREATE INDEX idx_compat_cells_api ON compat_cells (api, env, at);
`);
}

/** v26 (ADR-0102): who answered a decision and through which surface; the card action journal; where cards were posted. */
function cardActions(db: Database): void {
  db.run(`
ALTER TABLE decisions ADD COLUMN answered_via TEXT;
ALTER TABLE decisions ADD COLUMN answered_by INTEGER;

CREATE TABLE card_actions (
  id INTEGER PRIMARY KEY,
  subject TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, code TEXT NOT NULL,
  via TEXT NOT NULL, operator_id INTEGER, at INTEGER NOT NULL
);
CREATE INDEX idx_card_actions_subject ON card_actions (subject, id);
CREATE INDEX idx_card_actions_at ON card_actions (at);

CREATE TABLE card_posts (
  chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, row INTEGER NOT NULL,
  subject TEXT NOT NULL, actions TEXT NOT NULL, kind TEXT NOT NULL,
  posted_at INTEGER NOT NULL, settled_at INTEGER,
  PRIMARY KEY (chat_id, message_id, row)
);
CREATE INDEX idx_card_posts_subject ON card_posts (subject, posted_at);
`);
}

/** A decision whose text carries customer input (an inbox Send names the customer and holds the draft): the
 *  positive mark that keeps it out of every prompt (customer-tainted input never reaches Claude). */
function taintedDecisions(db: Database): void {
  db.run(`ALTER TABLE decisions ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0`);
}

/** v28: durable workspace ownership, verification consumers and atomic dispatch batches. */
function mainWorkspacesAndBatches(db: Database): void {
  db.run(`
ALTER TABLE project_todos ADD COLUMN execution TEXT NOT NULL DEFAULT 'auto' CHECK(execution IN ('auto','exclusive'));
ALTER TABLE project_todos ADD COLUMN continuation_of INTEGER REFERENCES project_todos(id);
CREATE UNIQUE INDEX idx_todo_continuation ON project_todos(continuation_of) WHERE continuation_of IS NOT NULL;
ALTER TABLE orders ADD COLUMN finalization_todo_id INTEGER REFERENCES project_todos(id);
ALTER TABLE orders ADD COLUMN finalization_workspace_root INTEGER REFERENCES project_todos(id);
ALTER TABLE orders ADD COLUMN finalization_workspace_generation INTEGER;
ALTER TABLE orders ADD COLUMN finalization_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN finalization_result TEXT CHECK(finalization_result IN ('complete','unavailable','not_required'));
ALTER TABLE orders ADD COLUMN finalized_at INTEGER;
CREATE INDEX idx_orders_finalization_todo ON orders(finalization_todo_id, finalization_required, finalization_result);
CREATE TABLE todo_workspaces (
 root_todo_id INTEGER PRIMARY KEY REFERENCES project_todos(id), current_todo_id INTEGER NOT NULL UNIQUE REFERENCES project_todos(id),
 next_todo_id INTEGER REFERENCES project_todos(id), folder TEXT NOT NULL, path TEXT NOT NULL, branch TEXT NOT NULL UNIQUE,
 base_branch TEXT NOT NULL, base_sha TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','running','finalizing','retained','released','quarantined')),
 order_id TEXT, ports_json TEXT NOT NULL, namespace TEXT NOT NULL, container_json TEXT, imported_sha TEXT, pending_import_sha TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_workspace_folder_state ON todo_workspaces(folder,state);
CREATE TABLE dispatch_batches (
 id INTEGER PRIMARY KEY, parent_order_id TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
 cause_json TEXT, work_class TEXT NOT NULL, synthesis_todo_id INTEGER NOT NULL UNIQUE REFERENCES project_todos(id),
 state TEXT NOT NULL CHECK(state IN ('waiting','released','settled','cancelled')), created_at INTEGER NOT NULL, released_at INTEGER, outcomes_json TEXT,
 UNIQUE(parent_order_id, request_key)
);
CREATE INDEX idx_batch_state ON dispatch_batches(state,id);
CREATE TABLE dispatch_batch_members (
 batch_id INTEGER NOT NULL REFERENCES dispatch_batches(id), ordinal INTEGER NOT NULL, root_todo_id INTEGER NOT NULL UNIQUE REFERENCES project_todos(id),
 current_todo_id INTEGER NOT NULL UNIQUE REFERENCES project_todos(id), UNIQUE(batch_id,ordinal)
);
`);
  // Very old partial ledgers may contain only orders.id; retain the existing
  // migration compatibility while using the covering index on complete schemas.
  const hasCreatedAt = (db.query("PRAGMA table_info(orders)").all() as Array<{name:string}>).some(column => column.name === "created_at");
  db.run(hasCreatedAt
    ? "CREATE INDEX idx_orders_pending_finalization ON orders(finalization_required, finalization_result, created_at, id)"
    : "CREATE INDEX idx_orders_pending_finalization ON orders(finalization_required, finalization_result, id)");
}

/** Durable source readers; committed migrations above remain unchanged. */
function workspaceConsumers(db: Database): void {
    db.run(`CREATE TABLE workspace_consumers (
    id TEXT PRIMARY KEY, root_todo_id INTEGER NOT NULL REFERENCES todo_workspaces(root_todo_id),
    source_todo_id INTEGER NOT NULL REFERENCES project_todos(id), source_generation INTEGER NOT NULL CHECK(source_generation>0),
    requested_todo_id INTEGER NOT NULL REFERENCES project_todos(id), requested_order_id TEXT NOT NULL REFERENCES orders(id),
    kind TEXT NOT NULL CHECK(kind IN ('reverify','plan-source')),
    expected_source_state TEXT NOT NULL CHECK(expected_source_state IN ('retained','released')),
    plan_id INTEGER REFERENCES plans(id), plan_version INTEGER, plan_sha256 TEXT,
    storage_root TEXT NOT NULL UNIQUE CHECK(substr(storage_root,1,1)='/'),
    revision TEXT CHECK(revision IS NULL OR (length(revision) IN (40,64) AND revision NOT GLOB '*[^a-f0-9]*')),
    state TEXT NOT NULL CHECK(state IN ('reserved','active','finalizing','quarantined','released')),
    container_json TEXT CHECK(container_json IS NULL OR json_valid(container_json)),
    result TEXT CHECK(result IN ('complete','unavailable','cancelled')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, released_at INTEGER,
    effect_todo_id INTEGER REFERENCES project_todos(id), effect_payload_hash TEXT,
    CHECK((kind='plan-source' AND plan_id IS NOT NULL AND plan_version IS NOT NULL AND plan_sha256 IS NOT NULL)
      OR (kind='reverify' AND plan_id IS NULL AND plan_version IS NULL AND plan_sha256 IS NULL)),
    CHECK((state='released' AND result IS NOT NULL AND released_at IS NOT NULL AND container_json IS NULL)
      OR (state!='released' AND result IS NULL AND released_at IS NULL)),
    CHECK(state!='active' OR revision IS NOT NULL),
    CHECK(length(id)=36 AND substr(id,9,1)='-' AND substr(id,14,1)='-' AND substr(id,19,1)='-' AND substr(id,24,1)='-' AND replace(id,'-','') NOT GLOB '*[^a-f0-9]*'),
    CHECK(plan_sha256 IS NULL OR (length(plan_sha256)=64 AND plan_sha256 NOT GLOB '*[^a-f0-9]*')),
    CHECK(plan_version IS NULL OR plan_version>=0),
    CHECK((kind='plan-source' AND state='released' AND result='complete' AND effect_todo_id IS NOT NULL
      AND effect_payload_hash IS NOT NULL AND length(effect_payload_hash)=64 AND effect_payload_hash NOT GLOB '*[^a-f0-9]*')
      OR (effect_todo_id IS NULL AND effect_payload_hash IS NULL))
  );
  CREATE UNIQUE INDEX workspace_consumers_open_root ON workspace_consumers(root_todo_id) WHERE state!='released';
  CREATE INDEX workspace_consumers_recovery ON workspace_consumers(updated_at,id) WHERE state!='released';
  CREATE INDEX workspace_consumers_order ON workspace_consumers(requested_order_id);
  CREATE INDEX workspace_consumers_plan ON workspace_consumers(plan_id);`);
    for (const event of ['INSERT', 'UPDATE OF container_json'])
        db.run(`CREATE TRIGGER workspace_consumers_container_${event === 'INSERT' ? 'insert' : 'update'} BEFORE ${event} ON workspace_consumers
    WHEN NEW.container_json IS NOT NULL AND (
      json_type(NEW.container_json)!='object' OR
      coalesce(json_type(NEW.container_json,'$.opId'),'missing')!='text' OR
      coalesce(json_type(NEW.container_json,'$.name'),'missing')!='text' OR
      coalesce(json_type(NEW.container_json,'$.state'),'missing')!='text' OR
      json_extract(NEW.container_json,'$.state') NOT IN ('reserved','created','running','removed','unknown') OR
      (json_type(NEW.container_json,'$.containerId') IS NOT NULL AND json_type(NEW.container_json,'$.containerId')!='text') OR
      (json_extract(NEW.container_json,'$.state') IN ('created','running') AND json_type(NEW.container_json,'$.containerId') IS NULL) OR
      EXISTS(SELECT 1 FROM json_each(NEW.container_json) WHERE key NOT IN ('opId','name','containerId','state')) OR
      (SELECT count(*) FROM json_each(NEW.container_json))!=(SELECT count(DISTINCT key) FROM json_each(NEW.container_json)) OR
      length(json_extract(NEW.container_json,'$.opId')) NOT BETWEEN 1 AND 256 OR
      length(json_extract(NEW.container_json,'$.name')) NOT BETWEEN 1 AND 256
    ) BEGIN SELECT RAISE(ABORT,'invalid consumer container'); END`);
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "baseline", up: baseline },
  { version: 2, name: "message ids and threads", up: messageIdsAndThreads },
  { version: 3, name: "cause columns", up: causeColumns },
  { version: 4, name: "tool actions", up: toolActions },
  { version: 5, name: "plans", up: plans },
  { version: 6, name: "console indexes", up: consoleIndexes },
  { version: 7, name: "attention items and engine boots", up: attention },
  { version: 8, name: "meta", up: meta },
  { version: 9, name: "todo retries", up: todoRetries },
  { version: 10, name: "todo waiting on a decision", up: todoWaiting },
  { version: 11, name: "plan approval gate", up: planGate },
  { version: 12, name: "project notes", up: projectNotes },
  { version: 13, name: "note questions and live delivery", up: noteQuestions },
  { version: 14, name: "todo lanes", up: todoLanes },
  { version: 15, name: "attention facts and todo summaries", up: explainColumns },
  { version: 16, name: "pins", up: pins },
  { version: 17, name: "history change feed", up: historyFeed },
  { version: 18, name: "todo sizes", up: todoSizes },
  { version: 19, name: "verification", up: verification },
  { version: 20, name: "find the bug", up: findTheBug },
  { version: 21, name: "own the PR", up: ownThePr },
  { version: 22, name: "index the why", up: indexTheWhy },
  { version: 23, name: "efficiency", up: efficiency },
  { version: 24, name: "hosts and deploys", up: hostsAndDeploys },
  { version: 25, name: "cross-project change-sets", up: crossProjectChangesets },
  { version: 26, name: "card actions", up: cardActions },
  { version: 27, name: "tainted decisions", up: taintedDecisions },
  { version: 28, name: "main workspaces and batches", up: mainWorkspacesAndBatches },
  { version: 29, name: "durable workspace consumers", up: workspaceConsumers },
  { version: 30, name: "queue workspace admission indexes", up(db) {
    db.run("CREATE INDEX idx_plans_owned_order_status ON plans(order_id,status)");
    db.run("CREATE INDEX idx_orders_workspace_plan_source ON orders(finalization_workspace_root,id)");
    // Legacy migration fixtures may contain only orders.id; preserve the shipped migration
    // chain's tolerance while indexing every complete production orders schema.
    const orderColumns = new Set((db.query("PRAGMA table_info(orders)").all() as Array<{name:string}>).map(c=>c.name));
    if(orderColumns.has("folder"))db.run("CREATE INDEX idx_orders_pending_finalization_folder ON orders(finalization_required,finalization_result,folder)");
    db.run("CREATE INDEX idx_todos_running_admission ON project_todos(status,order_id,folder,lane)");
  } },
  { version: 31, name: "golden entries", up(db) {
    db.run("ALTER TABLE replay_entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'recorded'"); // recorded | golden
    db.run("ALTER TABLE replay_entries ADD COLUMN head_sha TEXT");                          // golden: the real change's head
    db.run("ALTER TABLE replay_entries ADD COLUMN overlay TEXT");                           // golden: JSON GoldenOverlay
    db.run("ALTER TABLE replay_runs ADD COLUMN grade TEXT");                                // pass | fail | unavailable
    db.run("ALTER TABLE replay_runs ADD COLUMN grade_json TEXT");                           // JSON GoldenGrade
    db.run("CREATE INDEX idx_replay_runs_harness ON replay_runs (cohort, harness_sha, harness_cfg, todo_id)");
  } },
  { version: 32, name: "direct sessions", up(db) {
    db.run("ALTER TABLE spend ADD COLUMN agent_kind TEXT"); // main | helper | fork; null for engine rows
    db.run("ALTER TABLE spend ADD COLUMN agent_type TEXT"); // the subagent type, when one is named
    db.run("CREATE INDEX idx_spend_run_key ON spend (run_key)");
  } },
  { version: 33, name: "review findings", up(db) {
    db.run(`CREATE TABLE review_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, verification_id INTEGER NOT NULL, order_id TEXT NOT NULL,
      todo_id INTEGER, project TEXT NOT NULL, folder TEXT NOT NULL,
      profile TEXT NOT NULL,
      pass INTEGER NOT NULL DEFAULT 0,
      kept INTEGER NOT NULL DEFAULT 1,
      severity TEXT NOT NULL, file TEXT, line INTEGER, text TEXT NOT NULL, norm TEXT NOT NULL, head_sha TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      resolved_by INTEGER, resolved_at INTEGER, created_at INTEGER NOT NULL
    )`);
    db.run("CREATE INDEX idx_review_findings_scope ON review_findings (todo_id, order_id, status)");
    db.run("CREATE INDEX idx_review_findings_created ON review_findings (created_at, profile)");
  } },
  // Plan v2 T.4: goal mode. A separate column: `execution` keeps its CHECK (auto/exclusive) and its meaning
  // (queue exclusivity), so a goal todo can still be exclusive.
  { version: 34, name: "todo goal mode", up(db) {
    db.run("ALTER TABLE project_todos ADD COLUMN goal INTEGER");
  } },
  // Plan v2 Q.4 (ADR-0120): a best-of-N sibling attempt names the todo it is an attempt of. The queue never
  // starts such a row on its own: without its live group (after a restart) it is cancelled, so it never lands alone.
  { version: 35, name: "todo best of N attempt", up(db) {
    db.run("ALTER TABLE project_todos ADD COLUMN best_of INTEGER");
  } },
  // Recent work, session resume and project activity share the command event loop.
  // DESC keeps equal timestamps in the same insertion order as the former table scan.
  { version: 36, name: "order history and project activity indexes", up(db) {
    db.run("CREATE INDEX idx_orders_recent ON orders (created_at DESC)");
    db.run("CREATE INDEX idx_orders_folder_recent ON orders (folder, created_at DESC)");
  } },
  { version: 37, name: "verification acceptance digest", up(db) {
    db.run("ALTER TABLE verifications ADD COLUMN acceptance_digest TEXT");
  } },
  { version: 38, name: "golden attempt receipts", up(db) {
    db.run("ALTER TABLE replay_runs ADD COLUMN grade_receipt TEXT");
    db.run("ALTER TABLE replay_runs ADD COLUMN usage_receipt TEXT");
    db.run("CREATE INDEX idx_replay_runs_order ON replay_runs (order_id) WHERE order_id IS NOT NULL");
  } },
  { version: 39, name: "replay attempt provenance", up(db) {
    db.run("ALTER TABLE replay_runs ADD COLUMN kind TEXT CHECK(kind IN ('recorded', 'golden'))");
  } },
  { version: 40, name: "plan version provenance", up(db) {
    db.run("ALTER TABLE plans ADD COLUMN source TEXT CHECK(source IN ('neo', 'external', 'adopted'))");
    db.run("ALTER TABLE plans ADD COLUMN exact_sha256 TEXT");
  } },
];

/** The newest schema version the code knows: a tool that must not migrate compares a db's `user_version` with it. */
export const LATEST_LEDGER_VERSION: number = Math.max(...MIGRATIONS.map((m) => m.version));

/** An interrupted VACUUM can leave a zeroed header and a hot journal. Never
 * reuse a pathname as evidence. Publish only a checked copy, without clobbering
 * an earlier attempt (which might be the only recovery point for that version). */
function migrationBackup(db: Database, path: string, from: number): string {
  const parent = dirname(path);
  const staging = mkdtempSync(join(parent, ".migration-"));
  const file = join(staging, "snapshot.db");
  try {
    db.prepare("VACUUM INTO ?").run(file);
    chmodSync(file, 0o600);
    if (integrityOf(file) !== "ok") throw new Error("migration backup integrity check failed");
    const copy = new Database(file, { readonly: true });
    try {
      const row = copy.query("PRAGMA user_version").get() as { user_version: number };
      if (row.user_version !== from) throw new Error("migration backup schema changed");
    } finally { copy.close(); }
    syncFile(file);
    const base = `${path}.bak-v${from}`;
    const occupied = ["", "-journal", "-wal", "-shm"].some(suffix =>
      lstatSync(base + suffix, { throwIfNoEntry: false }) !== undefined);
    const backup = occupied ? `${base}.${crypto.randomUUID()}` : base;
    linkSync(file, backup);
    syncFile(parent);
    return backup;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Bring `db` up to the newest version. Each migration runs in its own transaction, so earlier good
 *  ones stay applied when a later one throws. Before the first pending migration a file db that
 *  already has tables gets a fresh backup (a unique suffix preserves a prior attempt). A failure throws out: the daemon
 *  treats an unmigratable ledger as unrecoverable, and the message names the backup. Another store with its
 *  own list (the task history, ADR-0067) passes its `label` for the message. */
export function migrate(
  db: Database,
  opts: { path: string; migrations?: Migration[]; label?: string },
): { from: number; to: number; backup?: string } {
  const list = opts.migrations ?? MIGRATIONS;
  const from = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  const pending = list.filter((m) => m.version > from).sort((a, b) => a.version - b.version);
  if (!pending.length && from > Math.max(0, ...list.map(m => m.version))) {
    throw new Error(`${opts.label ?? "ledger"} schema v${from} is newer than this engine supports`);
  }
  const hasTables = (db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n > 0;
  let backup: string | undefined;
  if (pending.length && opts.path !== ":memory:" && opts.path !== "" && hasTables) {
    backup = migrationBackup(db, opts.path, from);
  }
  let expected = from;
  for (const m of pending) {
    try {
      const version = m.version;
      db.transaction(() => {
        const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
        if (current !== expected) throw new Error("schema changed during migration, reopen the store");
        m.up(db);
        db.run(`PRAGMA user_version = ${version}`);
      }).immediate();
      expected = version;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${opts.label ?? "ledger"} migration ${m.version} (${m.name}) failed: ${why}${backup ? ` — backup at ${backup}` : ""}`,
        { cause: err },
      );
    }
  }
  return { from, to: pending.at(-1)?.version ?? from, backup };
}
