// W2 final review: FIFO oracle/report, the cause gate's shell-write gaps, the constant command oracle.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTargets, walkBash } from "../src/engine/bash-walk";
import { bisectCall, inlineBisectOracles } from "../src/engine/bisect-guard";
import { causeGateTarget, decide, setBisectGuard } from "../src/engine/governor";
import type { CauseGateCtx } from "../src/engine/cause";

const FOLDER = mkdtempSync(join(tmpdir(), "w2r-"));
const gate: CauseGateCtx = { mode: "enforce", root: FOLDER, allow: ["**/*.test.ts", "tests/**", "docs/**", ".neo/scratch/**"], open: () => false, onBlock: () => {} };
const target = (command: string) => causeGateTarget("Bash", { command }, FOLDER, gate);

function runChild(code: string): { exit: number | null; out: string; timedOut: boolean } {
  const r = Bun.spawnSync(["bun", "-e", code], { timeout: 8000, cwd: "/home/neo" });
  return { exit: r.exitCode, out: r.stdout.toString(), timedOut: r.exitCode === null || r.signalCode !== undefined && r.signalCode !== null };
}

test("1a a FIFO oracle does not block the reader", () => {
  const d = mkdtempSync(join(tmpdir(), "fifo-"));
  expect(Bun.spawnSync(["mkfifo", join(d, "o.sh")]).exitCode).toBe(0);
  const r = runChild(`import { readOracle } from "/home/neo/src/engine/governor"; console.log(String(readOracle(${JSON.stringify(join(d, "o.sh"))}, 1000)));`);
  expect(r.timedOut).toBe(false);
  expect(r.out.trim()).toBe("undefined");
}, 15000);

test("1b a FIFO junit report does not block the reader", () => {
  const d = mkdtempSync(join(tmpdir(), "fifo-"));
  expect(Bun.spawnSync(["mkfifo", join(d, "j.xml")]).exitCode).toBe(0);
  const r = runChild(`import { readJunit } from "/home/neo/src/engine/reproduce"; console.log(String(readJunit(${JSON.stringify(join(d, "j.xml"))}, 1000)));`);
  expect(r.timedOut).toBe(false);
  expect(r.out.trim()).toBe("missing");
}, 15000);

test("2a redirect forms >| and >& write the file", () => {
  expect(target("echo x >| src/a.ts")).toBe("src/a.ts");
  expect(target("echo x >& src/a.ts")).toBe("src/a.ts");
  expect(target("echo x &> src/a.ts")).toBe("src/a.ts");
  expect(target("echo x >&2")).toBeUndefined();
  expect(target("echo x 2>&1")).toBeUndefined();
  expect(target("echo x >| tests/a.ts")).toBeUndefined();
});

test("2b git checkout/restore with positional paths", () => {
  expect(target("git checkout HEAD~1 src/a.ts")).toBe("src/a.ts");
  expect(target("git restore src/a.ts")).toBe("src/a.ts");
  expect(target("git restore --source=HEAD~1 src/a.ts")).toBe("src/a.ts");
  expect(target("git restore --source HEAD~1 -- src/a.ts")).toBe("src/a.ts");
  expect(target("git restore --source=HEAD~1 tests/a.ts")).toBeUndefined();
  expect(target("git checkout -b feature")).toBeUndefined();
});

test("2c history-rewriting git subcommands are hidden targets", () => {
  for (const c of ["cherry-pick abc", "merge other", "revert abc", "stash pop", "reset --hard HEAD~1", "am p.mbox", "apply p.diff"]) {
    expect(target(`git ${c}`)).toStartWith("(hidden targets:");
  }
  expect(target("git stash")).toBeUndefined();
  expect(target("git status")).toBeUndefined();
});

test("2d program names are matched by basename; dd, perl -pi, awk -i inplace", () => {
  expect(target("/bin/cp a src/a.ts")).toBe("src/a.ts");
  expect(target("/usr/bin/sed -i s/a/b/ src/a.ts")).toBe("src/a.ts");
  expect(target("dd if=/dev/zero of=src/a.ts")).toBe("src/a.ts");
  expect(target("perl -pi -e s/a/b/ src/a.ts")).toBe("src/a.ts");
  expect(target("perl -i.bak -pe s/a/b/ src/a.ts")).toBe("src/a.ts");
  expect(target("awk -i inplace {print} src/a.ts")).toBe("src/a.ts");
  expect(target("dd if=a of=tests/a.ts")).toBeUndefined();
});

test("2e sed -i expression is not a path", () => {
  expect(target("sed -i s/a/b/ tests/a.test.ts")).toBeUndefined();
  expect(target("sed -i -e s/a/b/ tests/a.test.ts")).toBeUndefined();
  expect(target("sed -i s/a/b/ src/a.ts")).toBe("src/a.ts");
  expect(target("sed -i -e s/a/b/ src/a.ts")).toBe("src/a.ts");
  expect(target("sed -n p src/a.ts")).toBeUndefined();
  const seg = walkBash("sed -i s/a/b/ x.ts", FOLDER, (s) => s)!;
  expect(writeTargets(seg)).toEqual(["x.ts"]);
});

test("3 a constant command oracle is refused", () => {
  const seg = (c: string) => walkBash(c, "/tmp", (s) => s)!;
  expect(bisectCall(seg("git bisect run true"))?.constantCommand).toBe(true);
  expect(bisectCall(seg("git bisect run false"))?.constantCommand).toBe(true);
  expect(bisectCall(seg("git bisect run bun test a"))?.constantCommand).toBeUndefined();
  expect(inlineBisectOracles("git bisect run sh -c 'exit 0'")).toEqual(["exit 0"]);
  expect(inlineBisectOracles("git bisect run bash -c \"true; echo hi\"")).toEqual(["true\n echo hi"]);
  expect(inlineBisectOracles("git bisect run bun test")).toEqual([]);
  const wt = mkdtempSync(join(tmpdir(), "w2r-wt-"));
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", wt, "-c", "user.email=a@b.c", "-c", "user.name=t", ...a]);
  g("init", "-q");
  writeFileSync(join(wt, "f"), "x");
  g("add", "f");
  g("commit", "-qm", "c");
  const linked = join(wt, "..", `lk-${Date.now()}`);
  g("worktree", "add", "-q", "--detach", linked, "HEAD");
  setBisectGuard({ enabled: true, oracleMaxBytes: 1000 });
  try {
    for (const c of ["git bisect run true", "git bisect run sh -c 'exit 0'", "git bisect run sh -c \"exit 1\"", "git bisect run false"]) {
      expect(decide("Bash", { command: c }, { folder: linked, outOfFolderWrites: "allow" })).toHaveProperty("deny");
    }
    expect(decide("Bash", { command: "git bisect run sh -c 'bun test a'" }, { folder: linked, outOfFolderWrites: "allow" })).toEqual({ allow: true });
  } finally {
    setBisectGuard();
  }
});
