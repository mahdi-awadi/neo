// ADR-0114 golden core: source, split, base classification, overlay store, ids (spec §5-§6). Temp repos only.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  baseFailure, comparisonId, entryToGoldenRow, findSource, goldenFromRow, harnessKey, parseComparisonId, readOverlay, splitChange,
  storeOverlay, type GoldenEntry, type GoldenLedger, type GoldenOverlay, type GoldenSource,
} from "../src/engine/golden";
import { classifierFor } from "../src/engine/reproduce";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { GOLDEN_SYMBOL_PATTERN_DEFAULTS } from "../src/engine/efficiency-cfg";
import type { Ledger, RunCommitRow, TodoOrderSpan, TodoRow } from "../src/engine/ledger";
import { commit, emptyRepo, gitIn } from "./fixtures/golden/repos";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// The real ledger satisfies the narrow read interface (type-level proof).
const _proof = (l: Ledger): GoldenLedger => l;
void _proof;

const T0 = 1_700_000_000; // seconds

function todo(o: Partial<TodoRow> = {}): TodoRow {
  return {
    id: 5, project: "p", folder: "/f", brief: "fix sum", workClass: "background", createdBy: "operator", execution: "auto",
    workKind: "bug", acceptance: [], passes: {}, lane: "main", size: "standard", status: "done", position: 0, createdAt: 0, attempts: 0, ...o,
  } as TodoRow;
}
function fakeLedger(t: TodoRow | undefined, spans: TodoOrderSpan[], commits: Record<string, RunCommitRow[]> = {}): GoldenLedger {
  return { todoById: () => t, todoOrderSpans: () => spans, runCommitsForOrder: (id: string) => commits[id] ?? [] };
}
function repo(): string {
  const r = emptyRepo();
  cleanups.push(r.cleanup);
  return r.dir;
}

describe("findSource", () => {
  test("findSource rejects a todo with no brief", () => {
    expect(findSource(fakeLedger(undefined, []), 5)).toEqual({ reject: "no order text" });
    expect(findSource(fakeLedger(todo({ brief: "  " }), []), 5)).toEqual({ reject: "no order text" });
  });

  test("findSource rejects a customer todo", () => {
    expect((findSource(fakeLedger(todo({ createdBy: "customer" }), []), 5) as { reject: string }).reject).toMatch(/customer/);
    const spans: TodoOrderSpan[] = [{ orderId: "o1", source: "customer", createdAt: 1 }];
    expect((findSource(fakeLedger(todo(), spans), 5) as { reject: string }).reject).toMatch(/customer/);
  });

  test("findSource rejects a range with a foreign commit", () => {
    const dir = repo();
    const base = commit(dir, { "a.txt": "1" }, "base", T0);
    commit(dir, { "b.txt": "x" }, "someone else", T0 - 500); // authored before the order started
    const head = commit(dir, { "a.txt": "2" }, "work", T0 + 100);
    const spans: TodoOrderSpan[] = [{ orderId: "o1", source: "operator", createdAt: (T0 - 10) * 1000, baseSha: base, headSha: head, endedAt: (T0 + 200) * 1000 }];
    expect(findSource(fakeLedger(todo({ folder: dir }), spans), 5)).toEqual({ reject: "the range holds other work" });
  });

  test("findSource rejects a merge commit", () => {
    const dir = repo();
    const base = commit(dir, { "a.txt": "1" }, "base", T0);
    gitIn(dir, ["checkout", "-q", "-b", "side"]);
    commit(dir, { "s.txt": "s" }, "side", T0 + 10);
    gitIn(dir, ["checkout", "-q", "main"]);
    commit(dir, { "a.txt": "2" }, "main", T0 + 20);
    gitIn(dir, ["merge", "-q", "--no-ff", "-m", "merge", "side"], T0 + 30);
    const head = gitIn(dir, ["rev-parse", "HEAD"]).trim();
    const spans: TodoOrderSpan[] = [{ orderId: "o1", source: "operator", createdAt: T0 * 1000, baseSha: base, headSha: head, endedAt: (T0 + 100) * 1000 }];
    expect(findSource(fakeLedger(todo({ folder: dir }), spans), 5)).toEqual({ reject: "the range holds a merge commit" });
  });

  test("prefers run_commits over the outcome range", () => {
    const dir = repo();
    const base = commit(dir, { "a.txt": "1" }, "base", T0);
    const c1 = commit(dir, { "a.txt": "2" }, "run 1", T0 + 10);
    const c2 = commit(dir, { "a.txt": "3" }, "run 2", T0 + 20);
    const later = commit(dir, { "a.txt": "4" }, "later", T0 + 30);
    const spans: TodoOrderSpan[] = [{ orderId: "o1", source: "operator", createdAt: T0 * 1000, baseSha: base, headSha: later, endedAt: (T0 + 100) * 1000 }];
    const rc = (sha: string, at: number): RunCommitRow => ({ folder: dir, sha, orderId: "o1", todoId: 5, committedAt: at, at });
    const s = findSource(fakeLedger(todo({ folder: dir }), spans, { o1: [rc(c2, 2), rc(c1, 1)] }), 5) as GoldenSource;
    expect(s).toMatchObject({ how: "run_commits", baseSha: base, headSha: c2, commits: [c1, c2], orderIds: ["o1"], brief: "fix sum", size: "standard", workKind: "bug", todoId: 5, folder: dir, project: "p" });
    // Without run commits the outcome range is used.
    const o = findSource(fakeLedger(todo({ folder: dir }), spans), 5) as GoldenSource;
    expect(o).toMatchObject({ how: "outcome", baseSha: base, headSha: later, commits: [c1, c2, later] });
    // A named range wins over both.
    const n = findSource(fakeLedger(todo({ folder: dir }), spans), 5, { base, head: c1 }) as GoldenSource;
    expect(n).toMatchObject({ how: "named", headSha: c1, commits: [c1] });
  });

  test("base = head and an unknown base are rejected", () => {
    const dir = repo();
    const base = commit(dir, { "a.txt": "1" }, "base", T0);
    expect((findSource(fakeLedger(todo({ folder: dir }), []), 5, { base, head: base }) as { reject: string }).reject).toMatch(/base equals head/);
    expect((findSource(fakeLedger(todo({ folder: dir }), []), 5, { base: "e".repeat(40), head: base }) as { reject: string }).reject).toMatch(/not in the repository/);
    expect((findSource(fakeLedger(todo({ folder: dir }), []), 5) as { reject: string }).reject).toMatch(/no commit range/);
  });
});

