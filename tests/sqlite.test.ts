import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite, DEFAULT_SQLITE_BUSY_TIMEOUT_MS } from "../src/engine/sqlite";
import { openLedger } from "../src/engine/ledger";
import { Database } from "bun:sqlite";

const file = () => join(mkdtempSync(join(tmpdir(), "neo-sqlite-")), "t.db");

test("a failed writable open leaves the WAL and shared memory available to recovery", () => {
  for (const options of [{}, { current: { version: 1, label: "fixture" } }]) {
    const path = file();
    const damaged = "not a database ".repeat(512);
    writeFileSync(path, damaged);
    writeFileSync(path + "-wal", "keep WAL");
    writeFileSync(path + "-shm", "keep shared memory");
    expect(() => openSqlite(path, options)).toThrow(/not a database/);
    expect(readFileSync(path, "utf8")).toBe(damaged);
    expect(readFileSync(path + "-wal", "utf8")).toBe("keep WAL");
    expect(readFileSync(path + "-shm", "utf8")).toBe("keep shared memory");
  }
});

test("the header probe cannot choose a stale on-disk version when the WAL is current", () => {
  const path = file() + " ?#وأ";
  const owner = openSqlite(path);
  try {
    owner.run("PRAGMA wal_autocheckpoint = 0");
    owner.run("PRAGMA user_version = 12");
    const maintenance = openSqlite(path, { current: { version: 12, label: "fixture" } });
    expect(maintenance.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
    maintenance.close();
    expect(() => openSqlite(path, { current: { version: 0, label: "fixture" } })).toThrow(/at version 12/);
  } finally { owner.close(); }
});

test("every store opens in WAL mode with a busy timeout", () => {
  const db = openSqlite(file(), { busyTimeoutMs: 1234 });
  expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(1234);
  expect((openSqlite(":memory:").query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
});

test("a locked database is waited on (SQLite's own retry), not failed at once", () => {
  const path = file();
  const a = openSqlite(path);
  a.run("CREATE TABLE t (x INTEGER)");
  const b = openSqlite(path, { busyTimeoutMs: 300 });
  a.run("BEGIN IMMEDIATE");
  a.run("INSERT INTO t VALUES (1)");
  const t0 = performance.now();
  expect(() => b.run("INSERT INTO t VALUES (2)")).toThrow(/locked|busy/i);
  expect(performance.now() - t0).toBeGreaterThanOrEqual(250); // it waited for the lock
  a.run("COMMIT");
  b.run("INSERT INTO t VALUES (2)"); // and the lock gone, the write goes through
  expect((b.query("SELECT count(*) AS n FROM t").get() as { n: number }).n).toBe(2);
});

test("the ledger opens through it", () => {
  const path = file();
  openLedger(path, { busyTimeoutMs: 4321 });
  const db = new Database(path); // a raw handle: WAL is a property of the file, set by the ledger
  expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
});
