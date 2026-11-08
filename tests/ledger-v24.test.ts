// W5 "hosts and deploys" (ADR-0096, spec §11): ledger v24. AC F.2 = the migration.
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";

const V = 24;
const count = (db: Database, t: string) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
const idx = (db: Database, t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);

const deploy = (state: string, env = "prod", project = "p") =>
  `INSERT INTO deploys (project, folder, env, host, kind, state, manifest, manifest_hash, proposal_key, sha, digests, migration_compat, proposed_by, created_at, updated_at)
   VALUES ('${project}', '/f', '${env}', 'h', 'deploy', '${state}', '{}', 'mh', 'k-${Math.random()}', 's', '{}', 'none', 'operator', 1, 1)`;

describe("F.2 migration v24", () => {
  test("v24 is named and follows v23", () => {
    const m = MIGRATIONS.find((x) => x.version === V)!;
    expect(m.name).toBe("hosts and deploys");
    expect(MIGRATIONS.find((x) => x.version === V - 1)).toBeDefined();
  });

  test("migration 24 upgrades a v23 ledger with rows; backup and reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-v24-"));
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
    for (const t of ["hosts", "deploys", "policy_rules"]) expect(count(db, t)).toBe(0);
    expect(idx(db, "deploys").filter((n) => n.startsWith("idx_")).sort()).toEqual([
      "idx_deploys_active", "idx_deploys_open", "idx_deploys_state", "idx_deploys_target",
    ]);

    db.run(deploy("deploying"));
    expect(() => db.run(deploy("deploying"))).toThrow();
    db.run(deploy("proposed", "stage"));
    expect(() => db.run(deploy("proposed", "stage"))).toThrow();
    // a live row and a proposed row for one target do not collide
    db.run(deploy("live", "dev"));
    db.run(deploy("proposed", "dev"));
    db.close();

    const again = new Database(path);
    expect(migrate(again, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V, to: V, backup: undefined });
    again.close();
  });
});
