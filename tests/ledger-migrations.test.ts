import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";
import { openLedger } from "../src/engine/ledger";

const version = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

test("a fresh db migrates to the newest version", () => {
  const db = new Database(":memory:");
  const r = migrate(db, { path: ":memory:" });
  expect(r.from).toBe(0);
  expect(r.to).toBe(MIGRATIONS.at(-1)!.version);
  expect(version(db)).toBe(r.to);
});

test("migrate is idempotent", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:" });
  const again = migrate(db, { path: ":memory:" });
  expect(again.from).toBe(again.to);
});

test("a pre-migration ledger (user_version 0, legacy schema) keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const legacy = new Database(path);
  legacy.run(`CREATE TABLE messages (chat_id INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, at INTEGER NOT NULL)`);
  legacy.run(`INSERT INTO messages VALUES (7, 'user', 'hello', 1000), (7, 'assistant', 'hi', 1001)`);
  legacy.close();
  const led = openLedger(path);
  expect(led.conversation(7).map((m) => m.content)).toEqual(["hello", "hi"]);
});

test("a file db that has tables gets a backup before its first pending migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const seed = new Database(path);
  seed.run(`CREATE TABLE backup_sentinel (id TEXT PRIMARY KEY)`);
  seed.close();
  const r = migrate(new Database(path), { path });
  expect(r.backup).toBe(`${path}.bak-v0`);
  expect(existsSync(r.backup!)).toBe(true);
});

test("an empty new file db needs no backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  expect(migrate(new Database(path), { path }).backup).toBeUndefined();
});

test("a failing migration rolls back and throws", () => {
  const db = new Database(":memory:");
  const bad = [...MIGRATIONS, { version: 999, name: "boom", up: () => { throw new Error("boom"); } }];
  expect(() => migrate(db, { path: ":memory:", migrations: bad })).toThrow("boom");
  expect(version(db)).toBe(MIGRATIONS.at(-1)!.version); // the good ones stayed, 999 did not
});

test("a failure names the backup when one was made", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const seed = new Database(path);
  seed.run(`CREATE TABLE orders (id TEXT PRIMARY KEY)`);
  const bad = [{ version: 1, name: "boom", up: () => { throw new Error("boom"); } }];
  expect(() => migrate(seed, { path, migrations: bad })).toThrow(`${path}.bak-v0`);
});

test("migration 6 runs on a ledger that already has its indexes (an intermediate branch build made them)", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((m) => m.version <= 5) });
  db.run(`CREATE INDEX idx_threads_updated ON threads (updated_at DESC, id DESC)`);
  db.run(`CREATE INDEX idx_plans_thread ON plans (thread_id)`);
  expect(() => migrate(db, { path: ":memory:" })).not.toThrow();
  expect(version(db)).toBe(MIGRATIONS.at(-1)!.version);
});

// ADR-0036: a card posted before migration 11 is still redrawn — its message is its decision's message.
test("migration 11 fills each plan's card message from its review decision", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((x) => x.version <= 10) });
  db.run(`INSERT INTO decisions (id, kind, status, question, created_at, decision_chat_id, decision_message_id) VALUES ('d1', 'decision', 'open', 'q', 1, -100, 55)`);
  db.run(`INSERT INTO plans (project, folder, path, title, sha256, status, created_at, updated_at, decision_id) VALUES ('g', '/f', 'p.md', 't', 's', 'sent', 1, 1, 'd1')`);
  db.run(`INSERT INTO plans (project, folder, path, title, sha256, status, created_at, updated_at) VALUES ('g', '/f', 'q.md', 't', 's', 'draft', 1, 1)`);
  migrate(db, { path: ":memory:" });
  expect(db.query(`SELECT path, card_chat_id, card_message_id FROM plans ORDER BY path`).all()).toEqual([
    { path: "p.md", card_chat_id: -100, card_message_id: 55 },
    { path: "q.md", card_chat_id: null, card_message_id: null },
  ]);
});

