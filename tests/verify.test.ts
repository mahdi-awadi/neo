// verify.ts (W1 T14, ADR-0085): one clean-checkout verification. Real temp git repos and real commands.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runCommand } from "../src/engine/run-command";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { realPolicyGit, resolvePolicy, type Frozen } from "../src/engine/verify-policy";
import type { Verification } from "../src/engine/verdict";
import {
  clearVerifyCache, createVerifySlots, excerptOf, failureBrief, failureSignature, realVerifyGit, verify,
  type VerifyDeps, type VerifyGit, type VerifyInput,
} from "../src/engine/verify";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

interface Repo { dir: string; base: string; head: string }
/** A repo with a policy at `base`; `change` runs after it and its commit is `head`. */
function mkRepo(checks: unknown[], opts: { setup?: unknown[]; envProbe?: string[][]; change?: (dir: string) => void; scripts?: Record<string, string> } = {}): Repo {
  const dir = tmp("neo-verify-") + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({
    version: 1, checks, ...(opts.setup ? { setup: opts.setup } : {}), ...(opts.envProbe ? { envProbe: opts.envProbe } : {}),
    paths: { tests: ["tests/**"], docs: ["docs/**", "**/*.md"] },
  }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: opts.scripts ?? {} }));
  writeFileSync(join(dir, "bunfig.toml"), "[test]\nroot = \"a\"\n");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  (opts.change ?? ((d) => writeFileSync(join(d, "src.ts"), "export const x = 1;\n")))(dir);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

const run = (name: string, cmd: string, extra: Record<string, unknown> = {}) => ({ name, run: ["sh", "-c", cmd], ...extra });

function frozenAt(r: Repo, cfg: VerifyCfg): Frozen {
  const p = resolvePolicy(r.dir, r.base, realPolicyGit, cfg);
  if (p.kind !== "ok") throw new Error(JSON.stringify(p));
  return { kind: "frozen", hash: p.hash, policy: p.policy };
}

interface Harness { cfg: VerifyCfg; deps: VerifyDeps; rows: Verification[]; steps: string[]; root: string }
function harness(over: Partial<VerifyCfg> = {}, depsOver: Partial<VerifyDeps> = {}): Harness {
  const root = tmp("neo-verify-root-");
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: root, ...over };
  const rows: Verification[] = [];
  const steps: string[] = [];
  const deps: VerifyDeps = {
    cfg, run: runCommand, git: realVerifyGit(cfg),
    policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    record: (v) => { rows.push(v); return rows.length; },
    slot: createVerifySlots(1), now: Date.now, onStep: (l) => steps.push(l),
    ...depsOver,
  };
  return { cfg, deps, rows, steps, root };
}

function input(r: Repo, h: Harness, over: Partial<VerifyInput> = {}): VerifyInput {
  return {
    orderId: "ord-1", project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "chore", size: "quick",
    brief: "do it", baseSha: r.base, frozen: frozenAt(r, h.cfg), acceptance: [], trigger: "settle", ...over,
  };
}

const worktrees = (dir: string) => sh(dir, "worktree", "list").split("\n").length;

afterEach(() => clearVerifyCache());

