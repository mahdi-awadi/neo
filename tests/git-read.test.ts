// P5 Task 5.1 (spec §7): git-read is the process boundary for git and gh reads — bounded, never throws.
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createGitRead, uncommittedFrom } from "../src/engine/git-read";
import { exec } from "../src/engine/update-sys";

test("exec: a command past its timeout is killed and says so; a missing binary is a result, not a throw", async () => {
  const slow = await exec(["sleep", "5"], { timeoutMs: 100 });
  expect(slow.code).toBe(124);
  expect(slow.err).toContain("timed out");
  const missing = await exec(["no-such-binary-xyz"], { timeoutMs: 1000 });
  expect(missing.code).toBe(127);
  const env = await exec(["sh", "-c", "printf %s \"$NEO_T\""], { timeoutMs: 1000, env: { NEO_T: "set" } });
  expect(env.out).toBe("set");
});

test("createGitRead: git runs in the folder with no prompts or pager; a failure is ok:false with stderr", async () => {
  const calls: Array<{ cmd: string[]; cwd?: string; env?: Record<string, string> }> = [];
  const fake = async (cmd: string[], o: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}) => {
    calls.push({ cmd, cwd: o.cwd, env: o.env });
    return cmd.includes("bad") ? { code: 1, out: "", err: "fatal: bad revision" } : cmd.includes("slow") ? { code: 124, out: "", err: "[timed out]" } : { code: 0, out: "ok\n", err: "" };
  };
  const g = createGitRead({ timeoutMs: 20_000, exec: fake });
  expect(await g.git("/home/gold", ["status"])).toEqual({ ok: true, out: "ok\n" });
  expect(calls[0]).toMatchObject({ cmd: ["git", "-C", "/home/gold", "status"], env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GH_PAGER: "", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } });
  expect(await g.git("/home/gold", ["log", "bad"])).toEqual({ ok: false, out: "", err: "fatal: bad revision" });
  expect(await g.gh("/home/gold", ["pr", "list", "slow"])).toEqual({ ok: false, out: "", err: "timeout" });
  expect(calls.at(-1)).toMatchObject({ cmd: ["gh", "pr", "list", "slow"], cwd: "/home/gold" });
});

test("read committed blobs in one bounded Git call with exact UTF-8 byte boundaries and individual misses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-git-blobs-"));
  try {
    const g = createGitRead({ timeoutMs: 5000, batchBytes: 4096 });
    const run = async (...args: string[]) => {
      const r = await g.git(dir, args);
      expect(r.ok).toBe(true);
      return r.out.trim();
    };
    await run("init", "-q");
    const files = new Map([
      ["قديم.ts", "مراجعة 🚀\nno final newline"], ["space name.ts", ""],
      ["last.ts", "one\r\ntwo\n\n"], ["bom.ts", "\uFEFFfirst\n"],
    ]);
    for (const [path, body] of files) writeFileSync(join(dir, path), body);
    await run("add", ".");
    await run("-c", "user.name=neo", "-c", "user.email=neo@example.invalid", "commit", "-qm", "fixture");
    const head = await run("rev-parse", "HEAD");
    const specs = Array.from(files.keys(), path => `${head}:${path}`);
    const missing = `${head}:not-here.ts`;
    const batch = await g.blobs!(dir, [specs[0]!, missing, ...specs.slice(1)]);
    for (const spec of specs) expect(batch.get(spec)).toBe((await g.git(dir, ["show", spec])).out);
    expect(batch.has(missing)).toBe(false);
    const small = createGitRead({ timeoutMs: 5000, batchBytes: 64 });
    expect((await small.blobs!(dir, specs)).size).toBe(0);
    // The input fits, but Git's response does not. No partial data can be trusted.
    expect((await small.blobs!(dir, [specs[0]!])).size).toBe(0);
    expect((await g.blobs!(dir, [specs[0]! + "\n" + specs[1]])).size).toBe(0);
    expect((await g.blobs!(dir, ["HEAD:last.ts", "--help"])).size).toBe(0);
    expect(createGitRead({ timeoutMs: 5000, batchBytes: 0 }).blobs).toBeUndefined();
    expect(createGitRead({ timeoutMs: 5000, batchBytes: 4096, exec }).blobs).toBeUndefined();
    const previous = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = join(dir, ".git");
      expect((await g.blobs!(dir, specs)).size).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("createGitRead against a real repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-gitread-"));
  try {
    const g = createGitRead({ timeoutMs: 5_000 });
    expect((await g.git(dir, ["init", "-q"])).ok).toBe(true);
    expect((await g.git(dir, ["rev-parse", "--is-inside-work-tree"])).out.trim()).toBe("true");
    expect((await g.git(join(dir, "nope"), ["status"])).ok).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uncommittedFrom: porcelain paths, renames to their new name, the folder's own HANDOFF.md left out", () => {
  const out = " M src/a.ts\n?? notes/HANDOFF.md\nR  old.ts -> new.ts\n?? HANDOFF.md\n";
  expect(uncommittedFrom(out, "")).toEqual(["src/a.ts", "notes/HANDOFF.md", "new.ts"]);
});

test("uncommittedFrom: NUL-delimited rename and copy sources never become project edits", () => {
  const out = "R  other/new\0sub/old\0 C sub/dest\0sub/source\0?? sub/HANDOFF.md\0?? sub/next -> name\0";
  expect(uncommittedFrom(out, "sub/")).toEqual(["sub/dest", "sub/next -> name"]);
});

test("uncommittedFrom: a sub-folder counts only the changes under it (ADR-0048)", () => {
  const out = " M HANDOFF.md\n M src/a.ts\n?? sub/x.ts\n?? sub/HANDOFF.md\nR  sub/old.ts -> sub/new.ts\n?? subway/y.ts\n";
  expect(uncommittedFrom(out, "sub/")).toEqual(["sub/x.ts", "sub/new.ts"]);
});
