import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createSealedClone, removeSealedClone, sweepSealedClones } from "../src/engine/sealed-clone";

const g = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
  return r.stdout.trim();
};
function repo() {
  const d = mkdtempSync(join(tmpdir(), "sc-repo-"));
  g(d, "init", "-q", "-b", "main");
  writeFileSync(join(d, "a.txt"), "1");
  g(d, "add", "."); g(d, "commit", "-qm", "one");
  const base = g(d, "rev-parse", "HEAD");
  writeFileSync(join(d, "b.txt"), "2");
  g(d, "add", "."); g(d, "commit", "-qm", "two");
  return { d, base, later: g(d, "rev-parse", "HEAD") };
}
const roots = () => mkdtempSync(join(tmpdir(), "sc-root-"));

test("the clone is at the base and has no remote", () => {
  const { d, base } = repo(); const root = roots();
  const r = createSealedClone(d, base, root, "k1");
  if ("error" in r) throw new Error(r.error);
  expect(r.baseSha).toBe(base);
  expect(r.branch).toBe("golden/k1");
  expect(g(r.path, "rev-parse", "HEAD")).toBe(base);
  expect(g(r.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("golden/k1");
  expect(g(r.path, "remote")).toBe("");
  expect(existsSync(join(r.path, "a.txt"))).toBe(true);
  expect(existsSync(join(r.path, "b.txt"))).toBe(false);
});

test("an object after the base is absent", () => {
  const { d, base, later } = repo(); const root = roots();
  const r = createSealedClone(d, base, root, "k2");
  if ("error" in r) throw new Error(r.error);
  expect(spawnSync("git", ["-C", r.path, "cat-file", "-e", later]).status).not.toBe(0);
  expect(g(r.path, "log", "--all", "--format=%H")).toBe(base);
});

test("the project .git gains no ref, branch or worktree", () => {
  const { d, base } = repo(); const root = roots();
  const before = [g(d, "for-each-ref"), g(d, "worktree", "list"), g(d, "branch", "-a")];
  const r = createSealedClone(d, base, root, "k3");
  expect("error" in r).toBe(false);
  expect([g(d, "for-each-ref"), g(d, "worktree", "list"), g(d, "branch", "-a")]).toEqual(before);
});

test("a bad sha is an error, nothing is left behind", () => {
  const { d } = repo(); const root = roots();
  const r = createSealedClone(d, "0".repeat(40), root, "k4");
  expect("error" in r).toBe(true);
  expect(readdirSync(root)).toEqual([]);
  expect("error" in createSealedClone(d, "HEAD", root, "k5")).toBe(true);
  expect("error" in createSealedClone(d, "0".repeat(40), root, "../x")).toBe(true);
});

test("removeSealedClone refuses a path outside the root", () => {
  const { d, base } = repo(); const root = roots();
  const r = createSealedClone(d, base, root, "k6");
  if ("error" in r) throw new Error(r.error);
  expect(removeSealedClone(root, d)).toBe(false);
  expect(removeSealedClone(root, root)).toBe(false);
  expect(removeSealedClone(root, join(root, "k6", "..", ".."))).toBe(false);
  expect(existsSync(d)).toBe(true);
  expect(removeSealedClone(root, r.path)).toBe(true);
  expect(existsSync(r.path)).toBe(false);
});

test("sweep removes clones not live", () => {
  const { d, base } = repo(); const root = roots();
  const a = createSealedClone(d, base, root, "a"); const b = createSealedClone(d, base, root, "b");
  if ("error" in a || "error" in b) throw new Error("setup");
  const removed = sweepSealedClones(root, new Set([a.path]));
  expect(removed).toEqual([b.path]);
  expect(existsSync(a.path)).toBe(true);
  expect(existsSync(b.path)).toBe(false);
  expect(sweepSealedClones(join(root, "none"), new Set())).toEqual([]);
});
