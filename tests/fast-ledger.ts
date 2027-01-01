// Test databases start from one migrated schema. A new ledger runs every migration since version 1 (about 0.1 s in memory,
// 0.6 s in a file), and the tests make thousands. Each test process runs the real migrations once, and a later empty
// database gets a copy of the result in one transaction. A database that holds anything, or a caller with its own list of
// migrations, takes the real path. Neo itself does not use this. NEO_TEST_REAL_MIGRATIONS=1 turns it off.
import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import * as real from "../src/engine/ledger-migrations";

const actual = { ...real };
export const realMigrate: typeof real.migrate = actual.migrate;
/** How often the real migrations ran in this process. */
export const migrations = { runs: 0 };

const name = (s: string) => `"${s.replaceAll('"', '""')}"`;
let statements: string[] | undefined;
let rows: Array<{ sql: string; values: unknown[][] }> = [];
let result: ReturnType<typeof real.migrate>;

function build(): string[] {
  const db = new Database(":memory:");
  migrations.runs++;
  result = realMigrate(db, { path: ":memory:" });
  const master = db.query("SELECT type, name, sql FROM sqlite_master ORDER BY rowid").all() as Array<{ type: string; name: string; sql: string | null }>;
  // A full-text table makes its own helper tables, named after it.
  const virtual = master.filter((e) => /^CREATE VIRTUAL/i.test(e.sql ?? "")).map((e) => e.name);
  const all = master.filter((e) => !(e.type === "table" && virtual.some((v) => e.name.startsWith(`${v}_`))));
  rows = all.filter((e) => e.type === "table" && !virtual.includes(e.name)).flatMap((e) => {
    const values = db.query(`SELECT * FROM ${name(e.name)}`).values() as unknown[][];
    return values.length ? [{ sql: `INSERT INTO ${name(e.name)} VALUES (${values[0]!.map(() => "?").join(",")})`, values }] : [];
  });
  db.close();
  // The real migration ends with a rebuilt search index, which also writes its counters.
  const rebuild = virtual.map((v) => `INSERT INTO ${name(v)} (${name(v)}) VALUES ('rebuild')`);
  return [...all.flatMap((e) => (e.sql && !e.name.startsWith("sqlite_") ? [e.sql] : [])), ...rebuild];
}

const migrate: typeof real.migrate = (db, opts) => {
  const empty = !opts.migrations
    && (db.query("PRAGMA user_version").get() as { user_version: number }).user_version === 0
    && (db.query("SELECT count(*) AS n FROM sqlite_master").get() as { n: number }).n === 0;
  if (!empty) {
    migrations.runs++;
    return realMigrate(db, opts);
  }
  statements ??= build();
  db.transaction(() => {
    db.exec(statements!.join(";\n"));
    for (const r of rows) for (const v of r.values) db.query(r.sql).run(...(v as never[]));
    db.run(`PRAGMA user_version = ${result.to}`);
  }).immediate();
  return { ...result };
};

if (process.env.NEO_TEST_REAL_MIGRATIONS !== "1") mock.module("../src/engine/ledger-migrations", () => ({ ...actual, migrate }));
