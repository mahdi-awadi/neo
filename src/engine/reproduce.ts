/**
 * The reproduction gate (WCCA W2, spec 2026-11-06-wcca-w2-find-the-bug.md §3.9, §5.3, §5.4; ADR-0086).
 *
 * A bug order's test-only change must FAIL on the base commit with an assertion and PASS at head, twice each.
 * `reproduce(ctx)` is an evidence producer on the W1 seam: it never throws, and it never yields a pass from a
 * missing command, a git error, a spawn error or a timeout. Every engine command runs through `ctx.execOut`
 * (which is `runCommand` under the verification's env, cap, budget and abort). The pure parts (the classifier,
 * the JUnit counts, the argv expansion, the test-only change) are exported and tested alone.
 */
import { realVerifyFiles, type VerifyFiles } from "./verify-files";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { causeLine } from "./cause";
import { parseDiff } from "./diff-lint";
import type { Evidence } from "./verdict";
import type { Awaitable, ProducerOut, VerifyGit, VerifyInput } from "./verify";
import type { VerifyCfg } from "./verify-cfg";
import type { ReproduceSpec, ResolvedPolicy } from "./verify-policy";

export type RunClass = "pass" | "assertion_failure" | "setup_error";
export interface Classifier { failExit: number[]; setupPatterns: RegExp[]; assertionPatterns: RegExp[] }
export interface JunitCounts { tests: number; failures: number; errors: number; skipped: number }

const PLACEHOLDER_FILES = "{files}";
const PLACEHOLDER_DIRS = "{dirs}";
const EXCERPT_LINE_CHARS = 200;
const SHA_SHORT = 7;
/** A name git quotes (control bytes, quotes, backslashes) is never a test file we run. */
export const ODD_NAME = /[\x00-\x1f\x7f"\\]/;

// ---------------------------------------------------------------------------------------------------------
// Pure parts

function compile(list: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const s of list) {
    try { out.push(new RegExp(s)); } catch { /* the policy parser refuses bad patterns; skip one that slipped through */ }
  }
  return out;
}

/** The policy's lists win over the config defaults. Strings are compiled once. */
export function classifierFor(spec: ReproduceSpec, bug: VerifyCfg["bug"]): Classifier {
  return {
    failExit: spec.failExit ?? bug.failExit,
    setupPatterns: compile(spec.setupPatterns ?? bug.setupPatterns),
    assertionPatterns: compile(spec.assertionPatterns ?? bug.assertionPatterns),
  };
}

const COUNT_KEYS = ["tests", "failures", "errors", "skipped"] as const;

function attrs(tag: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const a of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) m.set(a[1], a[2]);
  return m;
}

/** Sum `tests`, `failures`, `errors`, `skipped` over every `<testsuite>` tag, else over the `<testsuites>` root. */
export function parseJunitCounts(xml: string): JunitCounts | undefined {
  const sum = (tags: string[]): JunitCounts | undefined => {
    const total: JunitCounts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
    let any = false;
    for (const t of tags) {
      const a = attrs(t);
      for (const k of COUNT_KEYS) {
        const v = a.get(k);
        if (v === undefined) continue;
        if (!/^\d{1,9}$/.test(v)) return undefined;
        total[k] += Number(v);
        any = true;
      }
    }
    return any ? total : undefined;
  };
  const suites = [...xml.matchAll(/<testsuite\b[^>]*>/g)].map((m) => m[0]);
  const roots = [...xml.matchAll(/<testsuites\b[^>]*>/g)].map((m) => m[0]);
  if (suites.length === 0 && roots.length === 0) return undefined;
  // A malformed number anywhere in the suites is malformed, not "fall back to the root".
  const fromSuites = sum(suites);
  if (fromSuites) return fromSuites;
  if (suites.some((t) => COUNT_KEYS.some((k) => { const v = attrs(t).get(k); return v !== undefined && !/^\d{1,9}$/.test(v); }))) return undefined;
  return sum(roots);
}

/** §5.4: the first matching row. */
export function classifyRun(
  r: { exit: number | null; timedOut: boolean; output: string }, c: Classifier, junit?: JunitCounts | "missing",
): RunClass {
  if (r.timedOut) return "setup_error";
  if (junit === "missing") return "setup_error";
  if (junit) {
    if (junit.tests === 0) return "setup_error";
    if (junit.errors > 0) return "setup_error";
    if (junit.failures > 0) return "assertion_failure";
    return r.exit === 0 ? "pass" : "setup_error";
  }
  if (r.exit === 0) return "pass";
  if (c.setupPatterns.some((p) => p.test(r.output))) return "setup_error";
  if (r.exit !== null && c.failExit.includes(r.exit) && c.assertionPatterns.some((p) => p.test(r.output))) return "assertion_failure";
  return "setup_error";
}

