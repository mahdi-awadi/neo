// reproduce.ts (W2 T21, ADR-0086): the reproduction producer and its classifier.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { CauseRow } from "../src/engine/cause";
import type { Evidence } from "../src/engine/verdict";
import type { VerifyGit, VerifyInput } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { ReproduceSpec, ResolvedPolicy } from "../src/engine/verify-policy";
import {
  classifierFor, classifyRun, expandRun, parseJunitCounts, reproduce, testOnlyChange, type Classifier, type ReproduceCtx,
} from "../src/engine/reproduce";

const BUG = DEFAULT_VERIFY_CFG.bug;
const SPEC: ReproduceSpec = { run: ["bun", "test", "{files}"] };
const cls: Classifier = classifierFor(SPEC, BUG);
const run = (exit: number | null, output: string, timedOut = false) => ({ exit, timedOut, output });

describe("classifyRun (spec 5.4)", () => {
  const ok = { tests: 2, failures: 0, errors: 0, skipped: 0 };
  test("row 1: timeout is a setup error", () => expect(classifyRun(run(null, "expect(", true), cls)).toBe("setup_error"));
  test("row 2: junit declared and missing", () => expect(classifyRun(run(1, "expect("), cls, "missing")).toBe("setup_error"));
  test("row 3: zero tests", () => expect(classifyRun(run(0, ""), cls, { ...ok, tests: 0 })).toBe("setup_error"));
  test("row 4: errors", () => expect(classifyRun(run(1, "Expected"), cls, { ...ok, errors: 1, failures: 1 })).toBe("setup_error"));
  test("row 5: failures", () => expect(classifyRun(run(1, "boom"), cls, { ...ok, failures: 1 })).toBe("assertion_failure"));
  test("row 6: no failure, exit 0", () => expect(classifyRun(run(0, ""), cls, ok)).toBe("pass"));
  test("row 7: no failure, exit non-zero", () => expect(classifyRun(run(1, ""), cls, ok)).toBe("setup_error"));
  test("row 8: exit 0", () => expect(classifyRun(run(0, "Cannot find module"), cls)).toBe("pass"));
  test("row 9: a setup pattern wins over an assertion pattern", () =>
    expect(classifyRun(run(1, "Cannot find module 'x'\nexpect(a)"), cls)).toBe("setup_error"));
  test("row 10: exit in failExit and an assertion pattern", () =>
    expect(classifyRun(run(1, "error: expect(received).toBe(expected)"), cls)).toBe("assertion_failure"));
  test("row 11: exit not in failExit", () => expect(classifyRun(run(2, "expect("), cls)).toBe("setup_error"));
  test("row 11: no assertion pattern", () => expect(classifyRun(run(1, "kaboom"), cls)).toBe("setup_error"));
  test("junit rows hold whatever the output says", () => {
    expect(classifyRun(run(1, "Cannot find module"), cls, { ...ok, failures: 1 })).toBe("assertion_failure");
    expect(classifyRun(run(0, "Cannot find module"), cls, ok)).toBe("pass");
  });
});

describe("classifierFor", () => {
  test("defaults come from the config", () => {
    expect(cls.failExit).toEqual(BUG.failExit);
    expect(cls.setupPatterns.length).toBe(BUG.setupPatterns.length);
    expect(cls.assertionPatterns[0]).toBeInstanceOf(RegExp);
  });
  test("the policy lists win", () => {
    const c = classifierFor({ ...SPEC, failExit: [7], setupPatterns: ["BOOM"], assertionPatterns: ["NOPE"] }, BUG);
    expect(c.failExit).toEqual([7]);
    expect(c.setupPatterns.map((r) => r.source)).toEqual(["BOOM"]);
    expect(c.assertionPatterns.map((r) => r.source)).toEqual(["NOPE"]);
  });
  test("an invalid pattern is skipped, never thrown", () => {
    expect(classifierFor({ ...SPEC, setupPatterns: ["(", "ok"] }, BUG).setupPatterns.map((r) => r.source)).toEqual(["ok"]);
  });
});