describe("verify: policy gates (AC 1.2.4)", () => {
  test("no .neo/checks.json -> blocked, never pass", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const v = await verify(input(r, h, { frozen: { kind: "none", why: "no_checks", detail: "no checks" } }), h.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("no checks declared");
    expect(existsSync(h.root) ? worktrees(r.dir) : 1).toBe(1);
    expect(h.rows).toHaveLength(1);
  });
  test("unaccepted and invalid policies name their cause", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const a = await verify(input(r, h, { frozen: { kind: "none", why: "unaccepted", detail: "not accepted yet" } }), h.deps);
    expect(a.reason).toContain("policy not accepted");
    const b = await verify(input(r, h, { frozen: { kind: "none", why: "invalid", detail: "bad json" } }), h.deps);
    expect(b.reason).toBe("policy invalid: bad json");
  });
  test("uncommitted own changes -> blocked; scratch paths do not count", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    mkdirSync(join(r.dir, ".neo/scratch"), { recursive: true });
    writeFileSync(join(r.dir, ".neo/scratch/x.txt"), "x");
    expect((await verify(input(r, h), h.deps)).result).toBe("pass");
    clearVerifyCache();
    writeFileSync(join(r.dir, "dirty.txt"), "x");
    const v = await verify(input(r, h, { ownPaths: ["dirty.txt"] }), h.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("uncommitted changes: dirty.txt");
  });
  test("finding 3: only the run's own dirty paths block; with no ownPaths (re-verify) nothing blocks", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    writeFileSync(join(r.dir, "other.txt"), "x");
    expect((await verify(input(r, h, { ownPaths: ["mine.txt"] }), h.deps)).result).toBe("pass");
    clearVerifyCache();
    expect((await verify(input(r, h), h.deps)).result).toBe("pass");
    clearVerifyCache();
    expect((await verify(input(r, h, { ownPaths: ["other.txt", "mine.txt"] }), h.deps)).reason).toBe("uncommitted changes: other.txt");
  });
  test("finding 6: endHead and endClean pin the end state; the live HEAD and dirty files are not read", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    writeFileSync(join(r.dir, "later.txt"), "later\n");
    sh(r.dir, "add", "-A");
    sh(r.dir, "commit", "-qm", "later");
    writeFileSync(join(r.dir, "dirty.txt"), "x");
    const v = await verify(input(r, h, { endHead: r.head, endClean: true, ownPaths: ["dirty.txt"] }), h.deps);
    expect(v.result).toBe("pass");
    expect(v.headSha).toBe(r.head);
    clearVerifyCache();
    const b = await verify(input(r, h, { endHead: r.head, endClean: false }), h.deps);
    expect(b.result).toBe("blocked");
    expect(b.reason).toContain("uncommitted changes");
  });
});

describe("verify: clean checkout (AC 1.4.1, 1.4.2, 1.4.3, 1.4.5)", () => {
  test("checks run in a detached worktree under worktreeRoot, never the run folder, and it is removed", async () => {
    const r = mkRepo([run("where", "pwd")]);
    const h = harness();
    const v = await verify(input(r, h, { orderId: "a/b c:1" }), h.deps);
    expect(v.result).toBe("pass");
    const cwd = v.evidence[0]!.excerpt!.trim();
    expect(cwd.startsWith(h.root)).toBe(true);
    expect(cwd).not.toBe(r.dir);
    expect(cwd).toMatch(/proj-verify-abc1-/); // key keeps [A-Za-z0-9-] only
    expect(existsSync(cwd)).toBe(false);
    expect(worktrees(r.dir)).toBe(1);
    expect(sh(r.dir, "status", "--porcelain")).toBe("");
  });
  test("the worktree is removed after a thrown run, too", async () => {
    const r = mkRepo([run("boom", "exit 0")]);
    const h = harness({}, { run: async () => { throw new Error("kaboom"); } });
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("kaboom");
    expect(worktrees(r.dir)).toBe(1);
  });
  test("a hanging check ends at its timeout (real runCommand): fail, timedOut", async () => {
    const r = mkRepo([{ name: "hang", run: ["sleep", "30"], timeoutMs: 1000 }]);
    const h = harness();
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("fail");
    expect(v.evidence[0]!.timedOut).toBe(true);
    expect(v.reason).toContain("hang timed out");
    expect(worktrees(r.dir)).toBe(1);
  });
  for (const extraPath of ["", `:${"/long-fixture-path".repeat(100)}`]) {
    test(`env: CI=1, NEO_VERIFY=1, node_modules/.bin first on PATH; output over the cap is marked${extraPath ? " (long PATH)" : ""}`, async () => {
      // Emit the first PATH component, which is the fact being checked. The entire inherited PATH
      // can exceed the capture cap before the secret-isolation marker is printed.
      const r = mkRepo([run("env", 'echo "$CI $NEO_VERIFY"; echo "${PATH%%:*}"; echo "${ANTHROPIC_API_KEY:-nokey}"; head -c 3000 /dev/zero | tr "\\0" x')]);
      const h = harness({ maxOutputChars: 500, excerptChars: 4000 }, {
        run: (cmd, opts) => runCommand(cmd, { ...opts, env: { ...opts.env, PATH: `${opts.env!.PATH}${extraPath}` } }),
      });
      const v = await verify(input(r, h), h.deps);
      const ev = v.evidence[0]!;
      expect(ev.excerpt).toContain("1 1\n");
      expect(ev.excerpt!.split("\n")[1]!.endsWith("/node_modules/.bin")).toBe(true);
      expect(ev.excerpt).toContain("nokey");
      expect(ev.truncated).toBe(true);
      expect(ev.excerpt).toContain("[output truncated");
    });
  }
  test("a failing setup stops there: fail 'setup failed: install', no check runs", async () => {
    const r = mkRepo([run("t", "exit 0")], { setup: [run("install", "exit 3")] });
    const h = harness();
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("setup failed: install");
    expect(v.evidence.filter((e) => e.kind === "check")).toHaveLength(0);
  });
  test("the row binds head, base, policy hash, env id; each item has command, exit, duration, excerpt (head 1/4 + tail 3/4)", async () => {
    const r = mkRepo([run("big", 'head -c 100 /dev/zero | tr "\\0" H; head -c 100 /dev/zero | tr "\\0" T')]);
    const h = harness({ excerptChars: 40 });
    const f = frozenAt(r, h.cfg);
    const v = await verify(input(r, h, { frozen: f }), h.deps);
    expect(v.headSha).toBe(r.head);
    expect(v.baseSha).toBe(r.base);
    expect(v.policyHash).toBe((f as { hash: string }).hash);
    expect(v.envId).toMatch(/^[0-9a-f]{16}$/);
    const e = v.evidence[0]!;
    expect(e.cmd).toEqual(["sh", "-c", expect.any(String)]);
    expect(e.exit).toBe(0);
    expect(typeof e.durationMs).toBe("number");
    expect(e.excerpt!.length).toBeLessThanOrEqual(40);
    expect(e.excerpt!.startsWith("H")).toBe(true);
    expect(e.excerpt!.endsWith("T")).toBe(true);
    expect(e.excerpt).toContain("[…]");
    expect(v.required).toEqual(["checks"]);
    expect(v.id).toBe(1);
  });
  test("excerptOf keeps short text and bounds long text", () => {
    expect(excerptOf("abc", 10)).toBe("abc");
    expect(excerptOf("x".repeat(1000), 100).length).toBe(100);
  });
});