/** Added and modified files of a `base head` test-path diff (a rename counts as its new path); deleted ones apart. */
export function testOnlyChange(diff: string): { files: string[]; deleted: string[] } {
  const files: string[] = [];
  const deleted: string[] = [];
  for (const f of parseDiff(diff)) {
    if (f.deleted) {
      if (f.oldPath && f.oldPath !== "/dev/null") deleted.push(f.oldPath);
    } else if (f.newPath && f.newPath !== "/dev/null") files.push(f.newPath);
  }
  return { files: [...new Set(files)], deleted: [...new Set(deleted)] };
}

/** `{files}` → `./<path>` per file (a name like `--x.test.ts` never becomes an option); `{dirs}` → unique `./<dir>`. */
export function expandRun(run: string[], files: string[]): string[] {
  const out: string[] = [];
  for (const w of run) {
    if (w === PLACEHOLDER_FILES) out.push(...files.map((f) => `./${f}`));
    else if (w === PLACEHOLDER_DIRS) {
      const dirs = new Set<string>();
      for (const f of files) {
        const i = f.lastIndexOf("/");
        dirs.add(i < 0 ? "./" : `./${f.slice(0, i)}`);
      }
      out.push(...dirs);
    } else out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The producer

export interface ReproduceCtx {
  files?: VerifyFiles;
  input: VerifyInput; cfg: VerifyCfg; head: string; baseSha: string; worktree: string; policy: ResolvedPolicy;
  testGlobs: string[]; git: VerifyGit;
  /** One engine command like a check (env, cap, budget, abort), returning the kept output too. */
  execOut(name: string, argv: string[], timeoutMs: number | undefined, cwd: string): Promise<{ ev: Evidence; output: string }>;
  /** A worktree at `sha` with the frozen policy files written over it and the frozen setup run there. */
  prepare(sha: string, key: string): Promise<{ ok: true; path: string; evidence: Evidence[] } | { ok: false; reason: string; evidence: Evidence[] }>;
  release(path: string): Awaitable<void>;
}

function firstErrorLine(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const hit = lines.find((l) => /error|fail|cannot|not found|expected/i.test(l)) ?? lines[0] ?? "no output";
  return hit.slice(0, EXCERPT_LINE_CHARS);
}

const LABEL: Record<RunClass, string> = { pass: "pass", assertion_failure: "fail", setup_error: "setup error" };

class Stop extends Error {
  constructor(readonly out: Omit<ProducerOut, "evidence">) { super("stop"); }
}

export async function reproduce(ctx: ReproduceCtx): Promise<ProducerOut> {
  const evidence: Evidence[] = [];
  const blocked = (reason: string): ProducerOut => ({ evidence, blocked: reason });
  const unavailable = (reason: string): ProducerOut => ({ evidence, unavailable: `reproduction: ${reason}` });
  let basePath: string | undefined;
  try {
    // 1. Cause.
    const c = ctx.input.cause;
    const noChange = ctx.input.claim?.status === "no_change_needed";
    if (c) {
      evidence.push({ kind: "cause", name: "cause", source: "worker", ok: true, ref: `cause:${c.id}`, note: causeLine(c) });
    }
    if (noChange) {
      if (c?.kind === "no_defect") return { evidence };
      return blocked("missing evidence: a no-change claim on a bug needs a cause record with noDefectFound");
    }
    if (!c) return blocked("missing evidence: no cause recorded — call the `cause` tool first");
    if (c.kind === "no_defect") return blocked("missing evidence: the cause record says no defect was found; record the suspected cause you fixed");

    // 2. Command.
    const spec = ctx.policy?.reproduce;
    if (!spec) return blocked("reproduction command not declared (.neo/checks.json `reproduce`) — the operator adds and accepts it");
    const classifier = classifierFor(spec, ctx.cfg.bug);

    // 3. Test-only change.
    const diff = await ctx.git.diff(ctx.input.folder, ctx.baseSha, ctx.head, ctx.testGlobs.map((g) => `:(glob)${g}`), true);
    if (diff === undefined) return unavailable("cannot read the test-only diff");
    const { files } = testOnlyChange(diff);
    if (files.length === 0) return blocked(`missing evidence: no regression test in the change (test paths: ${ctx.testGlobs.join(", ")})`);
    if (files.length > ctx.cfg.bug.maxTestFiles) {
      return blocked(`missing evidence: ${files.length} test files changed; keep the regression test to at most ${ctx.cfg.bug.maxTestFiles} files`);
    }
    const odd = files.find((f) => ODD_NAME.test(f));
    if (odd !== undefined) return blocked(`missing evidence: a test file name has a control character or a quoting character: ${JSON.stringify(odd)}`);

    // 4. Base worktree.
    const key = `repro-${ctx.input.orderId}-${ctx.head.slice(0, SHA_SHORT)}`.replace(/[^A-Za-z0-9._-]/g, "_");
    const prep = await ctx.prepare(ctx.baseSha, key);
    evidence.push(...prep.evidence);
    if (!prep.ok) return unavailable(prep.reason);
    basePath = prep.path;

    // One classified run. A run the engine could not make is `unavailable`, never a class.
    const runOnce = async (name: string, cwd: string, runFiles: string[], expected: RunClass): Promise<{ cls: RunClass; output: string }> => {
      const junitFile = spec.junit ? safeJoin(cwd, spec.junit) : undefined;
      if (spec.junit && !junitFile) throw new Stop({ unavailable: "reproduction: the junit path leaves the worktree" });
      if (junitFile) await (ctx.files ?? realVerifyFiles).removeJunit(junitFile);
      const { ev, output } = await ctx.execOut(name, expandRun(spec.run, runFiles), spec.timeoutMs, cwd);
      if (ev.note && /^(unavailable|skipped):/.test(ev.note)) {
        evidence.push({ ...ev, kind: "reproduction", name, ok: false });
        throw new Stop({ unavailable: `reproduction: ${ev.note}` });
      }
      const junit = junitFile ? await (ctx.files ?? realVerifyFiles).readJunit(junitFile, ctx.cfg.bug.junitMaxBytes) : undefined;
      const cls = classifyRun({ exit: ev.exit ?? null, timedOut: ev.timedOut === true, output }, classifier, junit);
      evidence.push({ ...ev, kind: "reproduction", name, ok: cls === expected, note: cls });
      return { cls, output };
    };

    // 5. Control run: the test files that already exist at the base must pass there.
    const present: string[] = [];
    if (ctx.cfg.bug.controlRun) {
      for (const file of files) {
        if (await ctx.git.show(ctx.input.folder, ctx.baseSha, file) !== undefined) present.push(file);
      }
    }
    if (ctx.cfg.bug.controlRun) {
      if (present.length > 0) {
        const r = await runOnce("control", basePath, present, "pass");
        if (r.cls !== "pass") return blocked(`missing evidence: reproduction not established — the tests fail on the base commit without your change: ${firstErrorLine(r.output)}`);
      } else {
        evidence.push({ kind: "reproduction", name: "control", source: "engine", ok: true, note: "control: skipped (every test file is new)" });
      }
    }

    // 6. Apply the test-only diff.
    if (!await ctx.git.apply(basePath, diff)) return unavailable("the test-only change does not apply at the base commit");

    // 7. Experiment on base.
    const runs = Math.max(1, ctx.cfg.bug.reproRuns);
    const base: Array<{ cls: RunClass; output: string }> = [];
    for (let i = 1; i <= runs; i++) base.push(await runOnce(`base-${i}`, basePath, files, "assertion_failure"));
    if (!base.every((r) => r.cls === "assertion_failure")) {
      if (base.every((r) => r.cls === "pass")) return blocked("missing evidence: reproduction not established — the regression test passes on the base commit");
      if (base.some((r) => r.cls === "pass")) {
        return blocked(`missing evidence: reproduction not established — the regression test is flaky on the base commit (${base.map((r) => LABEL[r.cls]).join(", ")})`);
      }
      const bad = base.find((r) => r.cls === "setup_error") ?? base[0];
      return blocked(`missing evidence: reproduction not established — setup error on the base commit: ${firstErrorLine(bad.output)}`);
    }

    // 8. Head.
    const head: RunClass[] = [];
    for (let i = 1; i <= runs; i++) head.push((await runOnce(`head-${i}`, ctx.worktree, files, "pass")).cls);
    if (!head.every((k) => k === "pass")) {
      if (head.some((k) => k === "pass")) return blocked("missing evidence: the regression test is flaky at your commit");
      evidence.push({ kind: "reproduction", name: "reproduced", source: "engine", ok: false, ref: files.join(","), note: "the regression test fails at your commit" });
      return { evidence };
    }

    // 9. Summary.
    evidence.push({
      kind: "reproduction", name: "reproduced", source: "engine", ok: true, ref: files.join(","),
      note: `fails on the base commit (assertion), passes at ${ctx.head.slice(0, SHA_SHORT)}`,
    });
    return { evidence };
  } catch (e) {
    if (e instanceof Stop) return { evidence, ...e.out };
    return unavailable(e instanceof Error ? e.message : String(e));
  } finally {
    // 10. The base worktree always goes.
    if (basePath !== undefined) {
      try { await ctx.release(basePath); } catch { /* verify's finally and the boot sweep catch the rest */ }
    }
  }
}

function safeJoin(root: string, rel: string): string | undefined {
  if (isAbsolute(rel)) return undefined;
  const full = resolve(root, rel);
  const back = relative(resolve(root), full);
  return back === "" || back.startsWith("..") || isAbsolute(back) ? undefined : join(root, back);
}

/** The report's counts; a missing, over-sized, unreadable or malformed report is "missing" (fail closed). */
export function readJunit(file: string, maxBytes: number): JunitCounts | "missing" {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > maxBytes) return "missing"; // a FIFO would block the only thread
    return parseJunitCounts(readFileSync(file, "utf8")) ?? "missing";
  } catch {
    return "missing";
  }
}