describe("parseJunitCounts", () => {
  test("Bun shape: testsuites root holds the counts", () => {
    const xml = `<?xml version="1.0"?><testsuites name="bun test" tests="3" assertions="3" failures="1" skipped="0" time="0.1"><testsuite name="a.test.ts" tests="3" failures="1" skipped="0"><testcase name="x"/></testsuite></testsuites>`;
    expect(parseJunitCounts(xml)).toEqual({ tests: 3, failures: 1, errors: 0, skipped: 0 });
  });
  test("Jest shape: sums several suites", () => {
    const xml = `<testsuites><testsuite name="a" errors="0" failures="1" skipped="0" tests="2"/><testsuite name="b" errors="1" failures="0" skipped="1" tests="4"/></testsuites>`;
    expect(parseJunitCounts(xml)).toEqual({ tests: 6, failures: 1, errors: 1, skipped: 1 });
  });
  test("pytest shape: a bare testsuite root", () => {
    const xml = `<testsuite name="pytest" errors="0" failures="2" skipped="1" tests="5" time="0.2"></testsuite>`;
    expect(parseJunitCounts(xml)).toEqual({ tests: 5, failures: 2, errors: 0, skipped: 1 });
  });
  test("suites without counts fall back to the testsuites root", () => {
    expect(parseJunitCounts(`<testsuites tests="2" failures="1"><testsuite name="a"/></testsuites>`)).toEqual({ tests: 2, failures: 1, errors: 0, skipped: 0 });
  });
  test("malformed gives undefined", () => {
    expect(parseJunitCounts("")).toBeUndefined();
    expect(parseJunitCounts("not xml")).toBeUndefined();
    expect(parseJunitCounts(`<testsuite tests="x" failures="1"/>`)).toBeUndefined();
    expect(parseJunitCounts(`<testsuite tests="-1"/>`)).toBeUndefined();
  });
});

describe("expandRun", () => {
  test("{files} becomes ./path words, so --x.test.ts is never an option", () => {
    expect(expandRun(["bun", "test", "{files}"], ["--x.test.ts", "tests/a.test.ts"])).toEqual(["bun", "test", "./--x.test.ts", "./tests/a.test.ts"]);
  });
  test("{dirs} becomes unique folders, ./ for the top", () => {
    expect(expandRun(["go", "test", "{dirs}"], ["a/x_test.go", "a/y_test.go", "b/c/z_test.go", "top_test.go"])).toEqual(["go", "test", "./a", "./b/c", "./"]);
  });
  test("other words stay", () => expect(expandRun(["x", "--y", "{files}", "z"], ["f"])).toEqual(["x", "--y", "./f", "z"]));
});

describe("testOnlyChange on a real git diff", () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).stdout.trim();
  test("add, modify, delete and rename", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-rep-diff-"));
    sh(dir, "init", "-q", "-b", "dev"); sh(dir, "config", "user.email", "t@t"); sh(dir, "config", "user.name", "t");
    mkdirSync(join(dir, "tests"));
    const body = (n: string) => Array.from({ length: 20 }, (_, i) => `line ${n} ${i}`).join("\n") + "\n";
    writeFileSync(join(dir, "tests/mod.test.ts"), "a\nb\nc\n");
    writeFileSync(join(dir, "tests/del.test.ts"), "d\n");
    writeFileSync(join(dir, "tests/old.test.ts"), body("r"));
    sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "i");
    const base = sh(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "tests/new.test.ts"), "n\n");
    writeFileSync(join(dir, "tests/mod.test.ts"), "a\nB\nc\n");
    sh(dir, "rm", "-q", "tests/del.test.ts");
    sh(dir, "mv", "tests/old.test.ts", "tests/renamed.test.ts");
    sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "c");
    const diff = sh(dir, "diff", "--no-color", "--binary", base, "HEAD", "--", ":(glob)tests/**");
    const r = testOnlyChange(diff);
    expect([...r.files].sort()).toEqual(["tests/mod.test.ts", "tests/new.test.ts", "tests/renamed.test.ts"]);
    expect(r.deleted).toEqual(["tests/del.test.ts"]);
  });
  test("an empty diff has nothing", () => expect(testOnlyChange("")).toEqual({ files: [], deleted: [] }));
});