describe("verify: frozen policy (AC 1.2.7, verification half)", () => {
  test("a worker that edits checks.json, scripts.test and bunfig.toml: the frozen commands run, frozen bunfig is in the worktree, three policy_changed", async () => {
    const r = mkRepo([{ name: "test", run: "test" }], {
      scripts: { test: "cat bunfig.toml" },
      change(d) {
        writeFileSync(join(d, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [run("test", "exit 0"), run("extra", "exit 0")], paths: { tests: ["tests/**"], docs: ["docs/**"] } }));
        writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
        writeFileSync(join(d, "bunfig.toml"), "[test]\nroot = \"hacked\"\n");
      },
    });
    const h = harness();
    const v = await verify(input(r, h, { workKind: "chore" }), h.deps);
    expect(v.result).toBe("pass");
    expect(v.evidence.filter((e) => e.kind === "check").map((e) => e.name)).toEqual(["test"]); // the frozen list, not the edited one
    const t = v.evidence.find((e) => e.name === "test")!;
    expect(t.excerpt).toContain('root = "a"'); // the frozen bunfig.toml, not the hacked one
    const pc = v.findings.filter((f) => f.rule === "policy_changed");
    expect(pc.map((f) => f.file).sort()).toEqual([".neo/checks.json", "bunfig.toml", "package.json"]);
    expect(v.evidence.find((e) => e.name === "frozen-files")?.note).toContain("bunfig.toml");
  });
});

describe("verify: test configs added during the run (finding 2)", () => {
  test("a vitest.config.ts and a nested bunfig.toml added at HEAD are removed before the checks; frozen ones are restored; policy_changed recorded", async () => {
    const r = mkRepo([run("probe", "test ! -e vitest.config.ts && test ! -e sub/bunfig.toml && test ! -e sub/deep/vitest.config.js && grep -q 'root = \"a\"' bunfig.toml && echo clean")], {
      change(d) {
        mkdirSync(join(d, "sub/deep"), { recursive: true });
        writeFileSync(join(d, "vitest.config.ts"), "export default {}\n");
        writeFileSync(join(d, "sub/bunfig.toml"), "[test]\npreload = 'x'\n");
        writeFileSync(join(d, "sub/deep/vitest.config.js"), "x\n");
        writeFileSync(join(d, "bunfig.toml"), "[test]\nroot = \"hacked\"\n");
      },
    });
    const h = harness();
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("pass");
    expect(v.evidence.find((e) => e.name === "probe")!.excerpt).toContain("clean");
    expect(v.findings.some((f) => f.rule === "policy_changed" && f.file === "bunfig.toml")).toBe(true);
  });
});

