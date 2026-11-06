// W2 T14 (AC 2.11.1, 2.11.2): the bisect oracle lint and the opt-in governor guard (ADR-0086).
import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkBash } from "../src/engine/bash-walk";
import { bisectCall, lintOracle } from "../src/engine/bisect-guard";
import { decide, setBisectGuard, type GovernorCtx } from "../src/engine/governor";

const MAX = 1000;

test("lintOracle: missing, too big, empty, constant, real", () => {
  expect(lintOracle(undefined, MAX)).toBe("oracle_missing");
  expect(lintOracle("x".repeat(MAX + 1), MAX)).toBe("oracle_too_big");
  expect(lintOracle("#!/bin/sh\n# nothing\n\n", MAX)).toBe("oracle_empty");
  expect(lintOracle("", MAX)).toBe("oracle_empty");
  for (const body of ["exit 0", "#!/bin/sh\nexit 1\n", "true", "false", ":", "set -e\necho hi\nprintf x\nexit 0", "set -e\necho only", "exit 0 # always good"]) {
    expect(lintOracle(body, MAX)).toBe("oracle_constant");
  }
  expect(lintOracle("#!/bin/sh\nset -e\nbun test tests/a.test.ts\n", MAX)).toBeUndefined();
  expect(lintOracle("echo go\nbun test tests/a.test.ts", MAX)).toBeUndefined();
});

function seg(cmd: string, cwd = "/tmp") {
  return walkBash(cmd, cwd, (s) => s)!;
}

test("bisectCall: sub and oracle", () => {
  expect(bisectCall(seg("git status"))).toBeUndefined();
  expect(bisectCall(seg("ls"))).toBeUndefined();
  expect(bisectCall(seg("git bisect start"))?.sub).toBe("start");
  expect(bisectCall(seg("git bisect run sh .neo/scratch/o.sh"))).toMatchObject({ sub: "run", oracle: ".neo/scratch/o.sh" });
  expect(bisectCall(seg("git bisect run ./o.sh"))).toMatchObject({ sub: "run", oracle: "./o.sh" });
  expect(bisectCall(seg("git bisect run bash -e o.sh"))).toMatchObject({ oracle: "o.sh" });
  expect(bisectCall(seg("git bisect run bun test tests/a.test.ts"))?.oracle).toBeUndefined();
  expect(bisectCall(seg("git bisect run make"))?.oracle).toBeUndefined();
});

const base = mkdtempSync(join(tmpdir(), "bisect-"));
const MAIN = join(base, "main");
const WT = join(base, "wt");
beforeAll(() => {
  mkdirSync(MAIN, { recursive: true });
  const g = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", MAIN, "-c", "user.email=a@b.c", "-c", "user.name=t", ...a]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  g("init", "-q");
  writeFileSync(join(MAIN, "f"), "x");
  g("add", "f");
  g("commit", "-qm", "c");
  g("worktree", "add", "-q", "--detach", WT, "HEAD");
  mkdirSync(join(WT, ".neo/scratch"), { recursive: true });
  writeFileSync(join(WT, ".neo/scratch/stub.sh"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(WT, ".neo/scratch/good.sh"), "#!/bin/sh\nbun test tests/a.test.ts\n");
  writeFileSync(join(WT, ".neo/scratch/big.sh"), "bun test " + "a".repeat(2000));
});
afterEach(() => setBisectGuard());

const ctx = (folder: string): GovernorCtx => ({ folder, outOfFolderWrites: "allow" });
const refused: Array<[string, string]> = [];
const on = () => setBisectGuard({ enabled: true, oracleMaxBytes: 1000, onRefuse: (f, c) => void refused.push([f, c]) });

test("guard on: bisect in the main worktree is denied; reason names the separate worktree; onRefuse called", () => {
  on();
  refused.length = 0;
  const v = decide("Bash", { command: "git bisect start" }, ctx(MAIN));
  expect(v).toHaveProperty("deny");
  expect((v as { deny: string }).deny).toContain("run bisect in a separate worktree: git worktree add --detach <path> <bad>");
  expect(refused).toEqual([["main_worktree", MAIN]]);
});

test("guard on: -C into the main worktree is also denied", () => {
  on();
  expect(decide("Bash", { command: `git -C ${MAIN} bisect log` }, ctx(WT))).toHaveProperty("deny");
});

test("guard on: a stub oracle in a linked worktree is denied naming the finding", () => {
  on();
  refused.length = 0;
  const v = decide("Bash", { command: "git bisect run sh .neo/scratch/stub.sh" }, ctx(WT));
  expect((v as { deny: string }).deny).toContain("oracle_constant");
  expect(refused).toEqual([["oracle_constant", WT]]);
});

test("guard on: missing and oversized oracles are denied", () => {
  on();
  expect((decide("Bash", { command: "git bisect run sh .neo/scratch/none.sh" }, ctx(WT)) as { deny: string }).deny).toContain("oracle_missing");
  expect((decide("Bash", { command: "git bisect run sh .neo/scratch/big.sh" }, ctx(WT)) as { deny: string }).deny).toContain("oracle_too_big");
});

test("guard on: a good oracle, a program oracle and other bisect subs in a linked worktree get the existing verdict", () => {
  on();
  expect(decide("Bash", { command: "git bisect run sh .neo/scratch/good.sh" }, ctx(WT))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git bisect run bun test tests/a.test.ts" }, ctx(WT))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git bisect good abc" }, ctx(WT))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git status" }, ctx(MAIN))).toEqual({ allow: true });
});

test("guard off or never set: verdicts are unchanged", () => {
  expect(decide("Bash", { command: "git bisect start" }, ctx(MAIN))).toEqual({ allow: true });
  setBisectGuard({ enabled: false, oracleMaxBytes: 1000 });
  expect(decide("Bash", { command: "git bisect run sh .neo/scratch/stub.sh" }, ctx(WT))).toEqual({ allow: true });
});

test("a throwing onRefuse still denies", () => {
  setBisectGuard({ enabled: true, oracleMaxBytes: 1000, onRefuse: () => { throw new Error("x"); } });
  expect(decide("Bash", { command: "git bisect start" }, ctx(MAIN))).toHaveProperty("deny");
});