// ---------------------------------------------------------------------------------------------------------
// reproduce(ctx) with fakes
const HEAD = "h".repeat(40);
const BASE = "b".repeat(40);
const DIFF_NEW = "diff --git a/tests/r.test.ts b/tests/r.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/r.test.ts\n@@ -0,0 +1 @@\n+x\n";
const DIFF_MOD = "diff --git a/tests/r.test.ts b/tests/r.test.ts\n--- a/tests/r.test.ts\n+++ b/tests/r.test.ts\n@@ -1 +1 @@\n-x\n+y\n";
const PASS = { exit: 0, output: "1 pass\n0 fail" };
const FAIL = { exit: 1, output: "error: expect(received).toBe(expected)\n  Expected: 2" };
const SETUP = { exit: 1, output: "error: Cannot find module './nope'" };

function cause(over: Partial<CauseRow> = {}): CauseRow {
  return {
    id: 7, orderId: "o1", project: "p", folder: "/f", revision: 1, kind: "suspected", status: "suspected", file: "src/a.ts", line: 3,
    body: { status: "suspected", file: "src/a.ts", line: 3, condition: "c", firstWrongState: "w", whyUpstream: "u", observations: [], distinguishingExperiment: "e", rejected: [] },
    recordedAt: 1, ...over,
  };
}

interface Harness {
  ctx: ReproduceCtx; calls: Array<{ name: string; argv: string[]; cwd: string }>; released: string[]; prepared: string[]; applied: string[];
}
function harness(o: {
  runs?: Array<{ exit: number | null; output: string; note?: string }>; diff?: string | undefined; apply?: boolean; baseHas?: string[];
  prepare?: "ok" | "fail" | "throw"; claim?: "ready" | "no_change_needed"; cause?: CauseRow | null; policy?: Partial<ResolvedPolicy>; bug?: Partial<typeof BUG>;
  throwAt?: number;
} = {}): Harness {
  const script = [...(o.runs ?? [])];
  const calls: Harness["calls"] = []; const released: string[] = []; const prepared: string[] = []; const applied: string[] = [];
  let n = 0;
  const git = {
    diff: () => ("diff" in o ? o.diff : DIFF_NEW),
    apply: (_w: string, patch: string) => { applied.push(patch); return o.apply ?? true; },
    show: (_f: string, _sha: string, p: string) => (o.baseHas?.includes(p) ? "old" : undefined),
  } as unknown as VerifyGit;
  const policy = { reproduce: SPEC, ...o.policy } as unknown as ResolvedPolicy;
  const input = {
    orderId: "o1", project: "p", folder: "/f", repoFolder: "/f", workKind: "bug",
    claim: { status: o.claim ?? "ready" }, ...("cause" in o ? (o.cause ? { cause: o.cause } : {}) : { cause: cause() }),
  } as unknown as VerifyInput;
  const ctx: ReproduceCtx = {
    input, cfg: { ...DEFAULT_VERIFY_CFG, bug: { ...BUG, ...o.bug } }, head: HEAD, baseSha: BASE, worktree: "/wt-head", policy,
    testGlobs: ["tests/**"], git,
    async execOut(name, argv, _t, cwd) {
      calls.push({ name, argv, cwd });
      if (o.throwAt !== undefined && n === o.throwAt) throw new Error("boom");
      n++;
      const r = script.shift() ?? PASS;
      const ev: Evidence = { kind: "reproduction", name, source: "engine", ok: r.exit === 0, cmd: argv, exit: r.exit, ...("note" in r && r.note ? { note: r.note } : {}) };
      return { ev, output: r.output };
    },
    async prepare(sha, key) {
      prepared.push(`${sha}:${key}`);
      if (o.prepare === "throw") throw new Error("prep");
      if (o.prepare === "fail") return { ok: false, reason: "setup failed at the base commit: install", evidence: [] };
      return { ok: true, path: "/wt-base", evidence: [{ kind: "setup", name: "install", source: "engine", ok: true }] };
    },
    release: (p) => { released.push(p); },
  };
  return { ctx, calls, released, prepared, applied };
}
const names = (e: Evidence[]) => e.map((x) => x.name);