describe("splitChange", () => {
  test("splitChange uses the project test globs", () => {
    expect(splitChange(["src/a.ts", "tests/a.test.ts", "lib/x.spec.ts", "docs/r.md"], ["tests/**"])).toEqual({ tests: ["tests/a.test.ts"], code: ["src/a.ts", "lib/x.spec.ts", "docs/r.md"] });
    expect(splitChange(["src/a.ts", "lib/x.spec.ts"], ["**/*.spec.*"])).toEqual({ tests: ["lib/x.spec.ts"], code: ["src/a.ts"] });
  });
});

describe("baseFailure", () => {
  const c = classifierFor({ run: ["bun", "test", "{files}"] }, DEFAULT_VERIFY_CFG.bug);
  const pats = GOLDEN_SYMBOL_PATTERN_DEFAULTS.map((p) => new RegExp(p));
  const addsSlugify = [
    "diff --git a/src/text.ts b/src/text.ts", "index 1..2 100644", "--- a/src/text.ts", "+++ b/src/text.ts", "@@ -1,0 +2,1 @@",
    "+export function slugify(s: string): string { return s; }", "",
  ].join("\n");
  const addsModule = [
    "diff --git a/src/slug.ts b/src/slug.ts", "new file mode 100644", "index 0000000..2", "--- /dev/null", "+++ b/src/slug.ts", "@@ -0,0 +1,1 @@",
    "+export const x = 1;", "",
  ].join("\n");

  test("baseFailure: an assertion is valid", () => {
    const out = "error: expect(received).toBe(expected)\nExpected: 3\nReceived: -1\n(fail) t\n 0 pass\n 1 fail";
    expect(baseFailure({ exit: 1, timedOut: false, output: out }, c, "", pats)).toEqual({ cls: "assertion_failure", symbols: [] });
    expect(baseFailure({ exit: 0, timedOut: false, output: "1 pass" }, c, "", pats).cls).toBe("pass");
  });

  test("baseFailure: a missing export the code diff adds is missing_symbol", () => {
    const out = "SyntaxError: Export named 'slugify' not found in module '/x/src/text.ts'.\n 0 pass\n 1 fail\n 1 error";
    expect(baseFailure({ exit: 1, timedOut: false, output: out }, c, addsSlugify, pats)).toEqual({ cls: "missing_symbol", symbols: ["slugify"] });
    const braces = addsSlugify.replace("+export function slugify(s: string): string { return s; }", "+export { a, impl as slugify };");
    expect(baseFailure({ exit: 1, timedOut: false, output: out }, c, braces, pats).cls).toBe("missing_symbol");
  });

  test("baseFailure: a missing export the diff does not add is setup_error", () => {
    const out = "SyntaxError: Export named 'other' not found in module '/x/src/text.ts'.\n 0 pass\n 1 fail";
    expect(baseFailure({ exit: 1, timedOut: false, output: out }, c, addsSlugify, pats).cls).toBe("setup_error");
    // A removed line never counts as a declaration; a timeout is never a missing symbol.
    expect(baseFailure({ exit: 1, timedOut: false, output: out.replace("other", "slugify") }, c, addsSlugify.replace("+export", "-export"), pats).cls).toBe("setup_error");
    expect(baseFailure({ exit: null, timedOut: true, output: out.replace("other", "slugify") }, c, addsSlugify, pats).cls).toBe("setup_error");
  });

  test("baseFailure: a missing module the diff adds is missing_symbol", () => {
    const out = "error: Cannot find module '../src/slug' from '/x/tests/slug.test.ts'\n 0 pass\n 1 fail";
    expect(baseFailure({ exit: 1, timedOut: false, output: out }, c, addsModule, pats)).toEqual({ cls: "missing_symbol", symbols: ["slug"] });
    const other = "error: Cannot find module '../src/nope' from '/x/tests/slug.test.ts'\n 0 pass\n 1 fail";
    expect(baseFailure({ exit: 1, timedOut: false, output: other }, c, addsModule, pats).cls).toBe("setup_error");
  });
});

