// A sealed clone (ADR-0114 §5, §7): a throwaway repository holding the project's history only up to a base
// commit, no remote. A golden replay runs here, so the worker cannot read a later object. The project's own
// .git is only read (upload-pack); nothing is added to it.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { GitRunner } from "./git-read";
import { gitIsolated } from "./lane-worktree";

const SAFE_KEY = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Clone `folder` at `baseSha` into `<root>/<key>`: detached history ends at the base, branch `golden/<key>` is
 *  checked out there, no remote. An existing path is an error. On any failure the partial folder is removed. */
export function createSealedClone(folder: string, baseSha: string, root: string, key: string, run: GitRunner = gitIsolated): { path: string; branch: string; baseSha: string } | { error: string } {
  if (!SAFE_KEY.test(key) || key.includes("..")) return { error: `bad key ${key}` };
  if (!SHA.test(baseSha)) return { error: `bad sha ${baseSha}` };
  const path = join(resolve(root), key);
  if (existsSync(path)) return { error: `${path} already exists` };
  const branch = `golden/${key}`;
  const fail = (error: string) => {
    rmSync(path, { recursive: true, force: true });
    return { error };
  };
  try {
    mkdirSync(path, { recursive: true });
  } catch {
    return { error: `cannot create ${path}` };
  }
  if (run(path, ["init", "-q"]) === undefined) return fail("git init failed");
  const up = `git -c uploadpack.allowAnySHA1InWant=true upload-pack`;
  if (run(path, ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "--no-tags", `--upload-pack=${up}`, resolve(folder), baseSha]) === undefined) return fail(`git fetch failed for ${baseSha}`);
  if (run(path, ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "-b", branch, baseSha]) === undefined) return fail("git checkout failed");
  if (run(path, ["rev-parse", "HEAD"])?.trim() !== baseSha) return fail("clone is not at the base");
  return { path, branch, baseSha };
}

/** Remove a clone. Refuses (false) any path that is not strictly under `root`. */
export function removeSealedClone(root: string, path: string): boolean {
  const r = resolve(root);
  const p = resolve(path);
  if (!p.startsWith(r + sep) || p === r) return false;
  try {
    rmSync(p, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Remove each direct child folder of `root` not in `live`; returns the removed paths. */
export function sweepSealedClones(root: string, live: ReadonlySet<string>): string[] {
  const r = resolve(root);
  let names: string[];
  try {
    names = readdirSync(r);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const n of names) {
    const p = join(r, n);
    if (live.has(p)) continue;
    if (removeSealedClone(r, p)) removed.push(p);
  }
  return removed;
}