describe("reproduce: the happy path", () => {
  test("fails twice on base with an assertion, passes twice at head", async () => {
    const h = harness({ runs: [FAIL, FAIL, PASS, PASS] });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBeUndefined();
    expect(out.unavailable).toBeUndefined();
    expect(names(out.evidence)).toEqual(["cause", "install", "control", "base-1", "base-2", "head-1", "head-2", "reproduced"]);
    expect(out.evidence.every((e) => e.ok)).toBe(true);
    const last = out.evidence.at(-1)!;
    expect(last).toMatchObject({ kind: "reproduction", name: "reproduced", ok: true, source: "engine", ref: "tests/r.test.ts", note: "fails on the base commit (assertion), passes at hhhhhhh" });
    expect(out.evidence[0]).toMatchObject({ kind: "cause", name: "cause", source: "worker", ref: "cause:7", ok: true });
    expect(out.evidence[3]).toMatchObject({ name: "base-1", note: "assertion_failure" });
    expect(h.calls.map((c) => c.cwd)).toEqual(["/wt-base", "/wt-base", "/wt-head", "/wt-head"]);
    expect(h.calls[0].argv).toEqual(["bun", "test", "./tests/r.test.ts"]);
    expect(h.applied).toEqual([DIFF_NEW]);
    expect(h.released).toEqual(["/wt-base"]);
  });
  test("every file is new: the control run is skipped with a note", async () => {
    const h = harness({ runs: [FAIL, FAIL, PASS, PASS] });
    const out = await reproduce(h.ctx);
    expect(out.evidence.find((e) => e.name === "control")).toMatchObject({ ok: true, note: "control: skipped (every test file is new)" });
  });
  test("the control run uses only the files present at base, before the patch", async () => {
    const h = harness({ diff: DIFF_MOD, baseHas: ["tests/r.test.ts"], runs: [PASS, FAIL, FAIL, PASS, PASS] });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBeUndefined();
    expect(names(out.evidence).slice(0, 4)).toEqual(["cause", "install", "control", "base-1"]);
    expect(h.calls[0].name).toBe("control");
    expect(h.calls[0].cwd).toBe("/wt-base");
  });
  test("controlRun off skips the control without a note item", async () => {
    const h = harness({ diff: DIFF_MOD, baseHas: ["tests/r.test.ts"], bug: { controlRun: false }, runs: [FAIL, FAIL, PASS, PASS] });
    const out = await reproduce(h.ctx);
    expect(names(out.evidence)).not.toContain("control");
    expect(h.calls.length).toBe(4);
  });
  test("reproRuns sets the number of runs per side", async () => {
    const h = harness({ bug: { reproRuns: 3 }, runs: [FAIL, FAIL, FAIL, PASS, PASS, PASS] });
    const out = await reproduce(h.ctx);
    expect(names(out.evidence)).toEqual(["cause", "install", "control", "base-1", "base-2", "base-3", "head-1", "head-2", "head-3", "reproduced"]);
  });
});

