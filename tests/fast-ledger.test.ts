// Test databases start from one migrated schema (tests/fast-ledger.ts). It must be the schema that the real migrations make.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_LEDGER_VERSION, migrate } from "../src/engine/ledger-migrations";
import { migrations, realMigrate } from "./fast-ledger";

const dump = (db: Database) => {
  const schema = db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
  return { schema, rows: tables.map((t) => [t, db.query(`SELECT * FROM "${t}"`).all()]), version: db.query("PRAGMA user_version").get() };
};

test("a fresh test ledger equals one that ran every real migration, in memory and in a file", () => {
  const real = new Database(":memory:");
  const want = realMigrate(real, { path: ":memory:" });
  for (const path of [":memory:", join(mkdtempSync(join(tmpdir(), "neo-fast-")), "l.db")]) {
    const fast = new Database(path);
    expect(migrate(fast, { path })).toEqual(want);
    expect(dump(fast)).toEqual(dump(real));
    expect(fast.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  }
  expect(want.to).toBe(LATEST_LEDGER_VERSION);
});

test("fresh ledgers do not run the migrations again; an older one does", () => {
  migrate(new Database(":memory:"), { path: ":memory:" }); // the shared schema exists now
  const before = migrations.runs;
  migrate(new Database(":memory:"), { path: ":memory:" });
  expect(migrations.runs).toBe(before);
  const old = new Database(":memory:");
  old.run("CREATE TABLE kept (x)");
  migrate(old, { path: ":memory:" });
  expect(migrations.runs).toBe(before + 1);
});