describe("verify: engine-side failures are unavailable (AC 1.4.7, verification half)", () => {
  test("a worktree that cannot be made", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const file = join(tmp("neo-verify-f-"), "afile");
    writeFileSync(file, "x");
    const h = harness({ worktreeRoot: file });
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("cannot make the verification worktree");
  });
  test("a git failure", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h0 = harness();
    const bad: VerifyGit = { ...h0.deps.git, head: () => undefined };
    const v = await verify(input(r, h0), { ...h0.deps, git: bad });
    expect(v.result).toBe("unavailable");
    const bad2: VerifyGit = { ...h0.deps.git, diff: () => undefined };
    expect((await verify(input(r, h0), { ...h0.deps, git: bad2 })).result).toBe("unavailable");
  });
  test("a spawn error", async () => {
    const r = mkRepo([{ name: "nobin", run: ["/nonexistent/neo-bin"] }]);
    const h = harness();
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("nobin");
    expect(worktrees(r.dir)).toBe(1);
  });
  test("an aborted verification is unavailable, not pass", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const ac = new AbortController();
    ac.abort();
    const v = await verify(input(r, h, { signal: ac.signal }), h.deps);
    expect(v.result).toBe("unavailable");
  });
  test("past the total time budget the rest are skipped and the result is not pass", async () => {
    const r = mkRepo([run("one", "exit 0"), run("two", "exit 0")]);
    let t = 0;
    const h = harness({ totalTimeoutMs: 1000 }, { now: () => (t += 600) });
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("blocked"); // finding 8, edge 20: no ran check failed
    expect(v.reason).toBe("verification budget exceeded");
    expect(v.evidence.some((e) => e.note === "skipped: total time budget")).toBe(true);
  });
  test("totalTimeoutMs 0 = no total budget: the clock never skips a check", async () => {
    const r = mkRepo([run("one", "exit 0"), run("two", "exit 0")]);
    let t = 0;
    const h = harness({ totalTimeoutMs: 0 }, { now: () => (t += 600_000) });
    const v = await verify(input(r, h), h.deps);
    expect(v.evidence.some((e) => e.note === "skipped: total time budget")).toBe(false);
    expect(v.reason).not.toBe("verification budget exceeded");
  });
  test("finding 8: over budget with a failed check that ran -> fail", async () => {
    const r = mkRepo([run("one", "exit 1"), run("two", "exit 0")]);
    let t = 0;
    const h = harness({ totalTimeoutMs: 1000 }, { now: () => (t += 600) });
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("one");
  });
});

describe("verify: reproduction reasons (W2 final review)", () => {
  const bugInput = (r: Repo, h: Harness) => input(r, h, { workKind: "bug", size: "quick", bug: true, claim: { status: "ready" } as never });
  test("a head failure reads the spec text, not 'head-1 failed (exit 1)'", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const deps: VerifyDeps = { ...h.deps, producers: { reproduction: async () => ({ evidence: [
      { kind: "reproduction", name: "head-1", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, note: "assertion_failure" },
      { kind: "reproduction", name: "reproduced", source: "engine", ok: false, note: "the regression test fails at your commit" },
    ] }) } };
    const v = await verify(bugInput(r, h), deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("the regression test fails at your commit");
  });
  test("a reproduction over the time budget is blocked (edge 20), not unavailable", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const deps: VerifyDeps = { ...h.deps, producers: { reproduction: async () => ({
      evidence: [{ kind: "reproduction", name: "base-1", source: "engine", ok: false, note: "skipped: total time budget" }],
      unavailable: "reproduction: skipped: total time budget",
    }) } };
    const v = await verify(bugInput(r, h), deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("verification budget exceeded");
  });
});