describe("reproduce: step 1 cause", () => {
  test("ready with no cause", async () => {
    const h = harness({ cause: null });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBe("missing evidence: no cause recorded — call the `cause` tool first");
    expect(h.calls.length).toBe(0);
    expect(h.prepared.length).toBe(0);
  });
  test("ready with a no-defect cause", async () => {
    const c = cause({ kind: "no_defect", status: "no_defect", file: undefined, line: undefined, body: { noDefectFound: { summary: "s", observations: [] } } });
    const out = await reproduce(harness({ cause: c }).ctx);
    expect(out.blocked).toBe("missing evidence: the cause record says no defect was found; record the suspected cause you fixed");
    expect(out.evidence[0]).toMatchObject({ kind: "cause", ref: "cause:7" });
  });
  test("no_change_needed with a no-defect cause: a cause item, no runs", async () => {
    const c = cause({ kind: "no_defect", status: "no_defect", body: { noDefectFound: { summary: "s", observations: [] } } });
    const h = harness({ claim: "no_change_needed", cause: c, policy: { reproduce: undefined } });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBeUndefined();
    expect(out.unavailable).toBeUndefined();
    expect(names(out.evidence)).toEqual(["cause"]);
    expect(out.evidence[0].ok).toBe(true);
    expect(h.calls.length).toBe(0);
    expect(h.prepared.length).toBe(0);
  });
  test("no_change_needed with a suspected cause or none", async () => {
    const want = "missing evidence: a no-change claim on a bug needs a cause record with noDefectFound";
    expect((await reproduce(harness({ claim: "no_change_needed" }).ctx)).blocked).toBe(want);
    expect((await reproduce(harness({ claim: "no_change_needed", cause: null }).ctx)).blocked).toBe(want);
  });
});

describe("reproduce: steps 2-3", () => {
  test("no reproduce command", async () => {
    const out = await reproduce(harness({ policy: { reproduce: undefined } }).ctx);
    expect(out.blocked).toBe("reproduction command not declared (.neo/checks.json `reproduce`) — the operator adds and accepts it");
  });
  test("no policy at all", async () => {
    const h = harness();
    (h.ctx as { policy?: unknown }).policy = undefined;
    expect((await reproduce(h.ctx)).blocked).toContain("reproduction command not declared");
  });
  test("no test file changed", async () => {
    const out = await reproduce(harness({ diff: "" }).ctx);
    expect(out.blocked).toBe("missing evidence: no regression test in the change (test paths: tests/**)");
  });
  test("only a deleted test file", async () => {
    const del = "diff --git a/tests/r.test.ts b/tests/r.test.ts\ndeleted file mode 100644\n--- a/tests/r.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    expect((await reproduce(harness({ diff: del }).ctx)).blocked).toContain("no regression test");
  });
  test("too many test files", async () => {
    const d = [1, 2, 3].map((i) => `diff --git a/tests/${i}.test.ts b/tests/${i}.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/${i}.test.ts\n@@ -0,0 +1 @@\n+x\n`).join("");
    const out = await reproduce(harness({ diff: d, bug: { maxTestFiles: 2 } }).ctx);
    expect(out.blocked).toBe("missing evidence: 3 test files changed; keep the regression test to at most 2 files");
  });
  test("a control character in a file name", async () => {
    const d = 'diff --git "a/tests/a\\001.test.ts" "b/tests/a\\001.test.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/tests/a\\001.test.ts"\n@@ -0,0 +1 @@\n+x\n';
    const out = await reproduce(harness({ diff: d }).ctx);
    expect(out.blocked).toContain("missing evidence:");
    expect(out.blocked).toContain("control character");
  });
  test("a diff that cannot be read is unavailable", async () => {
    const out = await reproduce(harness({ diff: undefined }).ctx);
    expect(out.unavailable).toContain("reproduction:");
    expect(out.blocked).toBeUndefined();
  });
  test("the diff asks for full context over the test globs only", async () => {
    const h = harness({ runs: [FAIL, FAIL, PASS, PASS] });
    let seen: unknown[] = [];
    h.ctx.git = { ...h.ctx.git, diff: (...a: unknown[]) => { seen = a; return DIFF_NEW; } } as unknown as VerifyGit;
    await reproduce(h.ctx);
    expect(seen.slice(1)).toEqual([BASE, HEAD, [":(glob)tests/**"], true]);
  });
});