// ADR-0043: project notes ride on attention items — four nullable columns and a sender index.
test("migration 12 adds the project-note columns and keeps old attention rows", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((x) => x.version <= 11) });
  db.run(
    `INSERT INTO attention_items (project, folder, source, kind, key, title, severity, first_seen, last_seen) VALUES ('p', '/f', 'git', 'dirty', 'k', 't', 'normal', 1, 1)`,
  );
  migrate(db, { path: ":memory:" });
  expect(version(db)).toBeGreaterThanOrEqual(12);
  expect(db.query(`SELECT from_project, cause_msg_id, resolution, acked_at FROM attention_items`).get()).toEqual({
    from_project: null, cause_msg_id: null, resolution: null, acked_at: null,
  });
  const idx = db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_attention_from'`).get();
  expect(idx).toEqual({ name: "idx_attention_from" });
});

// ADR-0050 rev. 2: questions and live notes ride on attention items too — three nullable columns and
// an index for the live-delivery read. Checked v12 → v13 on a copy of a file ledger.
test("migration 13 adds answer, delivered_at and from_session, and the (source, delivered_at) index, on a copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v12 = new Database(path);
  migrate(v12, { path, migrations: MIGRATIONS.filter((x) => x.version <= 12) });
  v12.run(
    `INSERT INTO attention_items (project, folder, source, kind, key, title, severity, first_seen, last_seen, from_project) VALUES ('p', '/f', 'note', 'note_fyi', 'q:D1', 't', 'normal', 1, 1, 'q')`,
  );
  v12.close();
  const copy = join(dir, "copy.db");
  copyFileSync(path, copy);
  const db = new Database(copy);
  const r = migrate(db, { path: copy });
  expect(r.from).toBe(12);
  expect(version(db)).toBeGreaterThanOrEqual(13);
  expect(db.query(`SELECT answer, delivered_at, from_session FROM attention_items`).get()).toEqual({ answer: null, delivered_at: null, from_session: null });
  const idx = db.query(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_attention_delivery'`).get() as { sql: string } | null;
  expect(idx?.sql).toContain("(source, delivered_at)");
  db.close();
  const [row] = openLedger(copy).attentionRows("p", "note");
  expect(row).toBeDefined();
  expect(row!.answer).toBeUndefined();
  expect(row!.deliveredAt).toBeUndefined();
  expect(row!.fromSession).toBeUndefined();
});

// ADR-0057: side lanes — a todo's lane and kind; an old row reads as the main lane.
test("migration 14 adds lane and lane_kind to project_todos; old rows read as the main lane", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v13 = new Database(path);
  migrate(v13, { path, migrations: MIGRATIONS.filter((x) => x.version <= 13) });
  v13.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  const before = (v13.query(`SELECT count(*) AS n FROM project_todos`).get() as { n: number }).n;
  v13.close();
  const db = new Database(path);
  expect(migrate(db, { path }).from).toBe(13);
  expect((db.query(`SELECT count(*) AS n FROM project_todos`).get() as { n: number }).n).toBe(before);
  expect(db.query(`SELECT lane, lane_kind FROM project_todos`).get()).toEqual({ lane: "main", lane_kind: null });
  db.close();
  const [t] = openLedger(path).listTodos({});
  expect(t!.lane).toBe("main");
  expect(t!.laneKind).toBeUndefined();
});

test("migration 15 adds attention facts and todo summaries; old rows read without them (ADR-0059)", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v14 = new Database(path);
  migrate(v14, { path, migrations: MIGRATIONS.filter((x) => x.version <= 14) });
  v14.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v14.run(`INSERT INTO attention_items (project, folder, source, kind, key, title, severity, first_seen, last_seen) VALUES ('p', '/f', 'git', 'stale_branch', 'feat/x', 'feat/x: no commit for 26 days, not merged into main', 'normal', 1, 1)`);
  v14.close();
  const db = new Database(path);
  expect(migrate(db, { path }).from).toBe(14);
  expect(db.query(`SELECT summary FROM project_todos`).get()).toEqual({ summary: null });
  expect(db.query(`SELECT facts FROM attention_items`).get()).toEqual({ facts: null });
  db.close();
  const led = openLedger(path);
  expect(led.listTodos({})[0]!.summary).toBeUndefined();
  const [row] = led.attentionRows("p", "git");
  expect(row!.facts).toBeUndefined();
  // New rows carry them; an upsert refreshes the facts; bad JSON reads as none, never a throw.
  const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", summary: "Review PR #31" }, 2);
  expect(led.todoById(t.id)!.summary).toBe("Review PR #31");
  led.updateTodo(t.id, { summary: "Merge PR #31" });
  expect(led.todoById(t.id)!.summary).toBe("Merge PR #31");
  const id = led.insertAttention({ project: "p", folder: "/f", source: "git", kind: "stale_branch", key: "feat/y", title: "t", severity: "normal", facts: { branch: "feat/y", days: 26, base: "main" } }, 3);
  expect(led.attentionById(id)!.facts).toEqual({ branch: "feat/y", days: 26, base: "main" });
  led.updateAttention(id, { facts: "{not json" });
  expect(led.attentionById(id)!.facts).toBeUndefined();
});