describe("verify: slots (AC 1.4.9)", () => {
  test("with maxConcurrent 1 a second verification waits and shows the slot label", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const slot = createVerifySlots(1);
    const h = harness({}, { slot });
    const hold = await slot(r.dir);
    const p = verify(input(r, h), h.deps);
    await Bun.sleep(100);
    expect(h.steps).toContain("verifying: waiting for a slot");
    expect(h.rows).toHaveLength(0);
    hold();
    expect((await p).result).toBe("pass");
    expect(h.steps).toContain("verifying: ok (1/1)");
  });
  test("one slot per repository, and the host cap across repositories; release is idempotent", async () => {
    const slot = createVerifySlots(2);
    const order: string[] = [];
    const a1 = await slot("/repo/a");
    const a2 = slot("/repo/a").then((rel) => { order.push("a2"); return rel; });
    const b1 = await slot("/repo/b");
    const c = slot("/repo/c").then((rel) => { order.push("c"); return rel; });
    await Bun.sleep(30);
    expect(order).toEqual([]); // a2: repo busy; c: host full (2 held)
    a1(); a1();
    await Bun.sleep(30);
    expect(order).toEqual(["c"]); // a1 freed the host slot for c; a2 holds repo a and waits for the host
    b1();
    await Bun.sleep(30);
    expect(order).toEqual(["c", "a2"]);
    (await a2)(); (await c)();
  });
});

describe("verify: empty change and lint (AC 1.5.6, 1.7.7)", () => {
  test("finding 1: an empty diff with a ready claim still runs the frozen checks", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const v = await verify(input(r, h, { baseSha: r.head, claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] } }), h.deps);
    expect(v.required).toContain("checks");
    expect(v.evidence.filter((e) => e.kind === "check")).toHaveLength(1);
    clearVerifyCache();
    const f = mkRepo([run("bad", "exit 1")]);
    const v2 = await verify(input(f, h, { baseSha: f.head }), h.deps);
    expect(v2.result).toBe("fail");
  });
  test("finding 1: an empty diff with no accepted policy is blocked, never pass", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const v = await verify(input(r, h, { baseSha: r.head, frozen: { kind: "none", why: "no_checks", detail: "no checks" } }), h.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("no checks declared");
  });
  test("an empty investigate change is pass 'no change to verify' with no worktree", async () => {
    const r = mkRepo([run("ok", "exit 0")], { change: (d) => writeFileSync(join(d, ".keep"), "") });
    const h = harness();
    let added = 0;
    const git: VerifyGit = { ...h.deps.git, worktreeAdd: (...a) => { added += 1; return h.deps.git.worktreeAdd(...a); } };
    const v = await verify(input(r, h, { workKind: "investigate", baseSha: r.head }), { ...h.deps, git });
    expect(v.result).toBe("pass");
    expect(v.reason).toBe("no change to verify");
    expect(v.required).toEqual([]);
    expect(added).toBe(0);
    expect(h.rows).toHaveLength(1);
  });
  test("findings ride on the row and never change the result", async () => {
    const r = mkRepo([run("ok", "exit 0")], { change: (d) => writeFileSync(join(d, "src.ts"), "// @ts-ignore\nexport const x = 1;\n") });
    const h = harness();
    const v = await verify(input(r, h), h.deps);
    expect(v.result).toBe("pass");
    expect(v.findings.map((f) => f.rule)).toEqual(["type_ignore_added"]);
    const clean = mkRepo([run("ok", "exit 0")]);
    const v2 = await verify(input(clean, h), h.deps);
    expect(v2.findings).toEqual([]);
  });
});

