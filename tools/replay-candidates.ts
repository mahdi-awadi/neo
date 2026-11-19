// Golden candidate finder (ADR-0114, spec 2026-11-12-p1-golden-set-design.md section 6 "Candidate finder").
// It lists done todos of one project that could become golden entries: a commit range per `findSource`, a test
// change per `splitChange`, and at most `--max-lines` changed lines. It never runs tests (`golden add` proves),
// never writes, and never opens the ledger through engine code: the ledger is a plain read-only SQLite file.
//
//   bun --no-env-file tools/replay-candidates.ts <project> [--max-lines n] [--json] [--ledger <path>]
//   bun --no-env-file tools/replay-candidates.ts --todo <id> --range <base>..<head> [--max-lines n] [--json]
//
// The output has no order text: only ids, counts and a title of at most 60 characters.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readGoldenCfg } from "../src/engine/efficiency-cfg";
import { findSource, splitChange, type GoldenLedger, type GoldenSource } from "../src/engine/golden";
import { git, type GitRunner } from "../src/engine/git-read";
import { LEDGER_PATH, type RunCommitRow, type TodoOrderSpan, type TodoRow } from "../src/engine/ledger";
import { isOrderSize, ORDER_SIZES, type OrderSize } from "../src/engine/order-size";
import { WORK_KINDS, type WorkKind } from "../src/engine/verdict";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";

const TITLE_MAX = 60;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const USAGE = [
  "usage: bun --no-env-file tools/replay-candidates.ts <project> [--max-lines n] [--json] [--ledger <path>]",
  "       bun --no-env-file tools/replay-candidates.ts --todo <id> --range <base>..<head> [--max-lines n] [--json]",
].join("\n");

export interface CandidateLedger extends GoldenLedger {
  /** Done todos of one project, oldest first. */
  doneTodos(project: string): Array<Pick<TodoRow, "id">>;
}

export interface Candidate {
  todoId: number;
  size: OrderSize;
  sizeBy: string;
  how: GoldenSource["how"];
  commits: number;
  testFiles: number;
  codeFiles: number;
  lines: number;
  title: string;
  /** Commits in the range that are not recorded for this todo (only counted for a named range). */
  foreign: number;
}

export interface FindOpts {
  maxLines: number;
  /** Test globs for a folder; the default reads `paths.tests` of the folder's `.neo/checks.json`, else the bug-gate globs. */
  testGlobsFor?: (folder: string) => string[];
  run?: GitRunner;
}

const defaultRun: GitRunner = (folder, args) => git(folder, args, undefined, GIT_MAX_BUFFER);

/** One line of at most 60 characters from the first line of the order text. */
export function titleOf(brief: string): string {
  const first = (brief.split("\n").find((l) => l.trim() !== "") ?? "").replace(/\s+/g, " ").trim();
  return first.length <= TITLE_MAX ? first : `${first.slice(0, TITLE_MAX - 3).trimEnd()}...`;
}

/** The folder's own test globs when its policy file names them, else the shared default. */
export function defaultTestGlobs(folder: string): string[] {
  try {
    const p = join(folder, ".neo", "checks.json");
    if (existsSync(p)) {
      const tests = (JSON.parse(readFileSync(p, "utf8")) as { paths?: { tests?: unknown } }).paths?.tests;
      if (Array.isArray(tests) && tests.length > 0 && tests.every((g) => typeof g === "string")) return tests as string[];
    }
  } catch { /* a bad file falls back to the default */ }
  return DEFAULT_VERIFY_CFG.bug.testGlobs;
}