test("migration 16 adds the pins table; pins round-trip, unpin is kept, clear removes (ADR-0065)", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v15 = new Database(path);
  migrate(v15, { path, migrations: MIGRATIONS.filter((x) => x.version <= 15) });
  v15.close();
  const db = new Database(path);
  expect(migrate(db, { path }).from).toBe(15);
  expect(version(db)).toBeGreaterThanOrEqual(16);
  db.close();
  const led = openLedger(path);
  expect(led.listPins()).toEqual([]);
  led.setPin("att:7", "pinned", 10);
  led.setPin("dec:abc", "unpinned", 11);
  led.setPin("att:7", "pinned", 12); // re-pin: one row, newest time
  expect(led.listPins()).toEqual([
    { ref: "att:7", state: "pinned", at: 12 },
    { ref: "dec:abc", state: "unpinned", at: 11 },
  ]);
  led.setPin("att:7", null, 13);
  expect(led.listPins()).toEqual([{ ref: "dec:abc", state: "unpinned", at: 11 }]);
});

// ADR-0067 Decision 4: the task history's change feed — a table and AFTER triggers on the source tables.
test("migration 17 adds the history feed and its triggers to a v16 ledger with rows; backup and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v16 = new Database(path);
  migrate(v16, { path, migrations: MIGRATIONS.filter((x) => x.version <= 16) });
  v16.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'build it', -2, 1)`);
  v16.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 'built', 2)`);
  v16.run(`INSERT INTO messages (chat_id, role, content, at, kind) VALUES (1, 'user', 'please build', 1, 'text'), (-2, 'assistant', 'working', 2, 'text')`);
  v16.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v16.run(`INSERT INTO decisions (id, kind, question, status, created_at) VALUES ('d1', 'decision', 'q', 'open', 1)`);
  const before = (db: Database) =>
    ["orders", "outcomes", "messages", "project_todos", "decisions"].map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const rowsBefore = before(v16);
  v16.close();

  const db = new Database(path);
  const upTo17 = MIGRATIONS.filter((x) => x.version <= 17);
  const r = migrate(db, { path, migrations: upTo17 });
  expect(r.from).toBe(16);
  expect(r.to).toBe(17);
  expect(r.backup).toBe(`${path}.bak-v16`);
  expect(existsSync(`${path}.bak-v16`)).toBe(true);
  expect(before(db)).toEqual(rowsBefore);
  // The feed starts empty: the history backfill reads the existing rows, the migration copies none.
  expect(db.query(`SELECT count(*) AS n FROM history_feed`).get()).toEqual({ n: 0 });
  const cols = (db.query(`PRAGMA table_info(history_feed)`).all() as Array<{ name: string; notnull: number; pk: number }>).map((c) => [c.name, c.notnull, c.pk]);
  expect(cols).toEqual([["id", 0, 1], ["tbl", 1, 0], ["key", 1, 0], ["op", 1, 0], ["at", 1, 0]]);
  const triggers = (db.query(`SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'history_feed_%'`).all() as Array<{ tbl_name: string }>).map((t) => t.tbl_name);
  expect(new Set(triggers)).toEqual(new Set(["orders", "outcomes", "project_todos", "plans", "attention_items", "decisions", "messages"]));
  expect(triggers.length).toBe(17);
  db.close();

  // Reopening runs nothing again; the backup is not rewritten; writes now feed.
  const again = new Database(path);
  expect(migrate(again, { path, migrations: upTo17 })).toEqual({ from: 17, to: 17, backup: undefined });
  again.close();
  const led = openLedger(path);
  led.recordOrder({ id: "o2", source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 3 });
  expect(led.historyFeed(0, 10).map((f) => [f.tbl, f.key, f.op])).toEqual([["orders", "o2", "u"]]);
});

