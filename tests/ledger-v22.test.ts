// W7 "index the why" (ADR-0099, spec §12): ledger v22. T1 = F.1 + F.2 (migration, feed triggers); T2 = F.3 (methods).
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";
import { openLedger, type Ledger } from "../src/engine/ledger";

const V = 22;
const count = (db: Database, t: string) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("F.1 migration v22", () => {
  test("v22 is the newest migration, named, and follows v21", () => {
    const upTo = MIGRATIONS.filter((x) => x.version <= V);
    const last = upTo.at(-1)!;
    expect(last.version).toBe(V);
    expect(last.name).toBe("index the why");
    expect(upTo.at(-2)!.version).toBe(V - 1);
  });

  test("a v21 ledger with rows migrates with the same counts, a .bak-v21, empty new tables; reopening runs nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-v22-"));
    const path = join(dir, "ledger.db");
    const old = new Database(path);
    migrate(old, { path, migrations: MIGRATIONS.filter((x) => x.version <= V - 1) });
    old.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
    old.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'x', -2, 1)`);
    old.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 's', 2)`);
    old.run(`INSERT INTO incidents (project, folder, fingerprint, source, env, title, first_seen, last_seen, state, opened_at, updated_at) VALUES ('p', '/f', 'fp', 'command', 'dev', 't', 1, 1, 'open', 1, 1)`);
    const tables = ["project_todos", "orders", "outcomes", "incidents"];
    const before = tables.map((t) => count(old, t));
    const feedBefore = count(old, "history_feed");
    old.close();

    const db = new Database(path);
    expect(migrate(db, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V - 1, to: V, backup: `${path}.bak-v${V - 1}` });
    expect(existsSync(`${path}.bak-v${V - 1}`)).toBe(true);
    expect(tables.map((t) => count(db, t))).toEqual(before);
    for (const t of ["run_commits", "corrections"]) expect(count(db, t)).toBe(0);
    const idx = (t: string) => (db.query(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((r) => r.name);
    expect(idx("run_commits")).toEqual(expect.arrayContaining(["idx_run_commits_order", "idx_run_commits_key"]));
    expect(idx("corrections")).toEqual(expect.arrayContaining(["idx_corrections_group", "idx_corrections_project"]));
    // The old incident was written before the triggers existed: the migration adds no feed row.
    expect(count(db, "history_feed")).toBe(feedBefore);
    db.close();

    const again = new Database(path);
    expect(migrate(again, { path, migrations: MIGRATIONS.filter((x) => x.version <= V) })).toEqual({ from: V, to: V, backup: undefined });
    again.close();
  });

  test("run_commits keeps one row per (folder, sha, order); corrections stores no text column", () => {
    const db = new Database(":memory:");
    migrate(db, { path: ":memory:" });
    const ins = `INSERT INTO run_commits (folder, sha, order_id, committed_at, at) VALUES ('/f', 'abc', 'o1', 1, 1)`;
    db.run(ins);
    expect(() => db.run(ins)).toThrow();
    db.run(`INSERT INTO run_commits (folder, sha, order_id, committed_at, at) VALUES ('/f', 'abc', 'o2', 1, 1)`);
    const cols = (db.query(`PRAGMA table_info(corrections)`).all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["kind", "project", "tool", "pattern", "note", "ref", "group_key", "reviewed_at", "review_run", "proposal", "outcome"]));
    expect(cols).not.toContain("text");
  });
});