describe("overlay store", () => {
  const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
  function overlayOf(files: Map<string, Buffer>): GoldenOverlay {
    return {
      key: "5-abcdefabcdef", files: [...files].map(([path, b]) => ({ path, sha256: sha(b), bytes: b.length })), deleted: [],
      run: ["bun", "test", "{files}"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: ["assertion_failure"], headRuns: ["pass"], at: 1 },
    };
  }
  function root(): string {
    const r = mkdtempSync(join(tmpdir(), "neo-golden-store-"));
    cleanups.push(() => rmSync(r, { recursive: true, force: true }));
    return r;
  }

  test("store then read round-trips with private modes", () => {
    const r = root();
    const files = new Map([["tests/a.test.ts", Buffer.from("a")], ["tests/deep/b.test.ts", Buffer.from("bb")]]);
    const o = overlayOf(files);
    storeOverlay(r, o, files);
    const dir = join(r, ".golden", o.key);
    expect(statSync(join(dir, "overlay", "tests/deep/b.test.ts")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "overlay", "tests/deep")).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual(o);
    const back = readOverlay(r, o) as Map<string, Buffer>;
    expect([...back].map(([p, b]) => [p, b.toString()])).toEqual([["tests/a.test.ts", "a"], ["tests/deep/b.test.ts", "bb"]]);
  });

  test("readOverlay refuses a changed byte", () => {
    const r = root();
    const files = new Map([["tests/a.test.ts", Buffer.from("abc")]]);
    const o = overlayOf(files);
    storeOverlay(r, o, files);
    const f = join(r, ".golden", o.key, "overlay", "tests/a.test.ts");
    chmodSync(f, 0o600);
    writeFileSync(f, "abd");
    expect((readOverlay(r, o) as { problem: string }).problem).toMatch(/changed/);
  });

  test("a path escaping the store is refused", () => {
    const r = root();
    const files = new Map([["../x.ts", Buffer.from("a")]]);
    const o = overlayOf(files);
    expect(() => storeOverlay(r, o, files)).toThrow();
    expect((readOverlay(r, o) as { problem: string }).problem).toMatch(/path/);
    expect((readOverlay(r, { ...o, key: "../../etc" }) as { problem: string }).problem).toMatch(/key/);
  });
});

describe("ids and rows", () => {
  test("comparisonId round-trips", () => {
    const a = harnessKey("0123456789abcdef0123", "fedcba9876543210ffff");
    const b = harnessKey("1111111111112222", "333333333333444");
    expect(a).toBe("0123456789ab.fedcba987654");
    const id = comparisonId("golden-v1", a, b);
    expect(id).toBe("golden-v1@0123456789ab.fedcba987654..111111111111.333333333333");
    expect(parseComparisonId(id)).toEqual({ cohort: "golden-v1", a, b });
    expect(parseComparisonId("golden-v1@a..b")).toBeUndefined();
    expect(parseComparisonId("no-at-sign")).toBeUndefined();
  });

  test("a golden entry round-trips through its row; a bad row is undefined", () => {
    const e: GoldenEntry = {
      cohort: "c", todoId: 5, label: "bug", project: "p", folder: "/f", workKind: "bug", size: "quick", brief: "fix sum",
      baseSha: "a".repeat(40), headSha: "b".repeat(40), policyHash: "ph", verifyMode: "observe", orderIds: ["o1"], how: "run_commits",
      overlay: { key: "5-bbbbbbbbbbbb", files: [{ path: "tests/a.test.ts", sha256: "0".repeat(64), bytes: 1 }], deleted: [], run: ["bun", "test", "{files}"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: ["assertion_failure"], headRuns: ["pass"], at: 1 } },
    };
    const row = entryToGoldenRow(e, 9);
    expect(row.kind).toBe("golden");
    expect(goldenFromRow(row)).toEqual(e);
    expect(goldenFromRow({ ...row, kind: "recorded" })).toBeUndefined();
    expect(goldenFromRow({ ...row, overlay: "{" })).toBeUndefined();
    expect(goldenFromRow({ ...row, headSha: undefined })).toBeUndefined();
  });
});