/** The checks after the range is known: a test change and a size cap. Reads git only. */
function measure(l: GoldenLedger, src: GoldenSource, o: FindOpts): Omit<Candidate, "foreign"> | { reject: string } {
  const run = o.run ?? defaultRun;
  const globs = (o.testGlobsFor ?? defaultTestGlobs)(src.folder);
  const ns = run(src.folder, ["diff", "--name-status", "--no-renames", "-z", src.baseSha, src.headSha]);
  if (ns === undefined) return { reject: "cannot read the change" };
  const parts = ns.split("\0");
  const changed: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) changed.push({ status: parts[i]![0]!, path: parts[i + 1]! });
  const { tests, code } = splitChange(changed.map((c) => c.path), globs);
  const deleted = new Set(changed.filter((c) => c.status === "D").map((c) => c.path));
  const liveTests = tests.filter((p) => !deleted.has(p));
  if (liveTests.length === 0) return { reject: "no test change" };
  const num = run(src.folder, ["diff", "--numstat", "--no-renames", src.baseSha, src.headSha]);
  if (num === undefined) return { reject: "cannot read the change" };
  let lines = 0;
  for (const row of num.split("\n")) {
    const [a, d] = row.split("\t");
    lines += (Number(a) || 0) + (Number(d) || 0); // a binary file shows "-" and counts 0
  }
  if (lines > o.maxLines) return { reject: `${lines} changed lines; at most ${o.maxLines}` };
  const todo = l.todoById(src.todoId)!;
  return {
    todoId: src.todoId, size: src.size, sizeBy: todo.sizeBy ?? "", how: src.how, commits: src.commits.length,
    testFiles: liveTests.length, codeFiles: code.length, lines, title: titleOf(src.brief),
  };
}

/** Candidates of one project, grouped by size (quick, standard, big), then by todo id. */
export function findCandidates(l: CandidateLedger, project: string, o: FindOpts): Candidate[] {
  const out: Candidate[] = [];
  for (const { id } of l.doneTodos(project)) {
    const src = findSource(l, id, undefined, o.run ?? defaultRun);
    if ("reject" in src) continue;
    const m = measure(l, src, o);
    if ("reject" in m) continue;
    out.push({ ...m, foreign: 0 });
  }
  return out.sort((a, b) => ORDER_SIZES.indexOf(a.size) - ORDER_SIZES.indexOf(b.size) || a.todoId - b.todoId);
}

/** One lead-named range: merges are rejected by `findSource`; commits not recorded for the todo are counted. */
export function checkRange(l: GoldenLedger, todoId: number, range: { base: string; head: string }, o: FindOpts): Candidate | { reject: string } {
  const run = o.run ?? defaultRun;
  const src = findSource(l, todoId, range, run);
  if ("reject" in src) return src;
  const m = measure(l, src, o);
  if ("reject" in m) return m;
  const own = new Set(src.orderIds.flatMap((id) => l.runCommitsForOrder(id).map((c) => c.sha)));
  return { ...m, foreign: src.commits.filter((sha) => !own.has(sha)).length };
}