describe("F.2 change-feed triggers", () => {
  /** A file ledger and a raw handle on the same file. */
  function setup(): { led: Ledger; raw: Database } {
    const path = join(mkdtempSync(join(tmpdir(), "neo-v22f-")), "ledger.db");
    return { led: openLedger(path), raw: new Database(path) };
  }
  const fed = (led: Ledger, fn: () => void) => {
    const after = led.historyFeedBounds().newest;
    fn();
    return led.historyFeed(after, 1000).map(({ tbl, key, op }) => ({ tbl, key, op }));
  };
  const incident = `INSERT INTO incidents (project, folder, fingerprint, source, env, title, first_seen, last_seen, state, opened_at, updated_at) VALUES ('p', '/f', 'fp', 'command', 'dev', 't', 1, 1, 'open', 1, 1)`;
  const cause = `INSERT INTO causes (order_id, project, folder, revision, kind, status, body, recorded_at) VALUES ('o1', 'p', '/f', 1, 'defect', 'suspected', 'because', 1)`;

  test("an incident insert writes one feed row; title or state updates write one each", () => {
    const { led, raw } = setup();
    expect(fed(led, () => raw.run(incident))).toEqual([{ tbl: "incidents", key: "1", op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE incidents SET title = 'new' WHERE id = 1`))).toEqual([{ tbl: "incidents", key: "1", op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE incidents SET state = 'fixed' WHERE id = 1`))).toEqual([{ tbl: "incidents", key: "1", op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE incidents SET title = 'new' WHERE id = 1`))).toEqual([]); // same value
  });

  test("an update of only last_seen, events, users or updated_at writes none", () => {
    const { led, raw } = setup();
    raw.run(incident);
    expect(fed(led, () => raw.run(`UPDATE incidents SET last_seen = 9, events = 5, users = 2, updated_at = 9, sweep_attempts = 1 WHERE id = 1`))).toEqual([]);
  });

  test("the watched incident columns each write one", () => {
    const { led, raw } = setup();
    raw.run(incident);
    for (const set of ["excerpt = 'e'", "env = 'prod'", "cause_id = 3", "fix_sha = 'f'", "fix_order_id = 'o'", "test_path = 't.ts'", "deployed_sha = 'd'", "resolved_at = 5", "reopened_count = 1", "what_changed_from = 'a'", "what_changed_to = 'b'"]) {
      expect(fed(led, () => raw.run(`UPDATE incidents SET ${set} WHERE id = 1`))).toEqual([{ tbl: "incidents", key: "1", op: "u" }]);
    }
  });

  test("a cause insert and markCauseSupported write one each", () => {
    const { led, raw } = setup();
    expect(fed(led, () => raw.run(cause))).toEqual([{ tbl: "causes", key: "1", op: "u" }]);
    expect(fed(led, () => expect(led.markCauseSupported(1, 7, 99)).toBe(true))).toEqual([{ tbl: "causes", key: "1", op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE causes SET body = 'other' WHERE id = 1`))).toEqual([]);
  });

  test("a run_commits insert writes one row keyed folder U+001F sha; trailers_ok updates write one; others none", () => {
    const { led, raw } = setup();
    const key = "/f\u001Fabc";
    expect(fed(led, () => raw.run(`INSERT INTO run_commits (folder, sha, order_id, committed_at, at) VALUES ('/f', 'abc', 'o1', 1, 1)`))).toEqual([{ tbl: "run_commits", key, op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE run_commits SET trailers_ok = 1 WHERE sha = 'abc'`))).toEqual([{ tbl: "run_commits", key, op: "u" }]);
    expect(fed(led, () => raw.run(`UPDATE run_commits SET trailers_ok = 1 WHERE sha = 'abc'`))).toEqual([]);
    expect(fed(led, () => raw.run(`UPDATE run_commits SET at = 5 WHERE sha = 'abc'`))).toEqual([]);
  });
});

describe("F.3 methods", () => {
  const trailers = { trace: ["m4f2"], todo: ["1189"], order: [], plan: ["none"] };
  const rc = (over: Record<string, unknown> = {}) => ({ folder: "/home/p", sha: "a".repeat(40), orderId: "o1", committedAt: 100, at: 200, ...over });

  test("recordRunCommits twice with one (folder, sha, order) keeps one row; returns the rows added", () => {
    const led = openLedger(":memory:");
    expect(led.recordRunCommits([rc({ todoId: 5, threadId: 2, msgId: 9, trailers, trailersOk: true })])).toBe(1);
    expect(led.recordRunCommits([rc({ trailersOk: false })])).toBe(0);
    expect(led.recordRunCommits([])).toBe(0);
    const rows = led.runCommitsForOrder("o1");
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual({ folder: "/home/p", sha: "a".repeat(40), orderId: "o1", todoId: 5, threadId: 2, msgId: 9, committedAt: 100, trailers, trailersOk: true, at: 200 });
  });

  test("an unchecked row has no trailersOk and no trailers key", () => {
    const led = openLedger(":memory:");
    led.recordRunCommits([rc()]);
    const r = led.runCommitsForOrder("o1")[0]!;
    expect("trailersOk" in r).toBe(false);
    expect("trailers" in r).toBe(false);
    expect("todoId" in r).toBe(false);
  });

  test("runCommitsOf returns by (folder, sha), every order that made it; runCommitsForOrder by order, oldest commit first", () => {
    const led = openLedger(":memory:");
    const s1 = "1".repeat(40), s2 = "2".repeat(40), s3 = "3".repeat(40);
    led.recordRunCommits([
      rc({ sha: s2, orderId: "o1", committedAt: 20 }), rc({ sha: s1, orderId: "o1", committedAt: 10 }),
      rc({ sha: s1, orderId: "o2", committedAt: 10 }), rc({ sha: s3, folder: "/home/other", orderId: "o1", committedAt: 5 }),
    ]);
    expect(led.runCommitsOf("/home/p", [s1, s2, "9".repeat(40)]).map((r) => `${r.sha[0]}:${r.orderId}`)).toEqual(["1:o1", "1:o2", "2:o1"]);
    expect(led.runCommitsOf("/home/p", [s3])).toEqual([]);
    expect(led.runCommitsOf("/home/p", [])).toEqual([]);
    expect(led.runCommitsForOrder("o1").map((r) => r.sha[0])).toEqual(["3", "1", "2"]);
    expect(led.runCommitsForOrder("none")).toEqual([]);
  });

  test("recordCorrection stores no text column; correctionsSince reads oldest first, by time and project", () => {
    const path = join(mkdtempSync(join(tmpdir(), "neo-v22c-")), "ledger.db");
    const led = openLedger(path);
    const a = led.recordCorrection({ kind: "deny", project: "p", folder: "/home/p", orderId: "o1", todoId: 3, threadId: 4, msgId: 5, tool: "Bash", pattern: "git push", groupKey: "deny|p|Bash|git push", at: 100 });
    const b = led.recordCorrection({ kind: "typed", project: "p", note: "feedback_x.md", ref: "mem:p/feedback_x.md", groupKey: "text|p", at: 200 });
    const c = led.recordCorrection({ kind: "kill", project: "q", groupKey: "kill|q", at: 300 });
    expect([a, b, c]).toEqual([1, 2, 3]);
    expect(count(new Database(path), "corrections")).toBe(3);
    expect(led.correctionsSince(150).map((r) => r.id)).toEqual([2, 3]);
    expect(led.correctionsSince(0, { project: "p" }).map((r) => r.id)).toEqual([1, 2]);
    expect(led.correctionsSince(0, { limit: 2 }).map((r) => r.id)).toEqual([1, 2]);
    expect(led.correctionsSince(0)[0]).toEqual({ id: 1, kind: "deny", project: "p", folder: "/home/p", orderId: "o1", todoId: 3, threadId: 4, msgId: 5, tool: "Bash", pattern: "git push", groupKey: "deny|p|Bash|git push", at: 100 });
    expect(led.correctionsSince(0)[1]).toMatchObject({ note: "feedback_x.md", ref: "mem:p/feedback_x.md" });
  });

  test("review, link and settle round-trip", () => {
    const led = openLedger(":memory:");
    for (let i = 0; i < 3; i++) led.recordCorrection({ kind: "kill", project: "p", groupKey: "kill|p", at: 10 + i });
    expect(led.markCorrectionsReviewed([1, 2], 77, 500)).toBe(2);
    expect(led.markCorrectionsReviewed([], 77, 500)).toBe(0);
    expect(led.correctionsSince(0).map((r) => [r.id, r.reviewedAt, r.reviewRun])).toEqual([[1, 500, 77], [2, 500, 77], [3, undefined, undefined]]);
    expect(led.linkCorrections([1, 2], "att:9")).toBe(2);
    expect(led.correctionsSince(0)[0]!.proposal).toBe("att:9");
    expect(led.settleCorrections("att:9", "rejected", 600)).toBe(2);
    expect(led.correctionsSince(0).map((r) => r.outcome)).toEqual(["rejected", "rejected", undefined]);
    expect(led.settleCorrections("att:none", "applied", 600)).toBe(0);
  });

  test("lastResultLineAt is the newest result message of the project", () => {
    const led = openLedger(":memory:");
    expect(led.lastResultLineAt("p")).toBeUndefined();
    led.insertMessage({ chatId: 1, role: "assistant", content: "r1", at: 100, project: "p", kind: "result" });
    led.insertMessage({ chatId: 1, role: "assistant", content: "r2", at: 300, project: "p", kind: "result" });
    led.insertMessage({ chatId: 1, role: "assistant", content: "t", at: 400, project: "p", kind: "text" });
    led.insertMessage({ chatId: 1, role: "assistant", content: "r3", at: 500, project: "q", kind: "result" });
    expect(led.lastResultLineAt("p")).toBe(300);
  });

  test("historyRows and historyScan read incidents and causes in key order", () => {
    const path = join(mkdtempSync(join(tmpdir(), "neo-v22h-")), "ledger.db");
    const led = openLedger(path);
    const raw = new Database(path);
    for (const fp of ["a", "b", "c"]) raw.run(`INSERT INTO incidents (project, folder, fingerprint, source, env, title, first_seen, last_seen, state, opened_at, updated_at) VALUES ('p', '/f', '${fp}', 'command', 'dev', 't-${fp}', 1, 1, 'open', 1, 1)`);
    const body = JSON.stringify({ file: "a.ts", line: 3, condition: "c", firstWrongState: "w", whyUpstream: "u", experiment: "e" });
    raw.run(`INSERT INTO causes (order_id, project, folder, revision, kind, status, body, recorded_at) VALUES ('o1', 'p', '/f', 1, 'suspected', 'suspected', '${body}', 1)`);
    raw.run(`INSERT INTO causes (order_id, project, folder, revision, kind, status, body, recorded_at) VALUES ('o1', 'p', '/f', 2, 'suspected', 'suspected', 'not json', 2)`);
    raw.run(`INSERT INTO causes (order_id, project, folder, revision, kind, status, body, recorded_at) VALUES ('o1', 'p', '/f', 3, 'suspected', 'suspected', '${body}', 3)`);
    expect(led.historyRows("incidents", ["3", "1", "99", "x"]).map((r) => [r.key, r.row.title])).toEqual([["1", "t-a"], ["3", "t-c"]]);
    expect(led.historyScan("incidents", undefined, 2).map((r) => r.key)).toEqual(["1", "2"]);
    expect(led.historyScan("incidents", "2", 10).map((r) => r.key)).toEqual(["3"]);
    expect(led.historyScan("incidents", "zz", 10)).toEqual([]);
    // A cause whose body does not parse is invisible, as in every cause reader.
    expect(led.historyScan("causes", undefined, 10).map((r) => r.key)).toEqual(["1", "3"]);
    expect(led.historyRows("causes", ["2"])).toEqual([]);
    expect(led.historyRows("causes", ["1"])[0]!.row).toMatchObject({ id: 1, orderId: "o1", status: "suspected" });
  });

  test("historyRows reads a run_commits row by its feed key", () => {
    const led = openLedger(":memory:");
    led.recordRunCommits([rc({ orderId: "o1", at: 1 }), rc({ orderId: "o2", at: 2 })]);
    const key = `/home/p\u001F${"a".repeat(40)}`;
    const rows = led.historyRows("run_commits", [key]);
    expect(rows.length).toBe(1);
    expect(rows[0]!.row.orderId).toBe("o2"); // the newest record of the commit
    expect(led.historyScan("run_commits", undefined, 10).map((r) => r.key)).toEqual([key]);
  });
});
