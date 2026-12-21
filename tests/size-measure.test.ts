// ADR-0072: the guard measures a run's own change with git (spec §5.3, AC 9 — the measure part), from the
// one run baseline the commit finish shares (ADR-0037). Temp git repos made by the test.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { readRunBaseline, readRunBaselineAsync, runBaseline, realCommitFinishGit } from "../src/engine/commit-finish";
import { measureRunChange } from "../src/engine/size-guard";
import { gitRun } from "../src/engine/git-read";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "../src/engine/order-size";
import { DEFAULT_PLAN_PATHS } from "../src/engine/plans";

const RULES = () => compileSizeRules(DEFAULT_SIZES_CFG, "p", DEFAULT_PLAN_PATHS);

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

/** A repo with `src/a.ts` (2 lines) and `src/b.ts` committed; returns the folder and its start sha. */
function repo(): { dir: string; start: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-sm-"));
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "a\nb\n");
  writeFileSync(join(dir, "src", "b.ts"), "x\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { dir, start: sh(dir, "rev-parse", "HEAD") };
}
const measure = (dir: string, start: string | undefined, extra: Partial<Parameters<typeof measureRunChange>[0]> = {}) =>
  measureRunChange({ folder: dir, startSha: start, baseline: runBaseline(dir), rules: RULES(), ...extra });

test("a committed and an uncommitted change since the start are both counted, with numstat lines", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  writeFileSync(join(dir, "src", "a.ts"), "a\nc\nd\n"); // 1 deleted, 2 added
  sh(dir, "commit", "-qam", "work");
  writeFileSync(join(dir, "src", "b.ts"), "y\n"); // 1 deleted, 1 added, uncommitted
  const m = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect([...m.files.entries()].sort()).toEqual([["src/a.ts", 3], ["src/b.ts", 2]]);
  expect(m.lines).toBe(5);
  expect(m.created.size).toBe(0);
  expect(m.services.size).toBe(0);
});

test("a new untracked file counts its lines and is created; a binary file is a file with 0 lines", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  writeFileSync(join(dir, "src", "new.ts"), "1\n2\n3");
  writeFileSync(join(dir, "src", "blob.bin"), Buffer.from([0, 1, 2, 0, 10]));
  const m = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect(m.files.get("src/new.ts")).toBe(3);
  expect(m.files.get("src/blob.bin")).toBe(0);
  expect([...m.created].sort()).toEqual(["src/blob.bin", "src/new.ts"]);
  // A committed binary file too.
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "files");
  const m2 = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect(m2.files.get("src/blob.bin")).toBe(0);
  expect(m2.files.get("src/new.ts")).toBe(3);
  expect(m2.created.has("src/new.ts")).toBe(true);
});

test("a rename counts both paths; a deletion counts", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  sh(dir, "mv", "src/b.ts", "src/c.ts");
  rmSync(join(dir, "src", "a.ts"));
  const m = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect([...m.files.keys()].sort()).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  expect(m.files.get("src/a.ts")).toBe(2);
});

test("a path dirty before the run and untouched is not counted; touched again, it is", () => {
  const { dir, start } = repo();
  writeFileSync(join(dir, "src", "a.ts"), "operator's edit\n");
  writeFileSync(join(dir, "src", "local.ts"), "untracked before the run\n");
  const baseline = runBaseline(dir);
  expect(measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!.files.size).toBe(0);
  writeFileSync(join(dir, "src", "a.ts"), "operator's edit, then the worker's longer change\n");
  const m = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect([...m.files.keys()]).toEqual(["src/a.ts"]);
});

