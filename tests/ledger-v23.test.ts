// W4 "efficiency" (ADR-0090, spec §12): ledger v23. F.1 = the migration.
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";

const V = 23;
const count = (db: Database, t: string) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
const idx = (db: Database, t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);

describe("F.1 migration v23", () => {
  test("v23 is the newest migration, named, and follows v22", () => {
    const upTo = MIGRATIONS.filter((x) => x.version <= V);
    const last = upTo.at(-1)!;
    expect(last.version).toBe(V);
    expect(last.name).toBe("efficiency");
    expect(upTo.at(-2)!.version).toBe(V - 1);
  });

  test("migration 23 upgrades a v22 ledger with rows; backup and reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-v23-"));
    const path = join(dir, "ledger.db");
    const old = new Database(path);
    migrate(old, { path, migrations: MIGRATIONS.filter((x) => x.version <= V - 1) });
    old.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
    old.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'x', -2, 1)`);
    old.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 's', 2)`);
    const tables = ["project_todos", "orders", "outcomes"];
    const before = tables.map((t) => count(old, t));
    old.close();

    const db = new Database(path);
    expect(migrate(db, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V - 1, to: V, backup: `${path}.bak-v${V - 1}` });
    expect(existsSync(`${path}.bak-v${V - 1}`)).toBe(true);
    expect(tables.map((t) => count(db, t))).toEqual(before);
    for (const t of ["spend", "transcript_archives", "replay_entries", "replay_runs"]) expect(count(db, t)).toBe(0);
    const names = [...idx(db, "spend"), ...idx(db, "transcript_archives"), ...idx(db, "replay_runs")].filter((n) => n.startsWith("idx_"));
    expect(names.sort()).toEqual([
      "idx_replay_runs_cohort", "idx_replay_runs_state",
      "idx_spend_at", "idx_spend_loop_run", "idx_spend_order", "idx_spend_replay_run", "idx_spend_session", "idx_spend_w5h", "idx_spend_w7d",
      "idx_tarch_at", "idx_tarch_session",
    ]);
    const ins = `INSERT INTO replay_entries (cohort, todo_id, label, project, folder, work_kind, size, brief, base_sha, policy_hash, verify_mode, recorded, added_at) VALUES ('c', 1, 'l', 'p', '/f', 'k', 'quick', 'b', 's', 'h', 'off', '{}', 1)`;
    db.run(ins);
    expect(() => db.run(ins)).toThrow();
    db.close();

    const again = new Database(path);
    expect(migrate(again, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V, to: V, backup: undefined });
    again.close();
  });
});
