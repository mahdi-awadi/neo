// ADR-0114 T7: the candidate finder. Temp git repos and a fake ledger; the real ledger is never opened.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRange, findCandidates, parseArgs, renderCandidates, sqliteCandidateLedger, titleOf, type CandidateLedger,
} from "../tools/replay-candidates";
import type { RunCommitRow, TodoOrderSpan, TodoRow } from "../src/engine/ledger";
import { commit, emptyRepo, gitIn } from "./fixtures/golden/repos";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const BRIEF = "SECRET ORDER TEXT ".repeat(20) + "\nsecond line that must never be printed";

interface Fx { dir: string; ledger: CandidateLedger; shas: string[] }

/** c0 base, c1 = code + test (todo 1), c2 = code only (todo 2), c3 = big code + test (todo 3, quick). */
function fixture(): Fx {
  const r = emptyRepo();
  cleanups.push(r.cleanup);
  const body = (n: number): string => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  const c0 = commit(r.dir, { "src/a.ts": body(1) }, "base", 1_700_000_000);
  const c1 = commit(r.dir, { "src/a.ts": body(3), "tests/a.test.ts": "// t\n" }, "one", 1_700_000_100);
  const c2 = commit(r.dir, { "src/b.ts": body(2) }, "two", 1_700_000_200);
  const c3 = commit(r.dir, { "src/c.ts": body(60), "tests/c.test.ts": "// t\n" }, "three", 1_700_000_300);
  const plan: Array<[number, string, string, string, TodoRow["size"]]> = [
    [1, c0, c1, "o1", "standard"], [2, c1, c2, "o2", "standard"], [3, c2, c3, "o3", "quick"],
  ];
  const todos = new Map<number, TodoRow>();
  const spans = new Map<number, TodoOrderSpan[]>();
  const commits = new Map<string, RunCommitRow[]>();
  for (const [id, base, head, order, size] of plan) {
    todos.set(id, {
      id, project: "p", folder: r.dir, brief: id === 1 ? BRIEF : `Order number ${id}`, workClass: "background", createdBy: "operator",
      execution: "auto", workKind: "bug", acceptance: [], passes: {}, lane: "main", size, sizeBy: "operator", status: "done",
      position: 0, createdAt: 0, attempts: 0,
    } as unknown as TodoRow);
    spans.set(id, [{ orderId: order, source: "operator", createdAt: 1_700_000_000_000, baseSha: base }]);
    commits.set(order, [{ folder: r.dir, sha: head, orderId: order, todoId: id, committedAt: 1 } as RunCommitRow]);
  }
  const ledger: CandidateLedger = {
    todoById: (id) => todos.get(id),
    todoOrderSpans: (id) => spans.get(id) ?? [],
    runCommitsForOrder: (o) => commits.get(o) ?? [],
    doneTodos: (project) => [...todos.values()].filter((t) => t.project === project),
  };
  return { dir: r.dir, ledger, shas: [c0, c1, c2, c3] };
}

function headOf(dir: string): string { return gitIn(dir, ["rev-parse", "HEAD"]).trim(); }
/** Make a merge commit on top of the current head (a side branch from `from`). */
function addMerge(dir: string, from: string): void {
  gitIn(dir, ["checkout", "-q", "-b", "side", from], 1_700_000_400);
  commit(dir, { "side.txt": "s\n" }, "side", 1_700_000_410);
  gitIn(dir, ["checkout", "-q", "main"], 1_700_000_420);
  gitIn(dir, ["merge", "-q", "--no-ff", "-m", "merge", "side"], 1_700_000_430);
}