test("ignored paths (docs/**, *.md) are not counted; services come from Dockerfile folders", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "x.ts"), "doc\n");
  writeFileSync(join(dir, "README.md"), "readme\n");
  mkdirSync(join(dir, "services", "core-service", "api"), { recursive: true });
  mkdirSync(join(dir, "ui", "agency-ui"), { recursive: true });
  writeFileSync(join(dir, "services", "core-service", "Dockerfile"), "FROM x\n");
  writeFileSync(join(dir, "ui", "agency-ui", "Containerfile"), "FROM y\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "services");
  const base2 = runBaseline(dir);
  const start2 = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "services", "core-service", "api", "h.go"), "package api\n");
  writeFileSync(join(dir, "ui", "agency-ui", "page.tsx"), "x\n");
  writeFileSync(join(dir, "src", "a.ts"), "shared\n");
  const m = measureRunChange({ folder: dir, startSha: start2, baseline: base2, rules: RULES() })!;
  expect([...m.files.keys()].sort()).toEqual(["services/core-service/api/h.go", "src/a.ts", "ui/agency-ui/page.tsx"]);
  expect([...m.services].sort()).toEqual(["services/core-service", "ui/agency-ui"]);
  // The first measure: the Dockerfiles are part of the change; the docs and the README are not.
  const first = measureRunChange({ folder: dir, startSha: start, baseline, rules: RULES() })!;
  expect([...first.files.keys()].some((p) => p.startsWith("docs/") || p.endsWith(".md"))).toBe(false);
});

test("a folder inside a repo measures its own paths, folder-relative", () => {
  const { dir, start } = repo();
  const sub = join(dir, "src");
  const baseline = runBaseline(sub);
  writeFileSync(join(dir, "src", "a.ts"), "changed\n");
  writeFileSync(join(dir, "top.ts"), "outside the folder\n");
  const m = measureRunChange({ folder: sub, startSha: start, baseline, rules: RULES() })!;
  expect([...m.files.keys()]).toEqual(["a.ts"]);
});

test("creation and rename facts keep literal control characters and Arabic names under a subfolder", () => {
  const { dir, start } = repo();
  const folder = join(dir, "src");
  const baseline = runBaseline(folder);
  const names = ["جدول.ts", "new\tpath.ts", "quote\".ts", "line\nbreak.ts", ":head.ts"];
  for (const [i, name] of names.entries()) writeFileSync(join(folder, name), `new ${i}\n`);
  sh(dir, "mv", "src/a.ts", "src/target\nfile.ts");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "record");
  const calls: string[] = [];
  const change = measureRunChange({ folder, startSha: start, baseline, rules: RULES(), git: (f, args) => {
    calls.push(args[0]!);
    return gitRun(f, args);
  } })!;
  expect([...change.created].sort()).toEqual([...names].sort());
  expect(change.lines).toBe(names.length);
  expect(change.files.get("a.ts")).toBe(0);
  expect(change.files.get("target\nfile.ts")).toBe(0);
  expect(calls).toEqual(["check-ignore", "diff", "ls-files"]);
});

test("a dirty baseline still needs the exact Git prefix and refuses to guess it", () => {
  const { dir, start } = repo();
  const folder = join(dir, "src");
  writeFileSync(join(folder, "a.ts"), "before");
  const got = measure(folder, start, { git: (f, args) => args[0] === "rev-parse"
    ? { status: 128, stdout: "", stderr: "" } : gitRun(f, args) });
  expect(got).toBeUndefined();
});

test("the size guard gets a fresh HEAD with each canonical baseline and never borrows it for an injected source", () => {
  const { dir, start } = repo();
  const sub = join(dir, "src");
  const before = runBaseline(sub)!;
  expect(before.startSha).toBe(start);
  sh(dir, "commit", "--allow-empty", "-qm", "next");
  const after = runBaseline(sub)!;
  expect(after.startSha).toBe(sh(dir, "rev-parse", "HEAD"));
  expect(after.startSha).not.toBe(before.startSha);
  const custom = runBaseline(sub, { ...realCommitFinishGit, root: () => "/private", status: () => [] })!;
  expect(custom.root).toBe("/private");
  expect(custom.startSha).toBeUndefined();
});

test("the size guard ignores untouched baseline files under a leading-space prefix", () => {
  const { dir, start } = repo();
  const folder = join(dir, " sub");
  mkdirSync(folder);
  writeFileSync(join(folder, "previous.ts"), "before");
  const baseline = runBaseline(folder);
  writeFileSync(join(folder, "new.ts"), "new");
  const measured = measureRunChange({ folder, startSha: start, baseline, rules: RULES() })!;
  expect([...measured.files.keys()]).toEqual(["new.ts"]);
});

