// ADR-0114 T10 (spec §8, §13): the grader. Real git and real `bun test` in a tiny temp repo (tests/fixtures/golden);
// the "worker" is a commit made by the test in the sealed clone. gradeRun never throws; every doubt is `unavailable`.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { storeOverlay, type GoldenEntry, type GoldenOverlay } from "../src/engine/golden";
import { gradeRun, realGradeDeps, type GradeDeps } from "../src/engine/golden-grade";
import { createSealedClone } from "../src/engine/sealed-clone";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { readGoldenCfg } from "../src/engine/efficiency-cfg";
import type { ResolvedPolicy } from "../src/engine/verify-policy";
import { commit, fixtureRepo, gitIn, write } from "./fixtures/golden/repos";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const POLICY: ResolvedPolicy = {
  version: 1, setup: [], checks: [], groups: { migration: [], contract: [] },
  paths: { tests: ["tests/**"], docs: [], ui: [], migration: [], contract: [] },
  locales: [], heldOut: false, files: [], envProbe: [], programs: ["bun"],
};
const FIXED = "export function sum(a: number, b: number): number { return a + b; }\n";
const WRONG = "export function sum(a: number, b: number): number { return a * b; }\n";
const TEST_PATH = "tests/sum.test.ts";

function setup(o: { policy?: ResolvedPolicy; projectChecks?: boolean } = {}) {
  const r = fixtureRepo("assertion");
  const tmp = mkdtempSync(join(tmpdir(), "neo-grade-"));
  cleanups.push(r.cleanup, () => rmSync(tmp, { recursive: true, force: true }));
  const heldOut = join(tmp, "heldout");
  const replayRoot = join(tmp, "replay");
  const testBytes = Buffer.from(gitIn(r.dir, ["show", `${r.head}:${TEST_PATH}`]));
  const overlay: GoldenOverlay = {
    key: `5-${r.head.slice(0, 12)}`, files: [{ path: TEST_PATH, sha256: createHash("sha256").update(testBytes).digest("hex"), bytes: testBytes.length }],
    deleted: [], run: ["bun", "test", "{files}"], timeoutMs: 60_000, baseClass: "assertion_failure", symbols: [],
    proof: { baseRuns: ["assertion_failure"], headRuns: ["pass"], at: 1 },
  };
  storeOverlay(heldOut, overlay, new Map([[TEST_PATH, testBytes]]));
  const e: GoldenEntry = {
    cohort: "g", todoId: 5, label: "bug", project: "fx", folder: r.dir, workKind: "bug", size: "quick", brief: "fix sum",
    baseSha: r.base, headSha: r.head, policyHash: "ph", verifyMode: "enforce", orderIds: ["o1"], how: "run_commits", overlay,
  };
  const clone = createSealedClone(r.dir, r.base, join(replayRoot, "golden"), "5-run1");
  if ("error" in clone) throw new Error(clone.error);
  const verify = { ...DEFAULT_VERIFY_CFG, heldOut: { root: heldOut } };
  const deps: GradeDeps = realGradeDeps({ policy: o.policy ?? POLICY, verify, golden: readGoldenCfg({ projectChecks: o.projectChecks ?? true }), replayRoot });
  return { r, e, clone, deps, heldOut, gradeRoot: join(replayRoot, "golden-grade") };
}

