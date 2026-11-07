// ADR-0057: a `code` side lane works in its own temporary git worktree on `side/<id>`, removed when it ends.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createDetachedWorktree, createLaneWorktree, endReplayWorktree, gitIsolated, sweepVerifyRoots, endLaneWorktree, removeWorktree, sweepLaneWorktrees } from "../src/engine/lane-worktree";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "neo-lanewt-")) + "/proj";
  spawnSync("mkdir", ["-p", dir]);
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  return dir;
}
const root = () => mkdtempSync(join(tmpdir(), "neo-lanes-"));

test("create: a worktree on side/<id> from the main checkout's branch HEAD", () => {
  const p = repo();
  const wt = createLaneWorktree(p, "12", root());
  if ("error" in wt) throw new Error(wt.error);
  expect(wt.branch).toBe("side/12");
  expect(wt.base).toBe("dev");
  expect(wt.baseSha).toBe(sh(p, "rev-parse", "HEAD"));
  expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("side/12");
  expect(sh(p, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev"); // the main checkout is untouched
});

test("create: a detached main checkout is an error, never a guess", () => {
  const p = repo();
  sh(p, "checkout", "-q", "--detach");
  expect(createLaneWorktree(p, "1", root())).toMatchObject({ error: expect.stringContaining("detached") });
});

test("create: a retried lane whose side branch survived continues on it (its commits are kept)", () => {
  const p = repo();
  const r = root();
  const first = createLaneWorktree(p, "2", r);
  if ("error" in first) throw new Error(first.error);
  writeFileSync(join(first.path, "b.txt"), "b\n");
  sh(first.path, "add", "-A");
  sh(first.path, "commit", "-qm", "half");
  sh(p, "worktree", "remove", first.path); // e.g. a restart's boot sweep removed the clean worktree
  const again = createLaneWorktree(p, "2", r);
  if ("error" in again) throw new Error(again.error);
  expect(again.baseSha).toBe(first.baseSha); // counted from where the branch left dev
  expect(existsSync(join(again.path, "b.txt"))).toBe(true);
  expect(endLaneWorktree(p, again)).toMatchObject({ commits: 1, removed: true, branchDeleted: false });
});

test("end: no commits → worktree removed and branch deleted", () => {
  const p = repo();
  const wt = createLaneWorktree(p, "3", root());
  if ("error" in wt) throw new Error(wt.error);
  const end = endLaneWorktree(p, wt);
  expect(end).toMatchObject({ removed: true, commits: 0, branchDeleted: true });
  expect(existsSync(wt.path)).toBe(false);
  expect(sh(p, "branch", "--list", "side/3")).toBe("");
});

test("end: commits → worktree removed, branch kept for the merge todo", () => {
  const p = repo();
  const wt = createLaneWorktree(p, "4", root());
  if ("error" in wt) throw new Error(wt.error);
  writeFileSync(join(wt.path, "b.txt"), "b\n");
  sh(wt.path, "add", "-A");
  sh(wt.path, "commit", "-qm", "side work");
  const end = endLaneWorktree(p, wt);
  expect(end).toMatchObject({ removed: true, commits: 1, branchDeleted: false, branch: "side/4", base: "dev" });
  expect(sh(p, "branch", "--list", "side/4")).toContain("side/4");
});

test("end: uncommitted work → the worktree is kept and its paths returned (never --force)", () => {
  const p = repo();
  const wt = createLaneWorktree(p, "5", root());
  if ("error" in wt) throw new Error(wt.error);
  writeFileSync(join(wt.path, "c.txt"), "c\n");
  const end = endLaneWorktree(p, wt);
  expect(end).toMatchObject({ removed: false, dirty: ["c.txt"] });
  expect(existsSync(wt.path)).toBe(true);
});

test("sweep at boot: a clean orphan worktree is removed, a dirty one kept and reported, a live one untouched", () => {
  const p = repo();
  const r = root();
  const clean = createLaneWorktree(p, "6", r);
  const dirty = createLaneWorktree(p, "7", r);
  const live = createLaneWorktree(p, "8", r);
  if ("error" in clean || "error" in dirty || "error" in live) throw new Error("setup");
  writeFileSync(join(dirty.path, "d.txt"), "d\n");
  const out = sweepLaneWorktrees(r, new Set([live.path]));
  expect(out.removed).toEqual([clean.path]);
  expect(out.dirty).toEqual([{ path: dirty.path, paths: ["d.txt"] }]);
  expect(existsSync(live.path)).toBe(true);
});

// ADR-0085: detached verification worktrees, force-removed.
test("detached: a worktree at the given sha, HEAD detached, outside the repo; an existing path is an error", () => {
  const p = repo();
  const sha = sh(p, "rev-parse", "HEAD");
  writeFileSync(join(p, "b.txt"), "b\n");
  sh(p, "add", "-A");
  sh(p, "commit", "-qm", "two");
  const r = root();
  const wt = createDetachedWorktree(p, sha, r, "k1");
  if ("error" in wt) throw new Error(wt.error);
  expect(wt.path).toBe(join(r, "proj-verify-k1"));
  expect(sh(wt.path, "rev-parse", "HEAD")).toBe(sha);
  expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  expect(existsSync(join(wt.path, "b.txt"))).toBe(false);
  expect(createDetachedWorktree(p, sha, r, "k1")).toMatchObject({ error: expect.any(String) });
  expect(createDetachedWorktree(p, "0".repeat(40), r, "k2")).toMatchObject({ error: expect.any(String) });
});

test("detached: repo hooks do not run on worktree add, and git gets a scrubbed env (review finding 3)", () => {
  const p = repo();
  const marker = join(root(), "hook-ran");
  const hook = join(p, ".git/hooks/post-checkout");
  writeFileSync(hook, `#!/bin/sh\necho "$NEO_TEST_ENGINE_ONLY" > "${marker}"\n`, { mode: 0o755 });
  process.env.NEO_TEST_ENGINE_ONLY = crypto.randomUUID();
  try {
    const wt = createDetachedWorktree(p, sh(p, "rev-parse", "HEAD"), root(), "hk");
    if ("error" in wt) throw new Error(wt.error);
    expect(existsSync(marker)).toBe(false);
    // The runner is told to ignore hooks, and the default runner does not hand the engine's env to git.
    const seen: string[][] = [];
    createDetachedWorktree(p, sh(p, "rev-parse", "HEAD"), root(), "hk2", (_f, a) => (seen.push(a), ""));
    expect(seen[0]!.slice(0, 2)).toEqual(["-c", "core.hooksPath=/dev/null"]);
  } finally {
    delete process.env.NEO_TEST_ENGINE_ONLY;
  }
});

test("gitIsolated: git sees no engine secret in its environment", () => {
  process.env.NEO_TEST_ENGINE_ONLY = crypto.randomUUID();
  try {
    const p = repo();
    sh(p, "config", "alias.envdump", "!env");
    const out = gitIsolated(p, ["envdump"]) ?? "";
    expect(out).toContain("PATH=");
    expect(out).not.toContain("NEO_TEST_ENGINE_ONLY");
  } finally {
    delete process.env.NEO_TEST_ENGINE_ONLY;
  }
});

test("remove: a dirty worktree is kept without force and removed with force", () => {
  const p = repo();
  const wt = createDetachedWorktree(p, sh(p, "rev-parse", "HEAD"), root(), "k");
  if ("error" in wt) throw new Error(wt.error);
  writeFileSync(join(wt.path, "dirty.txt"), "x\n");
  expect(removeWorktree(p, wt.path, { force: false })).toBe(false);
  expect(existsSync(wt.path)).toBe(true);
  expect(removeWorktree(p, wt.path, { force: true })).toBe(true);
  expect(existsSync(wt.path)).toBe(false);
  expect(sh(p, "worktree", "list")).not.toContain("verify-k");
});

test("sweep force: removes a dirty non-live verification worktree, keeps live ones, leaves a non-git folder", () => {
  const p = repo();
  const r = root();
  const sha = sh(p, "rev-parse", "HEAD");
  const a = createDetachedWorktree(p, sha, r, "a");
  const b = createDetachedWorktree(p, sha, r, "b");
  if ("error" in a || "error" in b) throw new Error("create failed");
  writeFileSync(join(a.path, "dirty.txt"), "x\n");
  spawnSync("mkdir", ["-p", join(r, "plain")]);
  const plain = sweepLaneWorktrees(r, new Set([b.path]));
  expect(plain.removed).toEqual([]);
  expect(plain.dirty.map((d) => d.path)).toEqual([a.path]);
  const res = sweepLaneWorktrees(r, new Set([b.path]), undefined, { force: true });
  expect(res.removed).toEqual([a.path]);
  expect(existsSync(a.path)).toBe(false);
  expect(existsSync(b.path)).toBe(true);
  expect(existsSync(join(r, "plain"))).toBe(true);
});

test("boot sweep of the verify roots also removes held-out .work worktrees, dirty or not (review finding 5)", () => {
  const p = repo();
  const sha = sh(p, "rev-parse", "HEAD");
  const verifyRoot = root();
  const heldWork = join(root(), "held", ".work");
  const a = createDetachedWorktree(p, sha, verifyRoot, "a");
  const b = createDetachedWorktree(p, sha, heldWork, "ho-1");
  if ("error" in a || "error" in b) throw new Error("setup");
  writeFileSync(join(b.path, "dirty.txt"), "x\n");
  const out = sweepVerifyRoots([verifyRoot, heldWork]);
  expect(out.removed.sort()).toEqual([a.path, b.path].sort());
  expect(existsSync(a.path)).toBe(false);
  expect(existsSync(b.path)).toBe(false);
});

// ---- W4 T19: a replay's worktree starts at the recorded base commit on a branch of its own ----

function twoCommits(): { p: string; first: string; second: string } {
  const p = repo();
  const first = sh(p, "rev-parse", "HEAD");
  writeFileSync(join(p, "b.txt"), "b\n");
  sh(p, "add", "-A");
  sh(p, "commit", "-qm", "second");
  return { p, first, second: sh(p, "rev-parse", "HEAD") };
}

test("replay create: the worktree starts at the given base commit on the given branch; the main checkout is untouched", () => {
  const { p, first, second } = twoCommits();
  const wt = createLaneWorktree(p, "b1-7", root(), undefined, { baseSha: first, branch: "replay/b1-7" });
  if ("error" in wt) throw new Error(wt.error);
  expect(wt.branch).toBe("replay/b1-7");
  expect(wt.baseSha).toBe(first);
  expect(sh(wt.path, "rev-parse", "HEAD")).toBe(first);
  expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("replay/b1-7");
  expect(existsSync(join(wt.path, "b.txt"))).toBe(false);
  expect(sh(p, "rev-parse", "HEAD")).toBe(second);
  expect(sh(p, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev");
});

test("replay create: a detached main checkout is fine (the base is given), a missing commit or an existing branch is an error", () => {
  const { p, first } = twoCommits();
  sh(p, "checkout", "-q", "--detach");
  const ok = createLaneWorktree(p, "d1", root(), undefined, { baseSha: first, branch: "replay/d1" });
  expect("error" in ok).toBe(false);
  expect(createLaneWorktree(p, "d2", root(), undefined, { baseSha: "0".repeat(40), branch: "replay/d2" })).toMatchObject({ error: expect.any(String) });
  expect(createLaneWorktree(p, "d3", root(), undefined, { baseSha: first, branch: "replay/d1" })).toMatchObject({ error: expect.stringContaining("exists") });
  expect(createLaneWorktree(p, "d4", root(), undefined, { baseSha: "--upload-pack=x", branch: "replay/d4" })).toMatchObject({ error: expect.any(String) });
  expect(createLaneWorktree(p, "d5", root(), undefined, { baseSha: first, branch: "-bad" })).toMatchObject({ error: expect.any(String) });
});

test("replay end: a dirty worktree with commits is removed by force and its branch deleted", () => {
  const { p, first } = twoCommits();
  const wt = createLaneWorktree(p, "e1", root(), undefined, { baseSha: first, branch: "replay/e1" });
  if ("error" in wt) throw new Error(wt.error);
  writeFileSync(join(wt.path, "c.txt"), "c\n");
  sh(wt.path, "add", "-A");
  sh(wt.path, "commit", "-qm", "work");
  writeFileSync(join(wt.path, "dirty.txt"), "x\n");
  const end = endReplayWorktree(p, wt);
  expect(end).toEqual({ removed: true, branchDeleted: true });
  expect(existsSync(wt.path)).toBe(false);
  expect(sh(p, "branch", "--list", "replay/e1")).toBe("");
  expect(endReplayWorktree(p, wt)).toEqual({ removed: false, branchDeleted: false }); // already gone
});