// ADR-0072 spec §11: a todo has a size; rows made before v18 are big, set by nobody (read as Neo).
test("migration 18 adds the todo size columns to a v17 ledger with rows; backup and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v17 = new Database(path);
  migrate(v17, { path, migrations: MIGRATIONS.filter((x) => x.version <= 17) });
  v17.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v17.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'build it', -2, 1)`);
  const counts = (db: Database) => ["project_todos", "orders", "history_feed"].map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const rowsBefore = counts(v17);
  v17.close();

  const db = new Database(path);
  const upTo18 = MIGRATIONS.filter((x) => x.version <= 18);
  const r = migrate(db, { path, migrations: upTo18 });
  expect(r).toEqual({ from: 17, to: 18, backup: `${path}.bak-v17` });
  expect(existsSync(`${path}.bak-v17`)).toBe(true);
  expect(counts(db)).toEqual(rowsBefore);
  expect(db.query(`SELECT size, size_by, size_up FROM project_todos`).get()).toEqual({ size: "big", size_by: null, size_up: null });
  db.close();

  const again = new Database(path);
  expect(migrate(again, { path, migrations: upTo18 })).toEqual({ from: 18, to: 18, backup: undefined });
  again.close();
  const [t] = openLedger(path).listTodos({});
  expect(t!.size).toBe("big");
  expect(t!.sizeBy).toBeUndefined();
  expect(t!.sizeUp).toBeUndefined();
});

// ADR-0086 spec §9: causes, incidents, loop runs, the todo's incident link and four loop_state columns.
test("migration 20 upgrades a v19 ledger with rows; backup and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v19 = new Database(path);
  migrate(v19, { path, migrations: MIGRATIONS.filter((x) => x.version <= 19) });
  v19.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v19.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'x', -2, 1)`);
  v19.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 's', 2)`);
  v19.run(`INSERT INTO loop_state (name, enabled) VALUES ('l1', 1)`);
  const tables = ["project_todos", "orders", "outcomes", "loop_state"];
  const counts = (db: Database) => tables.map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const rowsBefore = counts(v19);
  v19.close();

  const db = new Database(path);
  const upTo20 = MIGRATIONS.filter((x) => x.version <= 20);
  expect(migrate(db, { path, migrations: upTo20 })).toEqual({ from: 19, to: 20, backup: `${path}.bak-v19` });
  expect(existsSync(`${path}.bak-v19`)).toBe(true);
  expect(counts(db)).toEqual(rowsBefore);
  for (const t of ["causes", "incidents", "loop_runs"]) {
    expect((db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n).toBe(0);
  }
  expect(db.query(`SELECT incident_id FROM project_todos`).get()).toEqual({ incident_id: null });
  expect(db.query(`SELECT observe, quiet_runs, cap_notice_day, gate_notice_day FROM loop_state`).get()).toEqual({
    observe: null, quiet_runs: 0, cap_notice_day: null, gate_notice_day: null,
  });
  const inc = `INSERT INTO incidents (project, folder, fingerprint, source, env, title, first_seen, last_seen, state, opened_at, updated_at) VALUES ('p', '/f', 'fp', 'command', 'dev', 't', 1, 1, 'open', 1, 1)`;
  db.run(inc);
  expect(() => db.run(inc)).toThrow();
  const idx = (t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);
  expect(idx("causes")).toEqual(expect.arrayContaining(["idx_causes_order", "idx_causes_todo"]));
  expect(idx("incidents")).toContain("idx_incidents_state");
  expect(idx("project_todos")).toContain("idx_todos_incident");
  expect(idx("loop_runs")).toEqual(expect.arrayContaining(["idx_loop_runs_loop", "idx_loop_runs_folder"]));
  db.close();

  const again = new Database(path);
  expect(migrate(again, { path, migrations: upTo20 })).toEqual({ from: 20, to: 20, backup: undefined });
  again.close();
  expect(openLedger(path).listTodos({}).length).toBe(1);
});

// ADR-0097 spec §12 (F.1): PR links, PR events, the todo's PR round and the head index.
test("migration 21 upgrades a v20 ledger with rows; backup, empty tables, NULL columns, unique round, reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-mig-"));
  const path = join(dir, "ledger.db");
  const v20 = new Database(path);
  migrate(v20, { path, migrations: MIGRATIONS.filter((x) => x.version <= 20) });
  v20.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v20.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'x', -2, 1)`);
  v20.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 's', 2)`);
  const tables = ["project_todos", "orders", "outcomes"];
  const counts = (db: Database) => tables.map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const rowsBefore = counts(v20);
  v20.close();

  const db = new Database(path);
  const upTo21 = MIGRATIONS.filter((x) => x.version <= 21);
  expect(migrate(db, { path, migrations: upTo21 })).toEqual({ from: 20, to: 21, backup: `${path}.bak-v20` });
  expect(existsSync(`${path}.bak-v20`)).toBe(true);
  expect(counts(db)).toEqual(rowsBefore);
  for (const t of ["pr_links", "pr_events"]) {
    expect((db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n).toBe(0);
  }
  expect(db.query(`SELECT pr_link_id, pr_round FROM project_todos`).get()).toEqual({ pr_link_id: null, pr_round: null });

  const link = `INSERT INTO pr_links (repo, number, project, folder, origin, title, url, head_branch, base_branch, state, created_at, updated_at) VALUES ('o/r', 1, 'p', '/f', 'agent', 't', 'u', 'h', 'main', 'open', 1, 1)`;
  db.run(link);
  expect(() => db.run(link)).toThrow();
  expect(db.query(`SELECT rounds, head_sha, notice_claimed_at, delivered_round, rounds_base FROM pr_links`).get()).toEqual({ rounds: 0, head_sha: null, notice_claimed_at: null, delivered_round: 0, rounds_base: 0 });
  const ev = `INSERT INTO pr_events (link_id, key, kind, state, seen_at) VALUES (1, 'ci:a:1', 'ci', 'new', 1)`;
  db.run(ev);
  expect(() => db.run(ev)).toThrow();

  const todo = (round: number, link: number | null) =>
    `INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position, pr_link_id, pr_round) VALUES ('p', '/f', 'b', 'background', 'engine', 1, 'queued', 2, ${link ?? "NULL"}, ${round})`;
  db.run(todo(1, 1));
  expect(() => db.run(todo(1, 1))).toThrow();
  db.run(todo(2, 1));
  db.run(todo(2, 1).replace("pr_round)", "pr_round, pr_cont)").replace(/, 2\)$/, ", 2, 1)")); // a continuation (pr_cont) may repeat the pair
  db.run(todo(1, null)); // a todo with no link may repeat a round number
  db.run(todo(1, null));
  const idx = (t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);
  expect(idx("pr_links")).toContain("idx_pr_links_state");
  expect(idx("pr_events")).toContain("idx_pr_events_state");
  expect(idx("project_todos")).toContain("idx_todos_pr_round");
  expect(idx("outcomes")).toContain("idx_outcomes_head");
  db.close();

  const again = new Database(path);
  expect(migrate(again, { path, migrations: upTo21 })).toEqual({ from: 21, to: 21, backup: undefined });
  again.close();
});

test("v28 preserves v27 todo rows, defaults and migration rollback", () => {
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter(m => m.version <= 27) });
  for (const [id,status] of ["queued", "running", "failed"].entries()) {
    db.query(`INSERT INTO project_todos (project,folder,brief,work_class,created_by,created_at,status,position) VALUES ('p','/p',?,'background','company',?,?,?)`).run(`t${id}`,id,status,id);
  }
  const original = db.query(`SELECT id,brief,status FROM project_todos ORDER BY id`).all();
  const v28 = MIGRATIONS.find(m => m.version === 28)!;
  expect(() => migrate(db, { path: ":memory:", migrations: [{...v28,up: d => { v28.up(d); throw new Error("injected v28"); }}] })).toThrow("injected v28");
  expect(version(db)).toBe(27);
  expect((db.query(`PRAGMA table_info(project_todos)`).all() as Array<{ name: string }>).some(c => c.name === "execution")).toBe(false);
  migrate(db, {path:":memory:"});
  expect(db.query(`SELECT id,brief,status FROM project_todos ORDER BY id`).all()).toEqual(original);
  expect(db.query(`SELECT execution,continuation_of FROM project_todos ORDER BY id`).all()).toEqual(Array(3).fill({execution:"auto",continuation_of:null}));
  expect(migrate(db, {path:":memory:"}).from).toBe(MIGRATIONS.at(-1)!.version);
});

test("v29 upgrades v27 and v28 and preserves migration rollback",()=>{
 for(const from of [27,28]) {
  const db=new Database(":memory:");
  migrate(db,{path:":memory:",migrations:MIGRATIONS.filter(m=>m.version<=from)});
  const before=db.query(`SELECT name,sql FROM sqlite_master ORDER BY name`).all();
  const migration=MIGRATIONS.find(m=>m.version===29)!;
  expect(()=>migrate(db,{path:":memory:",migrations:[{...migration,up:d=>{migration.up(d);throw Error("rollback29")}}]})).toThrow("rollback29");
  expect(version(db)).toBe(from);expect(db.query(`SELECT name,sql FROM sqlite_master ORDER BY name`).all()).toEqual(before);
  expect(migrate(db,{path:":memory:"}).to).toBe(MIGRATIONS.at(-1)!.version);
  expect(db.query(`SELECT count(*) n FROM workspace_consumers`).get()).toEqual({n:0});
  expect(db.query(`PRAGMA foreign_key_list(workspace_consumers)`).all()).toHaveLength(6);
 }
});

test('v30 adds indexed owned plan and queue admission reads atomically without rewriting older migrations',()=>{
 const db=new Database(':memory:');migrate(db,{path:':memory:',migrations:MIGRATIONS.filter(m=>m.version<=29)});
 const migration=MIGRATIONS.find(m=>m.version===30)!,before=db.query('SELECT name,sql FROM sqlite_master ORDER BY name').all();
 expect(()=>migrate(db,{path:':memory:',migrations:[{...migration,up:d=>{migration.up(d);throw Error('rollback30');}}]})).toThrow('rollback30');
 expect(version(db)).toBe(29);expect(db.query('SELECT name,sql FROM sqlite_master ORDER BY name').all()).toEqual(before);
 migrate(db,{path:':memory:'});for(const name of ['idx_plans_owned_order_status','idx_orders_workspace_plan_source','idx_todos_running_admission','idx_orders_pending_finalization_folder'])expect(db.query('SELECT name FROM sqlite_master WHERE type=\'index\' AND name=?').get(name)).toEqual({name});db.close();
});

test("v31 upgrades v30 and rolls back on an injected error",()=>{
 const db=new Database(":memory:");migrate(db,{path:":memory:",migrations:MIGRATIONS.filter(m=>m.version<=30)});
 const migration=MIGRATIONS.find(m=>m.version===31)!,before=db.query("SELECT name,sql FROM sqlite_master ORDER BY name").all();
 expect(()=>migrate(db,{path:":memory:",migrations:[{...migration,up:d=>{migration.up(d);throw Error("rollback31");}}]})).toThrow("rollback31");
 expect(version(db)).toBe(30);expect(db.query("SELECT name,sql FROM sqlite_master ORDER BY name").all()).toEqual(before);
 migrate(db,{path:":memory:"});
 const cols=(t:string)=>(db.query(`PRAGMA table_info(${t})`).all() as Array<{name:string}>).map(c=>c.name);
 expect(cols("replay_entries")).toEqual(expect.arrayContaining(["kind","head_sha","overlay"]));
 expect(cols("replay_runs")).toEqual(expect.arrayContaining(["grade","grade_json"]));
 expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_replay_runs_harness'").get()).toEqual({name:"idx_replay_runs_harness"});
 db.close();
});

test("v31 keeps old replay rows as recorded",()=>{
 const db=new Database(":memory:");migrate(db,{path:":memory:",migrations:MIGRATIONS.filter(m=>m.version<=30)});
 db.run("INSERT INTO replay_entries (cohort,todo_id,label,project,folder,work_kind,size,brief,base_sha,policy_hash,verify_mode,recorded,added_at) VALUES ('c',1,'l','p','/f','k','s','b','sha','ph','m','{}',1)");
 migrate(db,{path:":memory:"});
 expect(db.query("SELECT kind,head_sha,overlay FROM replay_entries").get()).toEqual({kind:"recorded",head_sha:null,overlay:null});
 db.close();
});

test("v32 → v33 keeps counts, writes .bak-v32, reopen is a no-op", () => {
 const dir=mkdtempSync(join(tmpdir(),"neo-v33-")),path=join(dir,"ledger.db");
 const db=new Database(path);migrate(db,{path,migrations:MIGRATIONS.filter(m=>m.version<=32)});
 db.run("INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1','neo','/f','x',-2,1)");
 db.run("INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1','done','s',2)");
 db.close();
 const db2=new Database(path);
 const upTo33=MIGRATIONS.filter(m=>m.version<=33);
 expect(migrate(db2,{path,migrations:upTo33})).toEqual({from:32,to:33,backup:`${path}.bak-v32`});
 expect(existsSync(`${path}.bak-v32`)).toBe(true);
 expect((db2.query("SELECT count(*) n FROM orders").get() as {n:number}).n).toBe(1);
 expect((db2.query("SELECT count(*) n FROM outcomes").get() as {n:number}).n).toBe(1);
 expect((db2.query("SELECT count(*) n FROM review_findings").get() as {n:number}).n).toBe(0);
 for(const n of ["idx_review_findings_scope","idx_review_findings_created"])expect(db2.query("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(n)).toEqual({name:n});
 expect(migrate(db2,{path,migrations:upTo33})).toEqual({from:33,to:33,backup:undefined});
 db2.close();
});

test("v33 → v34 adds the todo goal column (plan v2 T.4): old rows read as no goal, reopen is a no-op", () => {
 const dir=mkdtempSync(join(tmpdir(),"neo-v34-")),path=join(dir,"ledger.db");
 const db=new Database(path);migrate(db,{path,migrations:MIGRATIONS.filter(m=>m.version<=33)});
 db.run("INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p','/f','b','interactive','operator',1,'queued',1)");
 db.close();
 const db2=new Database(path);
 const upTo34=MIGRATIONS.filter(m=>m.version<=34);
 expect(migrate(db2,{path,migrations:upTo34})).toEqual({from:33,to:34,backup:`${path}.bak-v33`});
 expect(db2.query("SELECT goal, execution FROM project_todos").get()).toEqual({goal:null,execution:"auto"});
 expect(migrate(db2,{path,migrations:upTo34})).toEqual({from:34,to:34,backup:undefined});
 db2.close();
});

test("v34 → v35 adds the todo best_of column (ADR-0120): old rows are not sibling attempts, reopen is a no-op", () => {
 const dir=mkdtempSync(join(tmpdir(),"neo-v35-")),path=join(dir,"ledger.db");
 const db=new Database(path);migrate(db,{path,migrations:MIGRATIONS.filter(m=>m.version<=34)});
 db.run("INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p','/f','b','interactive','operator',1,'queued',1)");
 db.close();
 const db2=new Database(path), migrations=MIGRATIONS.filter(m=>m.version<=35);
 expect(migrate(db2,{path,migrations})).toEqual({from:34,to:35,backup:`${path}.bak-v34`});
 expect(db2.query("SELECT best_of FROM project_todos").get()).toEqual({best_of:null});
 expect(migrate(db2,{path,migrations})).toEqual({from:35,to:35,backup:undefined});
 db2.close();
});

test("v36 accelerates recent orders and resume lookups without changing selection on tied timestamps", () => {
  const path = join(mkdtempSync(join(tmpdir(), "neo-v36-")), "ledger.db");
  const db = new Database(path);
  try {
    migrate(db, { path, migrations: MIGRATIONS.filter(m => m.version <= 35) });
    for (const id of ["other", "first", "later"]) {
      db.run("INSERT INTO orders (id,source,folder,task,chat_id,created_at,sdk_session_id) VALUES (?,'neo','/demo','task',?,10,?)",
        [id, id === "other" ? 9 : 1, id]);
    }
    const queries = [
      "SELECT id, task FROM orders ORDER BY created_at DESC LIMIT 2",
      "SELECT sdk_session_id FROM orders WHERE folder='/demo' AND chat_id=1 AND sdk_session_id IS NOT NULL AND sdk_session_id!='' ORDER BY created_at DESC LIMIT 1",
      "SELECT max(created_at) FROM orders WHERE folder='/demo'",
    ];
    const read = () => queries.map(sql => db.query(sql).all());
    const before = read();
    const migrations = MIGRATIONS.filter(m => m.version <= 36);
    expect(migrate(db, { path, migrations })).toEqual({from:35,to:36,backup:path+".bak-v35"});
    expect(read()).toEqual(before);
    for (const sql of queries) {
      const plan = JSON.stringify(db.query("EXPLAIN QUERY PLAN " + sql).all());
      expect(plan).toContain("idx_orders_");
      expect(plan).not.toContain("TEMP B-TREE");
    }
    expect(migrate(db, {path,migrations}).backup).toBeUndefined();
  } finally { db.close(); }
});
