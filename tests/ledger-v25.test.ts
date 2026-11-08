// W6 "cross-project change-sets" (ADR-0103, spec §11): ledger v25. AC F.1 = the migration.
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS, LATEST_LEDGER_VERSION } from "../src/engine/ledger-migrations";

const V = 25;
const count = (db: Database, t: string) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
const idx = (db: Database, t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);

const todo = (status: string, leg: number | null) =>
  `INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position, changeset_leg_id)
   VALUES ('p', '/f', 'b', 'background', 'operator', 1, '${status}', 1, ${leg})`;

describe("F.1 migration v25", () => {
  test("v25 is the newest migration, named, and follows v24", () => {
    const m = MIGRATIONS.find((x) => x.version === V)!;
    expect(m.name).toBe("cross-project change-sets");
    expect(MIGRATIONS.find((x) => x.version === V - 1)).toBeDefined();
    expect(LATEST_LEDGER_VERSION).toBeGreaterThanOrEqual(V);
  });

  test("migration 25 upgrades a v24 ledger with rows; backup, empty tables, leg index, reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-v25-"));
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
    for (const t of ["catalog_versions", "changesets", "changeset_legs", "compat_cells"]) expect(count(db, t)).toBe(0);
    expect((db.query("SELECT changeset_leg_id AS c FROM project_todos").get() as { c: number | null }).c).toBeNull();
    expect(idx(db, "project_todos")).toContain("idx_todos_changeset_leg");
    expect(idx(db, "changeset_legs").filter((n) => n.startsWith("idx_")).sort()).toEqual([
      "idx_changeset_legs_project", "idx_changeset_legs_state",
    ]);

    // one open todo per leg; a failed one plus a new open one is fine
    db.run(todo("queued", 7));
    expect(() => db.run(todo("running", 7))).toThrow();
    db.run(todo("failed", 8));
    db.run(todo("queued", 8));
    db.run(todo("queued", null));
    db.run(todo("queued", null));

    // a leg key is unique within its change-set
    const leg = (cs: number, key: string) =>
      `INSERT INTO changeset_legs (changeset_id, key, seq, project, folder, role, after, state, created_at, updated_at)
       VALUES (${cs}, '${key}', 1, 'p', '/f', 'provider', '[]', 'planned', 1, 1)`;
    db.run(leg(1, "a"));
    expect(() => db.run(leg(1, "a"))).toThrow();
    db.run(leg(2, "a"));
    db.close();

    const again = new Database(path);
    expect(migrate(again, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V, to: V, backup: undefined });
    again.close();
  });
});