describe("reproduce: steps 4-6", () => {
  test("base setup fails: unavailable, nothing runs", async () => {
    const h = harness({ prepare: "fail" });
    const out = await reproduce(h.ctx);
    expect(out.unavailable).toBe("reproduction: setup failed at the base commit: install");
    expect(h.calls.length).toBe(0);
  });
  test("prepare throws: unavailable", async () => {
    const out = await reproduce(harness({ prepare: "throw" }).ctx);
    expect(out.unavailable).toContain("reproduction:");
  });
  test("the patch does not apply: unavailable, and the worktree is released", async () => {
    const h = harness({ apply: false });
    const out = await reproduce(h.ctx);
    expect(out.unavailable).toBe("reproduction: the test-only change does not apply at the base commit");
    expect(h.released).toEqual(["/wt-base"]);
    expect(h.calls.length).toBe(0);
  });
  test("control run fails: blocked with the first error line", async () => {
    const h = harness({ diff: DIFF_MOD, baseHas: ["tests/r.test.ts"], runs: [{ exit: 1, output: "\n\nerror: old suite is red\nmore" }] });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBe("missing evidence: reproduction not established — the tests fail on the base commit without your change: error: old suite is red");
    expect(h.released).toEqual(["/wt-base"]);
    expect(h.applied.length).toBe(0);
  });
});

describe("reproduce: step 7 base experiment", () => {
  test("passes on base", async () => {
    const out = await reproduce(harness({ runs: [PASS, PASS] }).ctx);
    expect(out.blocked).toBe("missing evidence: reproduction not established — the regression test passes on the base commit");
  });
  test("flaky on base", async () => {
    const out = await reproduce(harness({ runs: [FAIL, PASS] }).ctx);
    expect(out.blocked).toBe("missing evidence: reproduction not established — the regression test is flaky on the base commit (fail, pass)");
    const out2 = await reproduce(harness({ runs: [PASS, FAIL] }).ctx);
    expect(out2.blocked).toContain("(pass, fail)");
  });
  test("setup error on base is never the failure", async () => {
    const out = await reproduce(harness({ runs: [SETUP, SETUP] }).ctx);
    expect(out.blocked).toBe("missing evidence: reproduction not established — setup error on the base commit: error: Cannot find module './nope'");
  });
  test("one setup error and one assertion failure is still a setup error", async () => {
    const out = await reproduce(harness({ runs: [FAIL, SETUP] }).ctx);
    expect(out.blocked).toContain("setup error on the base commit");
  });
  test("a run that cannot start is unavailable, not a classified run", async () => {
    const h = harness({ runs: [{ exit: null, output: "", note: "unavailable: spawn error: ENOENT" }] });
    const out = await reproduce(h.ctx);
    expect(out.unavailable).toBe("reproduction: unavailable: spawn error: ENOENT");
    expect(out.blocked).toBeUndefined();
    expect(h.released).toEqual(["/wt-base"]);
  });
  test("a skipped run (time budget) is unavailable", async () => {
    const out = await reproduce(harness({ runs: [{ exit: null, output: "", note: "skipped: total time budget" }] }).ctx);
    expect(out.unavailable).toContain("skipped: total time budget");
  });
});