export function renderCandidates(list: Candidate[], json: boolean): string {
  if (json) return JSON.stringify(list, null, 2);
  if (list.length === 0) return "no candidates";
  const out: string[] = [];
  let group: string | undefined;
  for (const c of list) {
    if (c.size !== group) { group = c.size; out.push(`${c.size}:`); }
    const note = c.foreign > 0 ? `  (${c.foreign} commit${c.foreign === 1 ? "" : "s"} not recorded for this todo)` : "";
    out.push(`  #${c.todoId}  by ${c.sizeBy || "-"}  ${c.how}  ${c.commits} commits  ${c.testFiles} test files  ${c.codeFiles} code files  ${c.lines} lines  ${c.title}${note}`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------
// The read-only ledger: plain bun:sqlite, only the columns the finder needs.

export interface SqliteCandidateLedger extends CandidateLedger { close(): void }

export function sqliteCandidateLedger(path: string): SqliteCandidateLedger {
  const db = new Database(path, { readonly: true });
  interface TodoDb { id: number; project: string; folder: string; brief: string; created_by: string; size: string | null; size_by: string | null; work_kind: string | null }
  const toTodo = (r: TodoDb): TodoRow => ({
    id: r.id, project: r.project, folder: r.folder, brief: r.brief, createdBy: r.created_by,
    size: isOrderSize(r.size) ? r.size : "big", ...(r.size_by ? { sizeBy: r.size_by } : {}),
    workKind: (WORK_KINDS as readonly string[]).includes(r.work_kind ?? "") ? (r.work_kind as WorkKind) : "feature",
  }) as unknown as TodoRow;
  return {
    doneTodos: (project) => db.query(`SELECT id FROM project_todos WHERE project = ? AND status = 'done' ORDER BY id`).all(project) as Array<{ id: number }>,
    todoById: (id) => {
      const r = db.query(`SELECT id, project, folder, brief, created_by, size, size_by, work_kind FROM project_todos WHERE id = ?`).get(id) as TodoDb | null;
      return r ? toTodo(r) : undefined;
    },
    todoOrderSpans: (todoId): TodoOrderSpan[] => {
      const rows = db.query(
        `SELECT o.id, o.source, o.created_at, o.base_sha, x.head_sha, x.at AS ended_at
         FROM orders o LEFT JOIN outcomes x ON x.order_id = o.id WHERE o.todo_id = ? ORDER BY o.created_at, o.rowid`,
      ).all(todoId) as Array<{ id: string; source: string; created_at: number; base_sha: string | null; head_sha: string | null; ended_at: number | null }>;
      return rows.map((r) => ({
        orderId: r.id, source: r.source, createdAt: r.created_at,
        ...(r.base_sha !== null ? { baseSha: r.base_sha } : {}),
        ...(r.head_sha !== null ? { headSha: r.head_sha } : {}),
        ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
      }));
    },
    runCommitsForOrder: (orderId) => {
      const rows = db.query(`SELECT folder, sha, order_id, committed_at FROM run_commits WHERE order_id = ? ORDER BY committed_at, sha`).all(orderId) as
        Array<{ folder: string; sha: string; order_id: string; committed_at: number }>;
      return rows.map((r) => ({ folder: r.folder, sha: r.sha, orderId: r.order_id, committedAt: r.committed_at }) as RunCommitRow);
    },
    close: () => db.close(),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Command line

export interface Args {
  project?: string; todo?: number; range?: { base: string; head: string };
  maxLines: number; json: boolean; ledgerPath: string;
}

export function parseArgs(argv: string[]): Args | { error: string } {
  const out: Args = { maxLines: readGoldenCfg({}).maxDiffLines, json: false, ledgerPath: LEDGER_PATH };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") out.json = true;
    else if (a === "--max-lines" || a === "--todo" || a === "--range" || a === "--ledger") {
      const v = argv[++i];
      if (!v) return { error: `${a} needs a value. ${USAGE}` };
      if (a === "--ledger") out.ledgerPath = v;
      else if (a === "--range") {
        const m = /^([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})$/.exec(v);
        if (!m) return { error: `--range must be <base>..<head> as commit shas. ${USAGE}` };
        out.range = { base: m[1]!, head: m[2]! };
      } else {
        if (!/^\d+$/.test(v) || Number(v) < 1) return { error: `${a} needs a positive whole number. ${USAGE}` };
        if (a === "--todo") out.todo = Number(v); else out.maxLines = Number(v);
      }
    } else if (a.startsWith("--")) return { error: `unknown flag ${a}. ${USAGE}` };
    else if (out.project === undefined) out.project = a;
    else return { error: `one project only. ${USAGE}` };
  }
  if ((out.todo === undefined) !== (out.range === undefined)) return { error: `--todo and --range go together. ${USAGE}` };
  if (out.todo === undefined && out.project === undefined) return { error: USAGE };
  if (out.todo !== undefined && out.project !== undefined) return { error: `use a project or --todo, not both. ${USAGE}` };
  return out;
}

export function main(argv: string[]): { code: number; out: string } {
  const a = parseArgs(argv);
  if ("error" in a) return { code: 1, out: a.error };
  if (!existsSync(a.ledgerPath)) return { code: 1, out: `no ledger at ${a.ledgerPath}` };
  let l: SqliteCandidateLedger | undefined;
  try {
    l = sqliteCandidateLedger(a.ledgerPath);
    if (a.todo !== undefined && a.range) {
      const r = checkRange(l, a.todo, a.range, { maxLines: a.maxLines });
      if ("reject" in r) return { code: 1, out: a.json ? JSON.stringify(r) : `todo #${a.todo}: ${r.reject}` };
      return { code: 0, out: renderCandidates([r], a.json) };
    }
    return { code: 0, out: renderCandidates(findCandidates(l, a.project!, { maxLines: a.maxLines }), a.json) };
  } catch (e) {
    return { code: 1, out: `cannot read the ledger: ${(e as Error).message}` };
  } finally {
    l?.close();
  }
}

if (import.meta.main) {
  const r = main(process.argv.slice(2));
  console[r.code === 0 ? "log" : "error"](r.out);
  process.exit(r.code);
}