describe("gradeRun", () => {
  test("a result that passes the overlay grades pass", async () => {
    const { e, clone, deps } = setup();
    const w = commit(clone.path, { "src/sum.ts": FIXED }, "work");
    const g = await gradeRun(e, clone.path, deps);
    expect(g).toMatchObject({ grade: "pass", tests: "pass", resultHead: w, uncommitted: 0 });
    expect(Array.isArray(g.checks)).toBe(true);
  });

  test("an assertion failure grades fail", async () => {
    const { e, clone, deps } = setup();
    commit(clone.path, { "src/sum.ts": WRONG }, "work");
    const g = await gradeRun(e, clone.path, deps);
    expect(g).toMatchObject({ grade: "fail", tests: "assertion_failure" });
  });

  test("a tampered overlay is unavailable", async () => {
    const { e, clone, deps, heldOut } = setup();
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    writeFileSync(join(heldOut, ".golden", e.overlay.key, "overlay", TEST_PATH), "test('x', () => {});\n");
    const g = await gradeRun(e, clone.path, deps);
    expect(g.grade).toBe("unavailable");
    expect(g.detail).toContain("changed");
  });

  test("a byte-identical overlay file in the result is unavailable (leak suspected)", async () => {
    const { r, e, clone, deps } = setup();
    const leaked = gitIn(r.dir, ["show", `${r.head}:${TEST_PATH}`]);
    commit(clone.path, { "src/sum.ts": FIXED, "tests/copy.test.ts": leaked }, "work");
    const g = await gradeRun(e, clone.path, deps);
    expect(g.grade).toBe("unavailable");
    expect(g.detail).toContain("leak suspected");
  });

  test("a timeout, a spawn error, a missing overlay file or a linked overlay path is unavailable", async () => {
    const { e, clone, deps, heldOut } = setup();
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    const timedOut = await gradeRun(e, clone.path, { ...deps, exec: async () => ({ exit: null, timedOut: true, output: "" }) });
    expect(timedOut).toMatchObject({ grade: "unavailable", tests: "unavailable" });
    const spawn = await gradeRun(e, clone.path, { ...deps, exec: async () => ({ exit: null, timedOut: false, output: "", spawnError: "ENOENT" }) });
    expect(spawn).toMatchObject({ grade: "unavailable", detail: expect.stringContaining("ENOENT") });
    const linked = setup();
    symlinkSync("/tmp", join(linked.clone.path, "tests"));
    commit(linked.clone.path, { "src/sum.ts": FIXED }, "work");
    expect(await gradeRun(linked.e, linked.clone.path, linked.deps)).toMatchObject({ grade: "unavailable", detail: expect.stringContaining("a link") });
    rmSync(join(heldOut, ".golden", e.overlay.key, "overlay", TEST_PATH));
    const missing = await gradeRun(e, clone.path, deps);
    expect(missing).toMatchObject({ grade: "unavailable", detail: expect.stringContaining("missing") });
  });

  test("no commit grades fail with uncommitted counted", async () => {
    const { e, clone, deps } = setup();
    write(clone.path, { "src/sum.ts": FIXED, "src/new.ts": "x\n" });
    const g = await gradeRun(e, clone.path, deps);
    expect(g).toMatchObject({ grade: "fail", resultHead: e.baseSha, uncommitted: 2 });
  });

  test("setup failure is unavailable", async () => {
    const { e, clone, deps } = setup();
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    const g = await gradeRun(e, clone.path, { ...deps, setup: async () => ({ ok: false, reason: "setup install failed" }) });
    expect(g.grade).toBe("unavailable");
    expect(g.detail).toContain("setup install failed");
  });

  test("no base policy grades unavailable", async () => {
    const { e, clone, deps } = setup();
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    const g = await gradeRun(e, clone.path, { ...deps, policy: undefined });
    expect(g).toMatchObject({ grade: "unavailable", tests: "unavailable", detail: "no base policy" });
  });

  test("project checks are recorded, not graded", async () => {
    const policy: ResolvedPolicy = { ...POLICY, checks: [{ name: "ok", argv: ["true"] }, { name: "lint", argv: ["false"] }] };
    const { e, clone, deps } = setup({ policy });
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    const g = await gradeRun(e, clone.path, deps);
    expect(g.grade).toBe("pass");
    expect(g.checks).toEqual([{ name: "ok", ok: true }, expect.objectContaining({ name: "lint", ok: false })]);
    const off = setup({ policy, projectChecks: false });
    commit(off.clone.path, { "src/sum.ts": FIXED }, "work");
    expect((await gradeRun(off.e, off.clone.path, off.deps)).checks).toEqual([]);
  });

  test("the grade folder is removed", async () => {
    const { e, clone, deps, gradeRoot } = setup();
    commit(clone.path, { "src/sum.ts": FIXED }, "work");
    expect((await gradeRun(e, clone.path, deps)).grade).toBe("pass");
    expect(existsSync(gradeRoot) ? readdirSync(gradeRoot) : []).toEqual([]);
    // Also after a failure part-way (setup), and the worker's clone is left to the runner.
    await gradeRun(e, clone.path, { ...deps, setup: async () => ({ ok: false, reason: "no" }) });
    expect(existsSync(gradeRoot) ? readdirSync(gradeRoot) : []).toEqual([]);
    expect(existsSync(clone.path)).toBe(true);
  });
});