describe("reproduce: step 8 head", () => {
  test("flaky at head", async () => {
    const h = harness({ runs: [FAIL, FAIL, PASS, FAIL] });
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBe("missing evidence: the regression test is flaky at your commit");
    expect(h.released).toEqual(["/wt-base"]);
  });
  test("fails at head: a failing result, not blocked", async () => {
    const out = await reproduce(harness({ runs: [FAIL, FAIL, FAIL, FAIL] }).ctx);
    expect(out.blocked).toBeUndefined();
    expect(out.unavailable).toBeUndefined();
    const last = out.evidence.at(-1)!;
    expect(last).toMatchObject({ kind: "reproduction", name: "reproduced", ok: false, note: "the regression test fails at your commit" });
    expect(out.evidence.some((e) => !e.ok)).toBe(true);
  });
  test("a setup error at head is a failure too", async () => {
    const out = await reproduce(harness({ runs: [FAIL, FAIL, SETUP, SETUP] }).ctx);
    expect(out.evidence.at(-1)).toMatchObject({ ok: false, note: "the regression test fails at your commit" });
  });
});

describe("reproduce: release and never throw", () => {
  test("release is called after a throw in a run", async () => {
    const h = harness({ throwAt: 1, runs: [FAIL, FAIL] });
    const out = await reproduce(h.ctx);
    expect(out.unavailable).toContain("reproduction:");
    expect(out.unavailable).toContain("boom");
    expect(h.released).toEqual(["/wt-base"]);
  });
});

describe("reproduce: JUnit", () => {
  function junitHarness(reports: Array<string | undefined>, runs: Array<{ exit: number | null; output: string }>, max = 1_000_000) {
    const root = mkdtempSync(join(tmpdir(), "neo-rep-junit-"));
    const base = join(root, "base"); const head = join(root, "head");
    mkdirSync(join(base, ".neo/scratch"), { recursive: true }); mkdirSync(join(head, ".neo/scratch"), { recursive: true });
    const h = harness({ runs, policy: { reproduce: { ...SPEC, junit: ".neo/scratch/junit.xml" } }, bug: { junitMaxBytes: max } });
    h.ctx.worktree = head;
    const inner = h.ctx.execOut;
    const existedBefore: boolean[] = [];
    let i = 0;
    h.ctx.execOut = async (name, argv, t, cwd) => {
      const f = join(cwd, ".neo/scratch/junit.xml");
      existedBefore.push(await Bun.file(f).exists());
      const r = await inner(name, argv, t, cwd);
      const rep = reports[i++];
      if (rep !== undefined) writeFileSync(f, rep);
      return r;
    };
    h.ctx.prepare = async () => ({ ok: true, path: base, evidence: [] });
    return { h, existedBefore, base, head };
  }
  const suite = (t: number, f: number, e = 0) => `<testsuite name="s" tests="${t}" failures="${f}" errors="${e}" skipped="0"/>`;

  test("the report decides the class; the file is deleted before each run", async () => {
    const stale = suite(1, 1);
    const { h, base, head, existedBefore } = junitHarness(
      [suite(1, 1), suite(1, 1), suite(1, 0), suite(1, 0)],
      [{ exit: 1, output: "Cannot find module" }, { exit: 1, output: "" }, { exit: 0, output: "" }, { exit: 0, output: "" }],
    );
    writeFileSync(join(base, ".neo/scratch/junit.xml"), stale);
    writeFileSync(join(head, ".neo/scratch/junit.xml"), stale);
    const out = await reproduce(h.ctx);
    expect(out.blocked).toBeUndefined();
    expect(out.evidence.at(-1)).toMatchObject({ name: "reproduced", ok: true });
    expect(existedBefore.every((x) => x === false)).toBe(true);
  });
  test("a missing report is a setup error", async () => {
    const { h } = junitHarness([undefined, undefined], [FAIL, FAIL]);
    expect((await reproduce(h.ctx)).blocked).toContain("setup error on the base commit");
  });
  test("zero tests is a setup error", async () => {
    const { h } = junitHarness([suite(0, 0), suite(0, 0)], [FAIL, FAIL]);
    expect((await reproduce(h.ctx)).blocked).toContain("setup error on the base commit");
  });
  test("an over-sized report counts as missing", async () => {
    const { h } = junitHarness([suite(1, 1), suite(1, 1)], [FAIL, FAIL], 10);
    expect((await reproduce(h.ctx)).blocked).toContain("setup error on the base commit");
  });
  test("a report with errors is a setup error", async () => {
    const { h } = junitHarness([suite(1, 1, 1), suite(1, 1, 1)], [FAIL, FAIL]);
    expect((await reproduce(h.ctx)).blocked).toContain("setup error on the base commit");
  });
});

