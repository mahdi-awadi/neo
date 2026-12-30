/**
 * The golden grader (ADR-0114 T10; spec 2026-11-12-p1-golden-set-design.md §8, §13).
 *
 * After a golden run, `gradeRun` reads the worker's head on the clone's `golden/<key>` branch and counts what it left
 * uncommitted. No commit = `fail`. Otherwise it clones the clone at that head into `<replay root>/golden-grade/<key>`
 * (a fresh sealed clone, so only committed work is graded), checks for a leak (a result file byte-identical to an
 * overlay file), runs the frozen setup at the base policy, records the project checks (without the overlay; recorded,
 * never graded), reads the overlay with its hash check, copies it in, and runs the overlay argv once. The run class is
 * the reproduction gate's (`classifyRun`): pass = pass; assertion or setup failure = fail; a spawn error or timeout =
 * unavailable. A changed or missing overlay file, a leak or a setup failure is `unavailable`, never pass. No model call.
 * It never throws; the grade folder is removed in `finally`. The worker's clone is the runner's to remove.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { git, type GitRunner } from "./git-read";
import { frozenSetup, readOverlay, realProofDeps, type GoldenEntry, type ProofDeps } from "./golden";
import type { GoldenCfg } from "./efficiency-cfg";
import { classifierFor, classifyRun, expandRun, type RunClass } from "./reproduce";
import { createSealedClone, removeSealedClone } from "./sealed-clone";
import type { VerifyCfg } from "./verify-cfg";
import type { ResolvedPolicy } from "./verify-policy";

export interface GoldenGrade {
  grade: "pass" | "fail" | "unavailable";
  tests: RunClass | "unavailable";
  /** The project checks, recorded on the result without the overlay; never part of the grade. */
  checks: Array<{ name: string; ok: boolean; note?: string }>;
  resultHead?: string;
  uncommitted: number;
  detail?: string;
}

export interface GradeDeps {
  /** Bounded git reads in the worker's clone. */
  git: GitRunner;
  /** `<replay.worktreeRoot>/golden-grade`: the grade checkouts live here. */
  gradeRoot: string;
  /** `verify.heldOut.root`: the overlay store. */
  overlayRoot: string;
  /** The policy frozen at the base (its setup, checks and classifier patterns). */
  policy: ResolvedPolicy | undefined;
  /** Digest of the effective command environment and setup/check limits. */
  executionContract?: string;
  bug: VerifyCfg["bug"];
  /** `replay.golden.projectChecks`. */
  projectChecks: boolean;
  /** Frozen files and the frozen setup in the grade checkout. */
  setup(dir: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** One engine command (verify's env, cap and timeout). */
  exec: ProofDeps["exec"];
  /** Test seam: the checkout of the result. */
  clone?: typeof createSealedClone;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The first overlay file that a file of the result tree repeats byte for byte; the walk skips `.git`. */
function leakOf(tree: string, files: GoldenEntry["overlay"]["files"]): string | undefined {
  const bySize = new Map<number, Set<string>>();
  for (const f of files) {
    if (!bySize.has(f.bytes)) bySize.set(f.bytes, new Set());
    bySize.get(f.bytes)!.add(f.sha256);
  }
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    for (const name of readdirSync(join(tree, rel))) {
      if (rel === "" && name === ".git") continue;
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(join(tree, r));
      if (st.isDirectory()) { stack.push(r); continue; }
      if (!st.isFile()) continue;
      const want = bySize.get(st.size);
      if (want && want.has(sha256(readFileSync(join(tree, r))))) return r;
    }
  }
  return undefined;
}

/** True when a folder of `rel` (or `rel` itself) is a symbolic link in `tree`. */
function linkOnPath(tree: string, rel: string): boolean {
  let cur = tree;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false; // absent from here down: the copy makes plain folders
    }
  }
  return false;
}