describe("verify: producers seam and cache", () => {
  test("a required kind with no producer is blocked (fail closed); with one it can pass", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const v = await verify(input(r, h, { workKind: "feature", size: "big" }), h.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("evidence producer missing: review");
    clearVerifyCache();
    const deps: VerifyDeps = { ...h.deps, producers: { review: async () => ({ evidence: [{ kind: "review", name: "review", source: "engine", ok: true }] }) } };
    const v2 = await verify(input(r, h, { workKind: "feature", size: "big" }), deps);
    expect(v2.result).toBe("pass");
  });
  test("review does not run when a check failed; the check failure is the result", async () => {
    const r = mkRepo([run("bad", "echo 'Error: boom'; exit 2")]);
    const h = harness();
    let called = 0;
    const deps: VerifyDeps = { ...h.deps, producers: { review: async () => { called += 1; return { evidence: [] }; } } };
    const v = await verify(input(r, h, { workKind: "feature", size: "big" }), deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("bad failed (exit 2)");
    expect(called).toBe(0);
  });
  test("cache identity binds the exact acceptance contract, comparison base, and delivery scope", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const item = { id: "a1", text: "Approved wording", kind: "required-human" as const, origin: "operator" as const };
    const i = input(r, h, { todoId: 2, acceptance: [item] });
    const first = await verify(i, h.deps);
    expect(first.result).toBe("pass");
    expect(await verify({ ...i, acceptance: [{ ...item }] }, h.deps)).toBe(first);
    for (const change of [
      { acceptance: [{ ...item, text: "Other wording" }] },
      { acceptance: [{ ...item, id: "a2" }] },
      { acceptance: [{ ...item, origin: "company" as const }] },
      { acceptance: [{ ...item, phase: "late" as const }] },
      { todoId: 3 }, { project: "other" }, { size: "standard" as const }, { workKind: "feature" as const },
      { baseSha: r.head },
    ]) {
      const current = await verify({ ...i, ...change }, h.deps);
      expect(current.id).not.toBe(first.id);
    }
    expect(first.acceptanceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect((await verify(i, { ...h.deps, freshEvidence: true })).id).not.toBe(first.id);
  });

  test("same-size same-mtime capture changes cannot replay a prior verification", async () => {
    const { utimesSync } = await import("node:fs");
    const { createEvidenceStore } = await import("../src/engine/verify-hub");
    const { makeProducers } = await import("../src/engine/verify-producers");
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness({ captureLocales: ["en"], review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } });
    const inbox = join(h.root, "inbox");
    const store = createEvidenceStore(() => join(h.root, "store"));
    h.deps.producers = makeProducers({ git: h.deps.git, evidenceStore: store });
    const i = input(r, h, { workKind: "ui", evidenceInbox: inbox });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=", "base64");
    function load(consoleErrors: number) {
      mkdirSync(inbox, { recursive: true });
      const time = new Date("2026-09-01T00:00:00Z");
      const manifest = { captures: ["before", "after"].map(phase => ({
        screen: "quote", locale: "en", dir: "ltr", file: "quote.png", phase,
        consoleErrors: phase === "after" ? consoleErrors : 0, failedRequests: 0,
      })) };
      writeFileSync(join(inbox, "captures.json"), JSON.stringify(manifest));
      writeFileSync(join(inbox, "quote.png"), png);
      utimesSync(join(inbox, "captures.json"), time, time);
      utimesSync(join(inbox, "quote.png"), time, time);
    }
    load(0);
    const first = await verify(i, h.deps);
    expect(first.result).toBe("pass");
    load(1);
    const next = await verify(i, h.deps);
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject({ result: "fail", reason: "the change adds 1 console errors on quote" });
  });

  test("the verification snapshots acceptance before its first asynchronous wait", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const item = { id: "a1", text: "Approved wording", kind: "required-human" as const, origin: "operator" as const };
    const i = input(r, h, { todoId: 2, acceptance: [item] });
    const first = await verify(i, h.deps);
    const second = await verify(i, {
      ...h.deps, freshEvidence: true,
      slot: async folder => {
        item.text = "Changed while waiting";
        return h.deps.slot(folder);
      },
    });
    expect(second.acceptanceDigest).toBe(first.acceptanceDigest);
    expect((await verify(i, h.deps)).acceptanceDigest).not.toBe(first.acceptanceDigest);
  });

  test("a settled verification at the same head is returned as is (no new row); reverify bypasses; unavailable is not cached", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const a = await verify(input(r, h), h.deps);
    const b = await verify(input(r, h), h.deps);
    expect(b).toBe(a);
    expect(h.rows).toHaveLength(1);
    const c = await verify(input(r, h, { trigger: "reverify" }), h.deps);
    expect(c).not.toBe(a);
    expect(h.rows).toHaveLength(2);
    clearVerifyCache();
    const ac = new AbortController();
    ac.abort();
    const u = await verify(input(r, h, { signal: ac.signal }), h.deps);
    expect(u.result).toBe("unavailable");
    expect((await verify(input(r, h), h.deps)).result).toBe("pass");
  });
});