afterEach(() => {});

// W8's container-backed Git adapter is asynchronous; reproduction must use the same seam.
test("reproduction awaits async Git apply refusal and cleanup", async () => {
  const h = harness();
  h.ctx.git = {
    ...h.ctx.git,
    diff: async () => DIFF_NEW,
    show: async () => undefined,
    apply: async () => false,
  };
  h.ctx.release = async (path) => { await Promise.resolve(); h.released.push(path); };
  const out = await reproduce(h.ctx);
  expect(out.unavailable).toBe("reproduction: the test-only change does not apply at the base commit");
  expect(h.calls).toHaveLength(0);
  expect(h.released).toEqual(["/wt-base"]);
});

test("reproduction awaits async control facts and release before returning evidence", async () => {
  const h = harness({ diff: DIFF_MOD, baseHas: ["tests/r.test.ts"], runs: [PASS, FAIL, FAIL, PASS, PASS] });
  const original = h.ctx.git;
  h.ctx.git = {
    ...original,
    diff: async (...args) => original.diff(...args),
    show: async (...args) => original.show(...args),
    apply: async (...args) => original.apply(...args),
  };
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const removed = new Promise<void>((resolve) => { release = resolve; });
  h.ctx.release = async (path) => { entered(); await removed; h.released.push(path); };
  let finished = false;
  const pending = reproduce(h.ctx).then((result) => { finished = true; return result; });
  await started;
  expect(finished).toBe(false);
  expect(h.released).toEqual([]);
  release();
  const out = await pending;
  expect(out.unavailable).toBeUndefined();
  expect(out.blocked).toBeUndefined();
  expect(out.evidence.at(-1)).toMatchObject({ name: "reproduced", ok: true });
  expect(h.calls.map((call) => call.name)).toEqual(["control", "base-1", "base-2", "head-1", "head-2"]);
  expect(h.released).toEqual(["/wt-base"]);
});

test("private junit reproduction awaits confined removal and report reads", async () => {
  const h = harness({runs: [FAIL, FAIL, PASS, PASS], policy: {reproduce: {...SPEC, junit: "report.xml"}}});
  const events: string[] = [];
  let n = 0;
  h.ctx.files = {
    removeJunit: async (file: string) => { await Promise.resolve(); events.push(`remove:${file}`); },
    readJunit: async (file: string) => { await Promise.resolve(); events.push(`read:${file}`); return {tests: 1, failures: ++n <= 2 ? 1 : 0, errors: 0, skipped: 0}; },
  } as unknown as import("../src/engine/verify-files").VerifyFiles;
  const original = h.ctx.execOut;
  h.ctx.execOut = async (...args) => { expect(events.at(-1)).toBe(`remove:${args[3]}/report.xml`); return original(...args); };
  const out = await reproduce(h.ctx);
  expect(out.unavailable).toBeUndefined();
  expect(out.blocked).toBeUndefined();
  expect(out.evidence.at(-1)?.name).toBe("reproduced");
  expect(events).toHaveLength(8);
  expect(h.released).toEqual(["/wt-base"]);
});

test("private junit file service failure is unavailable and releases reproduction tree", async () => {
  const h = harness({policy: {reproduce: {...SPEC, junit: "report.xml"}}});
  h.ctx.files = {removeJunit: async () => {throw new Error("confined read unavailable");}} as unknown as import("../src/engine/verify-files").VerifyFiles;
  const out = await reproduce(h.ctx);
  expect(out.unavailable).toContain("confined read unavailable");
  expect(h.calls).toHaveLength(0);
  expect(h.released).toEqual(["/wt-base"]);
});