test("a repository with no commit at the start diffs against the empty tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-sm-empty-"));
  sh(dir, "init", "-q", "-b", "main");
  const baseline = runBaseline(dir);
  expect(baseline?.root).toBe(dir);
  expect(baseline?.startSha).toBeUndefined();
  writeFileSync(join(dir, "a.ts"), "1\n2\n");
  sh(dir, "add", "a.ts");
  const m = measure(dir, undefined, { baseline })!;
  expect(m.files.get("a.ts")).toBe(2);
  expect(m.created.has("a.ts")).toBe(true);
});

test("a folder outside git → undefined; a git that fails → undefined", () => {
  const plain = mkdtempSync(join(tmpdir(), "neo-sm-nogit-"));
  writeFileSync(join(plain, "x.ts"), "x\n");
  expect(measure(plain, undefined)).toBeUndefined();
  const { dir, start } = repo();
  const failure = { status: null, stdout: "", stderr: "" };
  expect(measure(dir, start, { git: () => failure })).toBeUndefined();
  // Only the diff fails: still undefined, never a partial measure.
  expect(measure(dir, start, { git: (f, a) => (a[0] === "diff" ? failure : gitRun(f, a)) })).toBeUndefined();
  expect(measure(dir, start, { git: (f, a) => (a[0] === "ls-files" ? failure : gitRun(f, a)) })).toBeUndefined();
});

test("a failed check-ignore cannot authorize a partial size measurement or further reads", () => {
  const { dir, start } = repo();
  writeFileSync(join(dir, "src/a.ts"), "dirty before launch\n"); // needs the repo-relative ownership prefix
  for (const status of [null, 128, 0, 1]) {
    const calls: string[] = [];
    const change = measure(dir, start, { git: (folder, args) => {
      calls.push(args[0]!);
      return args[0] === "check-ignore" ? { status, stdout: "", stderr: "" } : gitRun(folder, args);
    } });
    expect(!!change).toBe(status === 1);
    expect(calls).toEqual(status === 1 ? ["rev-parse", "check-ignore", "diff", "ls-files"] : ["rev-parse", "check-ignore"]);
  }
});

test("only previously dirty files require a repeat fingerprint when measuring large changes", () => {
  const reads: string[] = [];
  let version = "first";
  const baseline = runBaseline("/checkout", {
    ...realCommitFinishGit, root: () => "/checkout", status: () => ["existing.ts"],
    fingerprint: (path) => { reads.push(path); return version; },
  })!;
  expect(Array.from({ length: 1000 }, (_, n) => `new-${n}.ts`).every(path => baseline.own(path))).toBe(true);
  expect(baseline.own("existing.ts")).toBe(false);
  version = "second";
  expect(baseline.own("existing.ts")).toBe(true);
  expect(reads.length).toBe(3);
  expect(new Set(reads)).toEqual(new Set(["/checkout/existing.ts"]));
});

test("runBaseline: outside git → undefined; inside, own() is true for clean paths and changed dirty ones", () => {
  expect(runBaseline(mkdtempSync(join(tmpdir(), "neo-sm-nogit-")))).toBeUndefined();
  const { dir } = repo();
  writeFileSync(join(dir, "src", "a.ts"), "dirty\n");
  const b = runBaseline(dir)!;
  expect(b.root.length).toBeGreaterThan(0);
  expect(b.own("src/a.ts")).toBe(false);
  expect(b.own("src/b.ts")).toBe(true);
  writeFileSync(join(dir, "src", "a.ts"), "dirty and changed again\n");
  expect(b.own("src/a.ts")).toBe(true);
});

// ── Review fixes (ADR-0072 as built) ─────────────────────────────────────────────────────────────────

