// ADR-0114 decision 4: the builder proves an entry in clean worktrees before it keeps it. Real git and real `bun test`
// in tiny temp repos (tests/fixtures/golden/repos.ts); the flaky case injects the exec seam.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proveEntry, realProofDeps, type GoldenSource, type ProofDeps } from "../src/engine/golden";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { readGoldenCfg } from "../src/engine/efficiency-cfg";
import type { ResolvedPolicy } from "../src/engine/verify-policy";
import { fixtureRepo, gitIn, type FixtureKind, type FixtureRepo } from "./fixtures/golden/repos";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const POLICY: ResolvedPolicy = {
  version: 1, setup: [], checks: [], groups: { migration: [], contract: [] },
  paths: { tests: ["tests/**"], docs: [], ui: [], migration: [], contract: [] },
  locales: [], heldOut: false, files: [], envProbe: [], reproduce: { run: ["bun", "test", "{files}"], timeoutMs: 60_000 }, programs: ["bun"],
};

function setup(kind: FixtureKind, o: { brief?: string; allowUnnamed?: boolean; policy?: ResolvedPolicy } = {}): { r: FixtureRepo; wtRoot: string; src: GoldenSource; deps: ProofDeps } {
  const r = fixtureRepo(kind);
  const wtRoot = mkdtempSync(join(tmpdir(), "neo-golden-wt-"));
  cleanups.push(r.cleanup, () => rmSync(wtRoot, { recursive: true, force: true }));
  const cfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: wtRoot };
  const golden = readGoldenCfg({ proofRuns: 2, allowUnnamedSymbols: o.allowUnnamed ?? false });
  const src: GoldenSource = {
    project: "fx", folder: r.dir, todoId: 5, orderIds: ["o1"], brief: o.brief ?? "fix it", size: "quick", workKind: "bug",
    baseSha: r.base, headSha: r.head, commits: [r.head], how: "run_commits",
  };
  return { r, wtRoot, src, deps: realProofDeps(r.dir, "policy" in o ? o.policy : POLICY, cfg, golden) };
}
const reject = (x: unknown): string => (x as { reject: string }).reject;

describe("proveEntry", () => {
  test("proof keeps an entry that fails on base and passes at head", async () => {
    const { src, deps } = setup("assertion");
    const out = await proveEntry(src, deps);
    if (!("overlay" in out)) throw new Error(`rejected: ${out.reject}`);
    expect(out.overlay).toMatchObject({
      key: `5-${src.headSha.slice(0, 12)}`, deleted: [], run: ["bun", "test", "{files}"], timeoutMs: 60_000,
      baseClass: "assertion_failure", symbols: [], proof: { baseRuns: ["assertion_failure", "assertion_failure"], headRuns: ["pass", "pass"] },
    });
    expect(out.overlay.files.map((f) => f.path)).toEqual(["tests/sum.test.ts"]);
    expect(out.bytes.get("tests/sum.test.ts")!.toString()).toContain("toBe(3)");
  });

  test("a missing export named in the order is kept as missing_symbol", async () => {
    const { src, deps } = setup("symbol", { brief: "add slugify to src/text.ts" });
    const out = await proveEntry(src, deps);
    if (!("overlay" in out)) throw new Error(`rejected: ${out.reject}`);
    expect(out.overlay).toMatchObject({ baseClass: "missing_symbol", symbols: ["slugify"] });
  });

  test("rejects pass on base", async () => {
    const { src, deps } = setup("base-pass");
    expect(reject(await proveEntry(src, deps))).toBe("passes on base");
  });

  test("rejects flaky base", async () => {
    const { src, deps } = setup("assertion");
    let n = 0;
    const flaky: ProofDeps = { ...deps, exec: async (argv, cwd, t) => (++n === 2 ? { exit: 0, timedOut: false, output: " 1 pass\n 0 fail" } : deps.exec(argv, cwd, t)) };
    expect(reject(await proveEntry(src, flaky))).toBe("flaky on base");
  });

  test("rejects fail at head", async () => {
    const { src, deps } = setup("head-fail");
    expect(reject(await proveEntry(src, deps))).toBe("fails at the real head");
  });

  test("rejects unnamed symbols unless allowed", async () => {
    const a = setup("symbol", { brief: "make text helpers" });
    expect(reject(await proveEntry(a.src, a.deps))).toBe("the hidden tests need names the order does not give: slugify");
    const b = setup("symbol", { brief: "make text helpers", allowUnnamed: true });
    expect("overlay" in await proveEntry(b.src, b.deps)).toBe(true);
  });

  test("rejects with no reproduce command", async () => {
    const { src, deps } = setup("assertion", { policy: { ...POLICY, reproduce: undefined } });
    expect(reject(await proveEntry(src, deps))).toBe("declare reproduce in .neo/checks.json");
  });

  test("worktrees are gone after a reject", async () => {
    const { r, wtRoot, src, deps } = setup("head-fail");
    expect(reject(await proveEntry(src, deps))).toBe("fails at the real head");
    expect(readdirSync(wtRoot)).toEqual([]);
    expect(gitIn(r.dir, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
    const ok = setup("base-pass");
    await proveEntry(ok.src, ok.deps);
    expect(readdirSync(ok.wtRoot)).toEqual([]);
  });
});
