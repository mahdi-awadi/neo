// Tiny Bun repositories for the golden builder tests (ADR-0114). Each is built in a fresh temp folder by real git;
// nothing here touches Neo's own repository. Commit times are fixed through GIT_AUTHOR_DATE / GIT_COMMITTER_DATE.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface FixtureRepo { dir: string; base: string; head: string; cleanup(): void }

/** Run git in `dir`; throws on a non-zero exit. `at` (unix seconds) fixes the author and committer time. */
export function gitIn(dir: string, args: string[], at?: number): string {
  const env: Record<string, string> = { ...process.env as Record<string, string>, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  if (at !== undefined) { env.GIT_AUTHOR_DATE = `${at} +0000`; env.GIT_COMMITTER_DATE = `${at} +0000`; }
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

/** Write the files, commit them all, return the new sha. */
export function commit(dir: string, files: Record<string, string>, msg: string, at?: number): string {
  write(dir, files);
  gitIn(dir, ["add", "-A"], at);
  gitIn(dir, ["commit", "-q", "-m", msg], at);
  return gitIn(dir, ["rev-parse", "HEAD"]).trim();
}

export function emptyRepo(prefix = "neo-golden-"): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  gitIn(dir, ["init", "-q", "-b", "main"]);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const PKG = JSON.stringify({ name: "fx", private: true, type: "module" });
const TEST = (imp: string, body: string): string => `import { test, expect } from "bun:test";\n${imp}\ntest("t", () => { ${body} });\n`;

/**
 * - `assertion`: the change fixes `sum` and adds a test; base fails with an assertion, head passes.
 * - `symbol`: the change adds `export function slugify` and a test that imports it; base fails on the missing export.
 * - `base-pass`: the change adds a test that also passes on the base.
 * - `head-fail`: the change adds a test that fails at the head too.
 */
export type FixtureKind = "assertion" | "symbol" | "base-pass" | "head-fail";

export function fixtureRepo(kind: FixtureKind): FixtureRepo {
  const { dir, cleanup } = emptyRepo();
  const base = commit(dir, {
    "package.json": PKG,
    "src/sum.ts": "export function sum(a: number, b: number): number { return a - b; }\n",
    "src/text.ts": "export function trim(s: string): string { return s.trim(); }\n",
  }, "base", 1_700_000_000);
  let head: string;
  if (kind === "assertion") {
    head = commit(dir, {
      "src/sum.ts": "export function sum(a: number, b: number): number { return a + b; }\n",
      "tests/sum.test.ts": TEST('import { sum } from "../src/sum";', "expect(sum(1, 2)).toBe(3);"),
    }, "fix sum", 1_700_000_100);
  } else if (kind === "symbol") {
    head = commit(dir, {
      "src/text.ts": "export function trim(s: string): string { return s.trim(); }\nexport function slugify(s: string): string { return s.trim().toLowerCase().replace(/\\s+/g, \"-\"); }\n",
      "tests/slugify.test.ts": TEST('import { slugify } from "../src/text";', 'expect(slugify(" A b ")).toBe("a-b");'),
    }, "add slugify", 1_700_000_100);
  } else if (kind === "base-pass") {
    head = commit(dir, { "tests/trim.test.ts": TEST('import { trim } from "../src/text";', 'expect(trim(" a ")).toBe("a");') }, "test trim", 1_700_000_100);
  } else {
    head = commit(dir, {
      "src/sum.ts": "export function sum(a: number, b: number): number { return a * b; }\n",
      "tests/sum.test.ts": TEST('import { sum } from "../src/sum";', "expect(sum(1, 2)).toBe(3);"),
    }, "break sum", 1_700_000_100);
  }
  return { dir, base, head, cleanup };
}