test("review: untracked paths are filtered by the baseline and the ignore list BEFORE their contents are read", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "big.ts"), "x\n".repeat(10));
  writeFileSync(join(dir, "notes.md"), "n\n");
  writeFileSync(join(dir, "src", "new.ts"), "1\n2\n");
  const read: string[] = [];
  const files = { exists: (p: string) => require("node:fs").existsSync(p), read: (p: string) => (read.push(p), "1\n2\n") };
  const m = measure(dir, start, { files, baseline })!;
  expect([...m.files.keys()]).toEqual(["src/new.ts"]);
  expect(read).toEqual([join(dir, "src", "new.ts")]);
  // The ignored paths are listed (for the secrets and deploy rules), never read and never counted.
  expect([...m.ignored].sort()).toEqual(["docs/big.ts", "notes.md"]);
});

test("review: past the standard file limit no more untracked contents are read", () => {
  const { dir, start } = repo();
  const baseline = runBaseline(dir);
  for (let i = 0; i < 40; i++) writeFileSync(join(dir, "src", `n${i}.ts`), "x\n");
  let reads = 0;
  const files = { exists: (p: string) => require("node:fs").existsSync(p), read: () => (reads++, "x\n") };
  const m = measure(dir, start, { files, baseline })!;
  expect(m.files.size).toBe(40);
  expect(reads).toBe(DEFAULT_SIZES_CFG.standard.maxFiles + 1);
});

test("a run baseline preserves the exact root when fingerprinting existing dirty files", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "neo-sm-space-")), "checkout ");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "dirty.ts"), "before");
  const baseline = runBaseline(dir)!;
  expect(baseline.root).toBe(dir);
  expect(baseline.own("dirty.ts")).toBe(false);
  writeFileSync(join(dir, "dirty.ts"), "changed");
  expect(baseline.own("dirty.ts")).toBe(true);
});

test("async checkout discovery preserves the exact launch HEAD and ownership of previously dirty files", async () => {
  const { dir, start } = repo();
  const clean = await readRunBaselineAsync(dir);
  expect(clean).toMatchObject({ kind: "ok", baseline: { cleanAtStart: true, startSha: start } });
  const existing = join(dir, "src", "a.ts");
  writeFileSync(existing, "operator change");
  const r = await readRunBaselineAsync(join(dir, "src"));
  expect(r.kind).toBe("ok");
  if (r.kind !== "ok") throw Error("missing baseline");
  expect(r.baseline.cleanAtStart).toBeUndefined();
  expect(r.baseline.own("src/a.ts")).toBe(false);
  expect(r.baseline.own("src/b.ts")).toBe(true);
  writeFileSync(existing, "updated after launch");
  expect(r.baseline.own("src/a.ts")).toBe(true);
});

test("review: readRunBaseline tells a folder outside git and an ignored folder from a git that failed", () => {
  expect(readRunBaseline(mkdtempSync(join(tmpdir(), "neo-sm-nogit-")))).toEqual({ kind: "none", why: "not-git" });
  const { dir } = repo();
  const ok = readRunBaseline(dir);
  expect(ok.kind).toBe("ok");
  mkdirSync(join(dir, "skip"));
  writeFileSync(join(dir, ".gitignore"), "skip/\n");
  expect(readRunBaseline(join(dir, "skip"))).toEqual({ kind: "none", why: "ignored" });
  // A repository git cannot read (a timeout, an error): failed, never "no baseline".
  const failing = { ...realCommitFinishGit, root: () => undefined };
  expect(readRunBaseline(dir, failing)).toMatchObject({ kind: "failed" });
  const statusFails = { ...realCommitFinishGit, status: () => undefined };
  expect(readRunBaseline(dir, statusFails)).toMatchObject({ kind: "failed" });
  // A broken .git: git cannot read it, but it is a repository.
  const broken = mkdtempSync(join(tmpdir(), "neo-sm-broken-"));
  mkdirSync(join(broken, ".git"));
  writeFileSync(join(broken, ".git", "HEAD"), "garbage, not a ref\n");
  expect(readRunBaseline(broken)).toMatchObject({ kind: "failed" });
  // runBaseline stays the plain form.
  expect(runBaseline(broken)).toBeUndefined();
});