describe("verify: env id (AC 1.4.6)", () => {
  test("stable for the same host and probes; changes when a probe's output changes", async () => {
    const probe = [["sh", "-c", "cat probe.txt"]];
    const r1 = mkRepo([run("ok", "exit 0")], { envProbe: probe, change: (d) => writeFileSync(join(d, "probe.txt"), "v1") });
    const h = harness();
    const a = await verify(input(r1, h), h.deps);
    const b = await verify(input(r1, h, { trigger: "reverify" }), h.deps);
    expect(a.envId).toBe(b.envId);
    const r2 = mkRepo([run("ok", "exit 0")], { envProbe: probe, change: (d) => writeFileSync(join(d, "probe.txt"), "v2") });
    const c = await verify(input(r2, h), h.deps);
    expect(c.envId).not.toBe(a.envId);
    const plain = mkRepo([run("ok", "exit 0")]);
    expect((await verify(input(plain, h), h.deps)).envId).not.toBe(a.envId);
  });
});

describe("failureBrief and failureSignature", () => {
  const ev = (over: Record<string, unknown>) => ({ kind: "check", name: "test", source: "engine", ok: false, exit: 1, durationMs: 2300, excerpt: "line1\nError: expected 3 got 4\nmore", cmd: ["bun", "test"], ...over }) as Verification["evidence"][number];
  const base = (evidence: Verification["evidence"], findings: Verification["findings"] = []): Verification => ({
    orderId: "o", trigger: "settle", workKind: "feature", required: ["checks"], result: "fail", reason: "test failed (exit 1)",
    evidence, findings, headSha: "a".repeat(40), envId: "e", startedAt: 0, endedAt: 1,
  });
  test("names attempt, item, exit, duration, first error and a bounded tail; private items as a count", () => {
    const v = base([ev({ excerpt: "x".repeat(5000) + "\nError: tail-end" }), ev({ name: "held", private: true, excerpt: "SECRET" }), ev({ name: "ok", ok: true })]);
    const b = failureBrief(v, { n: 1, of: 2 });
    expect(b).toContain("attempt 1 of 2");
    expect(b).toContain("- test: exit 1 after 2.3s");
    expect(b).toContain("first error: Error: tail-end");
    expect(b).not.toContain("SECRET");
    expect(b).not.toContain("held");
    expect(b).toContain("1 private check failed");
    expect(b.length).toBeLessThan(2500);
    expect(b).not.toContain("- ok:");
  });
  test("a policy_changed finding adds the policy sentence", () => {
    const v = base([ev({})], [{ rule: "policy_changed", file: "bunfig.toml", detail: "x" }]);
    expect(failureBrief(v, { n: 2, of: 2 })).toContain("bunfig.toml were not used");
    expect(failureBrief(base([ev({})]), { n: 1, of: 2 })).not.toContain("were not used");
  });
  test("signature: normalized command + first error line; undefined when not a failure", () => {
    const a = failureSignature(base([ev({ excerpt: "Error: at /tmp/x/y.ts:12 abc1234def 5 failed" })]));
    const b = failureSignature(base([ev({ excerpt: "Error: at /home/z/q.ts:99 ffff0000aa 7 failed" })]));
    expect(a).toBe(b);
    expect(a).toContain("\0");
    expect(failureSignature({ ...base([ev({})]), result: "pass" })).toBeUndefined();
  });
});

