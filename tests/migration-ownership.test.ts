import { afterEach, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";
import { runSweep } from "../tools/threads/sweep";
import { runMisses } from "../tools/catalogue/misses";

const temporary: string[] = [];
function privateDir() {
  const dir = mkdtempSync(join(tmpdir(), "neo-migration-"));
  temporary.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fixture = () => {
  const dir = privateDir();
  const path = join(dir, "ledger.db");
  const db = new Database(path);
  const old = MIGRATIONS.at(-2)!.version;
  migrate(db, { path, migrations: MIGRATIONS.filter(m => m.version <= old) });
  db.run("INSERT INTO orders (id,source,folder,task,chat_id,created_at) VALUES ('first','neo','/demo','draft',1,10)");
  db.close();
  return { dir, path, old, target: path + ".bak-v" + old };
};

for (const [label, command] of [["waiting", runSweep], ["catalogue", runMisses]] as const) {
  test(label + " scheduled checks cannot upgrade the daemon database or change journal mode", () => {
    const {dir,path} = fixture();
    const before = readFileSync(path);
    expect(() => command(["check","--ledger",path])).toThrow("only the engine migrates");
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(["ledger.db"]);
  });
}

test("a tool cannot create a missing ledger", () => {
  const path = join(privateDir(), "missing.db");
  expect(() => openLedger(path, {noMigrate:true})).toThrow();
  expect(existsSync(path)).toBe(false);
});

test("the history evaluator never upgrades its input or changes its journal", () => {
  const dir = privateDir();
  const path = join(dir, "history.db");
  const db = new Database(path);
  db.run("CREATE TABLE harmless(v)");
  db.close();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ history: { dbPath: path } }));
  const before = readFileSync(path);
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../tools/history/eval.ts"), "--modes", "words"], {
    cwd: dir, env: { NEO_DIR: dir, HOME: dir, PATH: process.env.PATH }, timeout: 15_000,
  });
  expect(result.stderr.toString()).toContain("only the engine migrates");
  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(existsSync(path + ".bak-v0")).toBe(false);
});

for (const suffix of ["-wal", "-shm", "-journal"]) {
  for (const main of ["missing", "empty"]) {
    test(`opening with main file ${main} beside ${suffix} preserves the original files`, async () => {
      const { openHistoryStore } = await import("../src/engine/history/store");
      for (const open of [openLedger, openHistoryStore]) {
        const path = join(privateDir(), "interrupted.db");
        if (main === "empty") writeFileSync(path, "");
        writeFileSync(path + suffix, "recovery data");
        expect(() => open(path)).toThrow(/recovery/i);
        expect(readFileSync(path + suffix, "utf8")).toBe("recovery data");
        if (main === "empty") expect(statSync(path).size).toBe(0);
        else expect(existsSync(path)).toBe(false);
      }
    });
  }
}

test("reading a damaged ledger cannot rewrite its shared memory", () => {
  const path = join(privateDir(), "damaged.db");
  writeFileSync(path, "invalid header".repeat(100));
  writeFileSync(path + "-wal", "recovery data");
  writeFileSync(path + "-shm", "original index");
  expect(() => openLedger(path, { readonly: true })).toThrow();
  expect(readFileSync(path + "-shm", "utf8")).toBe("original index");
  expect(readFileSync(path + "-wal", "utf8")).toBe("recovery data");
});

for (const obstacle of ["incomplete","journal","stale","none"]) {
  test("a migration returns a fresh, complete private snapshot with " + obstacle + " at the original name", () => {
    const {dir,path,target,old} = fixture();
    if (obstacle === "incomplete") writeFileSync(target,"short");
    if (obstacle === "journal") writeFileSync(target+"-journal","leftover");
    if (obstacle === "stale") {
      const blank = new Database(target);
      blank.run("CREATE TABLE unrelated(a)");
      blank.run("PRAGMA user_version="+old);
      blank.close();
    }
    const original = existsSync(target) ? readFileSync(target) : null;
    const db = new Database(path);
    try {
      const {backup} = migrate(db, {path});
      if (obstacle === "none") expect(backup).toBe(target);
      else expect(backup).not.toBe(target);
      if (original) expect(readFileSync(target).equals(original)).toBe(true);
      expect(statSync(backup!).mode & 0o777).toBe(0o600);
      const copy = new Database(backup!, { readonly:true });
      try {
        expect(copy.query("PRAGMA integrity_check").get()).toEqual({integrity_check:"ok"});
        expect(copy.query("PRAGMA user_version").get()).toEqual({user_version:old});
        expect(copy.query("SELECT id FROM orders").all()).toEqual([{id:"first"}]);
      } finally { copy.close(); }
      expect(readdirSync(dir).filter(name=>name.startsWith(".migration-"))).toEqual([]);
      expect(migrate(db,{path}).backup).toBeUndefined();
    } finally { db.close(); }
  });
}

test("live history maintenance refuses a mismatched schema without changing the file", async () => {
  const { openHistoryStore } = await import("../src/engine/history/store");
  const path = join(privateDir(), "history.db");
  const db = new Database(path);
  db.run("CREATE TABLE harmless(v)");
  db.close();
  const before = readFileSync(path);
  expect(() => openHistoryStore(path,{noMigrate:true})).toThrow("only the engine migrates");
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(existsSync(path + ".bak-v0")).toBe(false);
});

test("a failed backup cannot advance the schema or expose an unfinished copy", () => {
  const {dir,path,old} = fixture();
  const db = new Database(path);
  try {
    db.run("BEGIN");
    expect(() => migrate(db, {path})).toThrow();
    db.run("ROLLBACK");
    expect(db.query("PRAGMA user_version").get()).toEqual({user_version:old});
    expect(readdirSync(dir)).toEqual(["ledger.db"]);
  } finally { db.close(); }
});

test("concurrent startup cannot replay a stale migration over a newer schema", () => {
  const path = join(privateDir(), "test.db");
  const owner = new Database(path);
  const peer = new Database(path);
  let ran = false;
  try {
    const changes = [{
      // Simulate a competing commit after the initial schema read, before the next write lock.
      get version() { peer.run("PRAGMA user_version=2"); return 1; },
      name: "stale",
      up: () => { ran = true; },
    }];
    expect(() => migrate(owner, { path, migrations: changes })).toThrow("schema changed");
    expect(ran).toBe(false);
    expect(peer.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  } finally { peer.close(); owner.close(); }
});

test("an older engine refuses to run on a newer schema", () => {
  const db = new Database(":memory:");
  try {
    db.run("PRAGMA user_version=2000");
    expect(() => migrate(db, { path: ":memory:" })).toThrow("newer");
  } finally { db.close(); }
});

for (const tool of ["threads/sweep", "catalogue/misses"]) {
  test(tool + " check fails closed without dispatching a worker on a schema mismatch", async () => {
    const { commandGoal } = await import("../src/engine/goal");
    const { runLoop } = await import("../src/engine/loop-runner");
    const { path } = fixture();
    const check = commandGoal({ command: [process.execPath, "--no-env-file", "tools/" + tool + ".ts", "check", "--ledger", path], cwd: process.cwd() });
    let calls = 0;
    const outcome = await runLoop({
      maxIterations: 1, check,
      iterate: async () => { calls++; return { sessionId: "test", summary: "" }; },
    });
    expect(calls).toBe(0);
    expect(outcome).toMatchObject({ met: false, iterations: 0, reason: "stopped" });
    expect(outcome.lastDetail).toContain("unavailable — schema mismatch");
  });
}