describe("candidate finder", () => {
  test("groups candidates by size", () => {
    const fx = fixture();
    const found = findCandidates(fx.ledger, "p", { maxLines: 2000 });
    expect(found.map((c) => [c.todoId, c.size])).toEqual([[3, "quick"], [1, "standard"]]);
    const text = renderCandidates(found, false);
    expect(text.indexOf("quick")).toBeLessThan(text.indexOf("standard"));
    expect(found[1]).toMatchObject({ how: "run_commits", commits: 1, testFiles: 1, codeFiles: 1, sizeBy: "operator" });
  });

  test("leaves out a todo with no test change", () => {
    const fx = fixture();
    const ids = findCandidates(fx.ledger, "p", { maxLines: 2000 }).map((c) => c.todoId);
    expect(ids).not.toContain(2);
  });

  test("leaves out a change above max lines", () => {
    const fx = fixture();
    const ids = findCandidates(fx.ledger, "p", { maxLines: 10 }).map((c) => c.todoId);
    expect(ids).toEqual([1]);
  });

  test("titles are at most 60 characters and no brief is printed", () => {
    const fx = fixture();
    const found = findCandidates(fx.ledger, "p", { maxLines: 2000 });
    for (const c of found) expect(c.title.length).toBeLessThanOrEqual(60);
    expect(titleOf(BRIEF).length).toBeLessThanOrEqual(60);
    for (const json of [false, true]) {
      const out = renderCandidates(found, json);
      expect(out).not.toContain("second line");
      expect(out).not.toContain(BRIEF);
    }
  });

  test("a named range is checked for merges and foreign commits", () => {
    const fx = fixture();
    const [c0, c1, , c3] = fx.shas as [string, string, string, string];
    // Todo 1 owns only c1. The range c0..c3 holds two other commits: allowed, with a foreign-commit count.
    const wide = checkRange(fx.ledger, 1, { base: c0, head: c3 }, { maxLines: 2000 });
    if ("reject" in wide) throw new Error(wide.reject);
    expect(wide.foreign).toBe(2);
    const own = checkRange(fx.ledger, 1, { base: c0, head: c1 }, { maxLines: 2000 });
    if ("reject" in own) throw new Error(own.reject);
    expect(own.foreign).toBe(0);
    // A merge commit in the range is rejected.
    addMerge(fx.dir, c1);
    const merged = checkRange(fx.ledger, 1, { base: c0, head: headOf(fx.dir) }, { maxLines: 2000 });
    expect(merged).toEqual({ reject: "the range holds a merge commit" });
  });

  test("the ledger adapter reads a done todo from a read-only database", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-cand-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "l.db");
    const db = new Database(path);
    db.run("CREATE TABLE project_todos (id INTEGER PRIMARY KEY, project TEXT, folder TEXT, brief TEXT, created_by TEXT, status TEXT, size TEXT, size_by TEXT, work_kind TEXT)");
    db.run("CREATE TABLE orders (id TEXT, source TEXT, created_at INTEGER, base_sha TEXT, todo_id INTEGER)");
    db.run("CREATE TABLE outcomes (order_id TEXT, head_sha TEXT, at INTEGER)");
    db.run("CREATE TABLE run_commits (folder TEXT, sha TEXT, order_id TEXT, committed_at INTEGER)");
    db.run("INSERT INTO project_todos VALUES (7, 'p', '/f', 'x', 'operator', 'done', 'quick', 'neo', 'bug')");
    db.run("INSERT INTO project_todos VALUES (8, 'p', '/f', 'y', 'operator', 'queued', 'quick', NULL, 'bug')");
    db.run("INSERT INTO orders VALUES ('o', 'operator', 5, 'abc1234', 7)");
    db.run("INSERT INTO run_commits VALUES ('/f', 'def5678', 'o', 9)");
    db.close();
    const l = sqliteCandidateLedger(path);
    expect(l.doneTodos("p").map((t) => t.id)).toEqual([7]);
    expect(l.todoById(7)).toMatchObject({ size: "quick", sizeBy: "neo", workKind: "bug", folder: "/f" });
    expect(l.todoOrderSpans(7)).toEqual([{ orderId: "o", source: "operator", createdAt: 5, baseSha: "abc1234" }]);
    expect(l.runCommitsForOrder("o").map((c) => c.sha)).toEqual(["def5678"]);
    l.close();
    expect(() => { const w = new Database(path, { readonly: true }); w.run("DELETE FROM project_todos"); }).toThrow();
  });

  test("parseArgs reads the flags", () => {
    expect(parseArgs(["proj", "--max-lines", "50", "--json"])).toMatchObject({ project: "proj", maxLines: 50, json: true });
    expect(parseArgs(["--todo", "3", "--range", "aaaaaaa..bbbbbbb"])).toMatchObject({ todo: 3, range: { base: "aaaaaaa", head: "bbbbbbb" } });
    expect("error" in parseArgs(["--todo", "3"])).toBe(true);
  });
});