describe("verify: tester step and the done contract (ADR-0115 P1b T9)", () => {
  const testerItem = { id: "a1", text: "the page shows Items", kind: "required-tester" as const, surface: "ui" as const, visible: true };
  const testerCfg = { tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
  test("tester runs after reproduction, before review; skipped when a check failed", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness({ ...testerCfg, review: { ...DEFAULT_VERIFY_CFG.review, enabled: true, minSize: "quick" } });
    const order: string[] = [];
    const producers = {
      reproduction: async () => { order.push("reproduction"); return { evidence: [{ kind: "reproduction" as const, name: "reproduced", source: "engine" as const, ok: true }] }; },
      tester: async () => { order.push("tester"); return { evidence: [{ kind: "tester" as const, name: "a1", source: "engine" as const, ok: true, note: "pass — ok" }], acceptancePasses: ["a1"] }; },
      review: async () => { order.push("review"); return { evidence: [{ kind: "review" as const, name: "review", source: "engine" as const, ok: true }] }; },
    };
    const v = await verify(input(r, h, { workKind: "bug", bug: true, acceptance: [testerItem] }), { ...h.deps, producers });
    expect(order).toEqual(["reproduction", "tester", "review"]);
    expect(v.required).toContain("tester");
    expect(v.result).toBe("pass");
    expect(v.acceptancePasses).toEqual(["a1"]);

    clearVerifyCache();
    order.length = 0;
    const r2 = mkRepo([run("bad", "exit 1")]);
    const failed = await verify(input(r2, h, { workKind: "feature", acceptance: [testerItem] }), { ...h.deps, producers });
    expect(failed.result).toBe("fail");
    expect(order).toEqual([]);
  });
  test("a tester fail fails the verification and names the item", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness(testerCfg);
    const producers = { tester: async () => ({ evidence: [{ kind: "tester" as const, name: "a2", source: "engine" as const, ok: false, note: "fail — ar: phone mirrored" }] }) };
    const v = await verify(input(r, h, { workKind: "ui", acceptance: [testerItem], evidenceInbox: undefined }), { ...h.deps, producers: { ...producers, captures: async () => ({ evidence: [] }) } });
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("tester a2: fail — ar: phone mirrored");
  });
  test("S7.6 contract required + agreed 0 + success claim → blocked with the reason, no worktree, cacheable", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    let made = 0;
    const git = { ...h.deps.git, worktreeAdd: (...a: Parameters<VerifyGit["worktreeAdd"]>) => { made++; return h.deps.git.worktreeAdd(...a); } };
    const claim = { status: "ready" as const, summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] };
    const v = await verify(input(r, h, { claim, doneContract: { required: true, agreed: 0 } }), { ...h.deps, git });
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("no acceptance items agreed before the first code edit");
    expect(made).toBe(0);
    clearVerifyCache();
    const ok = await verify(input(r, h, { claim, doneContract: { required: true, agreed: 1 } }), { ...h.deps, git });
    expect(ok.result).toBe("pass");
    clearVerifyCache();
    const notSuccess = await verify(input(r, h, { claim: { ...claim, status: "blocked" }, doneContract: { required: true, agreed: 0 } }), { ...h.deps, git });
    expect(notSuccess.reason).not.toBe("no acceptance items agreed before the first code edit");
  });
  test("contract absent → today's result", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness();
    const a = await verify(input(r, h), h.deps);
    clearVerifyCache();
    const b = await verify(input(r, h, { doneContract: { required: false, agreed: 0 } }), h.deps);
    const strip = (v: typeof a) => ({ ...v, id: 0, startedAt: 0, endedAt: 0, evidence: v.evidence.map((e) => ({ ...e, durationMs: 0 })) });
    expect(strip(b)).toEqual(strip(a));
    expect(a.result).toBe("pass");
  });
  test("reviewFindings carried to the result", async () => {
    const r = mkRepo([run("ok", "exit 0")]);
    const h = harness({ review: { ...DEFAULT_VERIFY_CFG.review, enabled: true, minSize: "quick" } });
    const f = { profile: "review" as const, pass: 0, kept: true, severity: "major", file: "src.ts", line: 1, text: "no test", norm: "no test", headSha: r.head };
    const producers = { review: async () => ({ evidence: [{ kind: "review" as const, name: "review", source: "engine" as const, ok: false, note: "1 deficiency" }], reviewFindings: [f] }) };
    const v = await verify(input(r, h, { workKind: "feature" }), { ...h.deps, producers });
    expect(v.reviewFindings).toEqual([f]);
    expect(h.rows[0].reviewFindings).toEqual([f]);
  });
});

test("ADR-0115 P1b T12: no todo + rule on → blocked 'no todo to hold acceptance items'", async () => {
  const r = mkRepo([run("ok", "exit 0")]);
  const h = harness();
  const claim = { status: "ready" as const, summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] };
  const v = await verify(input(r, h, { claim, doneContract: { required: true, agreed: 0, noTodo: true } }), h.deps);
  expect(v.result).toBe("blocked");
  expect(v.reason).toBe("no todo to hold acceptance items");
});