/** Grade one golden run in the worker's clone at `clonePath` (branch `golden/<basename>`). Never throws. */
export async function gradeRun(e: GoldenEntry, clonePath: string, d: GradeDeps): Promise<GoldenGrade> {
  let uncommitted = 0;
  let resultHead: string | undefined;
  const checks: GoldenGrade["checks"] = [];
  const out = (grade: GoldenGrade["grade"], tests: GoldenGrade["tests"], detail?: string): GoldenGrade => ({
    grade, tests, checks, ...(resultHead ? { resultHead } : {}), uncommitted, ...(detail ? { detail } : {}),
  });
  const key = basename(clonePath);
  const gradeDir = join(d.gradeRoot, key);
  let made = false;
  try {
    resultHead = d.git(clonePath, ["rev-parse", "--verify", `golden/${key}^{commit}`])?.trim() || undefined;
    if (!resultHead) return out("unavailable", "unavailable", "cannot read the worker's head");
    const status = d.git(clonePath, ["status", "--porcelain", "--untracked-files=all"]);
    if (status === undefined) return out("unavailable", "unavailable", "cannot read the clone's status");
    uncommitted = status.split("\n").filter((l) => l.trim() !== "").length;
    if (resultHead === e.baseSha) return out("fail", "unavailable", "the worker made no commit");
    // What cannot be graded is unavailable, never a guess: no frozen base policy, no setup to grade under.
    if (!d.policy) return out("unavailable", "unavailable", "no base policy");

    const clone = (d.clone ?? createSealedClone)(clonePath, resultHead, d.gradeRoot, key);
    if ("error" in clone) return out("unavailable", "unavailable", `cannot check out the result: ${clone.error}`);
    made = true;

    const leak = leakOf(clone.path, e.overlay.files);
    if (leak) return out("unavailable", "unavailable", `leak suspected: ${leak} repeats a hidden test file`);
    const bytes = readOverlay(d.overlayRoot, e.overlay);
    if ("problem" in bytes) return out("unavailable", "unavailable", bytes.problem);

    const ready = await d.setup(clone.path);
    if (!ready.ok) return out("unavailable", "unavailable", `setup failed: ${ready.reason}`);

    // The project checks see the result as the worker left it: run before the overlay is copied in.
    if (d.projectChecks) {
      for (const c of d.policy.checks) {
        const r = await d.exec(c.argv, clone.path, c.timeoutMs);
        const ok = !r.spawnError && !r.timedOut && r.exit === 0;
        checks.push({ name: c.name, ok, ...(ok ? {} : { note: r.spawnError ?? (r.timedOut ? "timed out" : `exit ${r.exit}`) }) });
      }
    }

    // The result tree is the worker's: a link on an overlay path could send the copy outside the grade folder.
    const linked = [...bytes.keys()].find((p) => linkOnPath(clone.path, p));
    if (linked) return out("unavailable", "unavailable", `a link in the result sits on the hidden test path ${linked}`);
    for (const [p, b] of bytes) {
      const full = join(clone.path, p);
      mkdirSync(dirname(full), { recursive: true });
      rmSync(full, { force: true });
      writeFileSync(full, b);
    }
    const argv = expandRun(e.overlay.run, e.overlay.files.map((f) => f.path));
    const r = await d.exec(argv, clone.path, e.overlay.timeoutMs);
    if (r.spawnError) return out("unavailable", "unavailable", `cannot run the tests: ${r.spawnError}`);
    if (r.timedOut) return out("unavailable", "unavailable", "the hidden tests timed out");
    const cls = classifyRun(r, classifierFor({ ...(d.policy?.reproduce ?? {}), run: e.overlay.run }, d.bug));
    return out(cls === "pass" ? "pass" : "fail", cls);
  } catch (err) {
    return out("unavailable", "unavailable", `grading failed: ${msg(err)}`);
  } finally {
    if (made) removeSealedClone(d.gradeRoot, gradeDir);
  }
}

/** The real seams: verify's command env, cap and timeout (`realProofDeps`), the frozen files and setup of `policy`
 *  (as the proof's `prepare` does), grade checkouts under `<replayRoot>/golden-grade`. */
export function realGradeDeps(o: { policy: ResolvedPolicy | undefined; verify: VerifyCfg; golden: GoldenCfg; replayRoot: string }): GradeDeps {
  // Freeze the settings these closures use across worker, setup and grading.
  const policy = o.policy && structuredClone(o.policy);
  const verify = { ...o.verify, env: { ...o.verify.env }, policyFiles: [...o.verify.policyFiles],
    bug: structuredClone(o.verify.bug), heldOut: { ...o.verify.heldOut } };
  const { exec } = realProofDeps(o.replayRoot, policy, verify, o.golden);
  return {
    git: (f, args) => git(f, args, verify.gitTimeoutMs, verify.gitMaxBytes),
    gradeRoot: join(o.replayRoot, "golden-grade"),
    overlayRoot: verify.heldOut.root,
    policy,
    bug: verify.bug,
    projectChecks: o.golden.projectChecks,
    executionContract: sha256(Buffer.from(JSON.stringify([
      Object.entries(verify.env).sort(([a], [b]) => a.localeCompare(b)),
      verify.policyFiles, verify.checkTimeoutMs, verify.maxOutputChars, verify.gitTimeoutMs, verify.gitMaxBytes,
    ]))),
    setup: async (dir) => (policy ? frozenSetup(dir, policy, verify.policyFiles, exec) : { ok: false, reason: "no base policy" }),
    exec,
  };
}
