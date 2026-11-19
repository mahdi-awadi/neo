// A `code` side lane's temporary git worktree (ADR-0057). It is created on a new `side/<key>` branch from
// the main checkout's current branch HEAD, under `lanes.worktreeRoot` (outside the work root, so no file
// watcher in the project sees it), and removed when the lane ends. Removal is never forced: uncommitted
// work keeps its worktree, and the caller raises it. A branch with commits stays for the merge todo.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runCommandBaseEnv } from "./run-command";
import { engineTimeouts, limitMs } from "./limits";
import { branchOf, branchTip, git as gitRead, headOf, parseWorktrees, uncommittedFrom, type GitRunner } from "./git-read";


/** One git command in `folder` that may change the repository; undefined on failure. Bounded by
 *  `engineTimeouts.worktreeGitMs` (default 60 s: a synchronous call on the daemon thread). */
export function gitWrite(folder: string, args: string[], timeoutMs: number = engineTimeouts().worktreeGitMs): string | undefined {
  try {
    const r = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", timeout: limitMs(timeoutMs), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return r.status === 0 ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** `gitWrite` with the SCRUBBED environment (`runCommandBaseEnv`): for a git command that can run repo-chosen
 *  code (a checkout filter, a hook) the engine's secrets must not be in its env. */
export function gitIsolated(folder: string, args: string[], timeoutMs: number = engineTimeouts().worktreeGitMs): string | undefined {
  try {
    const r = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", timeout: limitMs(timeoutMs), env: { ...runCommandBaseEnv(), GIT_TERMINAL_PROMPT: "0" } });
    return r.status === 0 ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}

export interface LaneWorktree {
  /** The worktree folder: the lane session's own folder. */
  path: string;
  /** `side/<key>` (or `<branchPrefix><key>`, e.g. `customer/<key>`). */
  branch: string;
  /** The main checkout's branch the worktree started from (the merge target). */
  base: string;
  /** The commit it started from. */
  baseSha: string;
}

const PINNED_SHA = /^[0-9a-f]{7,64}$/;
/** A branch name that cannot be read as a git option or climb out of its folder (the ref rules of `createPrWorktree`). */
const branchNameOk = (s: string): boolean => /^[A-Za-z0-9._][A-Za-z0-9._/+@-]*$/.test(s) && !s.includes("..") && !s.endsWith("/") && !s.endsWith(".lock");

/** Make the worktree for side lane `key` of `projectFolder`; an `error` (never a guess) when the main
 *  checkout is detached, the branch exists, or git fails. */
export function createLaneWorktree(
  projectFolder: string,
  key: string,
  root: string,
  run: GitRunner = gitWrite,
  opts?: { branchPrefix?: string; baseSha?: string; branch?: string },
): LaneWorktree | { error: string } {
  // A replay (W4 T19) names its start commit and branch: the main checkout's branch and HEAD are not read, and
  // a branch that already exists is an error (it would not start at the recorded base).
  const pinned = opts?.baseSha;
  if (pinned !== undefined && !PINNED_SHA.test(pinned)) return { error: `unsafe base commit ${JSON.stringify(pinned)}` };
  if (opts?.branch !== undefined && !branchNameOk(opts.branch)) return { error: `unsafe branch name ${JSON.stringify(opts.branch)}` };
  const read = branchOf(projectFolder, run);
  const baseSha = pinned ?? headOf(projectFolder, run);
  if (!baseSha || (!read && pinned === undefined)) return { error: `cannot read the branch of ${projectFolder}` };
  const base = read || "HEAD";
  if (base === "HEAD" && pinned === undefined) return { error: `${projectFolder} has a detached HEAD — no branch to start a side branch from` };
  const branch = opts?.branch ?? `${opts?.branchPrefix ?? "side/"}${key}`;
  const path = join(resolve(root), `${basename(projectFolder)}-side-${key}`);
  try {
    mkdirSync(resolve(root), { recursive: true });
  } catch {
    return { error: `cannot create ${root}` };
  }
  // A retried lane whose branch survived (a restart) continues on it: its commits are kept, counted from
  // where the branch left the base. `--` ends options, so neither the branch nor the path is read as one.
  if (pinned !== undefined && branchTip(projectFolder, branch, run)) return { error: `branch ${branch} already exists` };
  if (branchTip(projectFolder, branch, run)) {
    const forkSha = run(projectFolder, ["merge-base", "--", baseSha, `refs/heads/${branch}`])?.trim();
    if (!forkSha) return { error: `cannot find where ${branch} left ${base}` };
    // Its worktree may still be there, kept because it was dirty: the retry continues in it.
    if (existsSync(path) && branchOf(path, run) === branch) return { path, branch, base, baseSha: forkSha };
    if (run(projectFolder, ["worktree", "add", "--", path, branch]) === undefined) return { error: `git worktree add failed for the existing ${branch}` };
    return { path, branch, base, baseSha: forkSha };
  }
  if (run(projectFolder, ["worktree", "add", "-b", branch, "--", path, baseSha]) === undefined) {
    return { error: `git worktree add failed for ${branch}` };
  }
  return { path, branch, base, baseSha };
}

/** The git directories a session in `wt` must write to commit on its own branch, and nothing wider (ADR-0093 OS
 *  sandbox): its per-worktree git dir, the shared object store, and the loose-ref and reflog folders of its
 *  branch prefix. Never the shared `refs/heads` root, `packed-refs`, `config` or `hooks`. Undefined when git
 *  cannot say. */
export function laneGitWritePaths(wt: LaneWorktree, run: GitRunner = gitWrite): string[] | undefined {
  const gitDir = run(wt.path, ["rev-parse", "--absolute-git-dir"])?.trim();
  const common = run(wt.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  const prefix = dirname(wt.branch);
  if (!gitDir || !common || prefix === "." || prefix === "/") return undefined;
  return [gitDir, join(common, "objects"), join(common, "refs", "heads", prefix), join(common, "logs", "refs", "heads", prefix)];
}

/** The git directories an autonomous run in `wt` writes (ADR-0117): `laneGitWritePaths` when its branch has a prefix; for a
 *  branch with none (a PR's own branch) the loose-ref and reflog roots, since git writes its ref lock there. Ref moves
 *  of other branches stay refused by the lane rules of the governor (ADR-0057). Undefined when git cannot say. */
export function runGitWritePaths(wt: LaneWorktree, run: GitRunner = gitWrite): string[] | undefined {
  const scoped = laneGitWritePaths(wt, run);
  if (scoped) return scoped;
  const gitDir = run(wt.path, ["rev-parse", "--absolute-git-dir"])?.trim();
  const common = run(wt.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  if (!gitDir || !common) return undefined;
  return [gitDir, join(common, "objects"), join(common, "refs", "heads"), join(common, "logs", "refs", "heads")];
}

export interface LaneWorktreeEnd {
  /** The worktree folder (gone when `removed`). */
  path: string;
  branch: string;
  base: string;
  /** Commits on the side branch after its start. */
  commits: number;
  removed: boolean;
  branchDeleted: boolean;
  /** Uncommitted paths that kept the worktree. */
  dirty?: string[];
}

/** End the lane: keep a dirty worktree; else remove it, and delete the branch when it has no commits.
 *  `keepBranch` (a PR lane, ADR-0097): the branch is the PR's own and is never deleted. */
export function endLaneWorktree(projectFolder: string, wt: LaneWorktree, run: GitRunner = gitWrite, opts: { keepBranch?: boolean } = {}): LaneWorktreeEnd {
  const count = Number(run(projectFolder, ["rev-list", "--count", `${wt.baseSha}..refs/heads/${wt.branch}`])?.trim() ?? "0") || 0;
  const status = run(wt.path, ["status", "--porcelain", "--untracked-files=all"]);
  const dirty = status === undefined ? undefined : uncommittedFrom(status, "");
  const base = { path: wt.path, branch: wt.branch, base: wt.base, commits: count };
  if (status === undefined || (dirty && dirty.length)) {
    return { ...base, removed: false, branchDeleted: false, ...(dirty?.length ? { dirty } : {}) };
  }
  const removed = run(projectFolder, ["worktree", "remove", "--", wt.path]) !== undefined;
  const branchDeleted = removed && !opts.keepBranch && count === 0 && run(projectFolder, ["branch", "-d", "--", wt.branch]) !== undefined;
  return { ...base, removed, branchDeleted };
}

/** End a replay's worktree (W4 T19): the run's work is thrown away, so the removal is forced (dirty or locked too) and
 *  the branch is deleted whatever it holds. Never throws; each step reports whether it worked. */
export function endReplayWorktree(projectFolder: string, wt: LaneWorktree, run: GitRunner = gitWrite): { removed: boolean; branchDeleted: boolean } {
  const removed = removeWorktree(projectFolder, wt.path, { force: true }, run);
  const branchDeleted = run(projectFolder, ["branch", "-D", "--", wt.branch]) !== undefined;
  return { removed, branchDeleted };
}

/** A detached worktree of `repoFolder` at `sha` for one verification (ADR-0085), at
 *  `<root>/<repo>-verify-<key>`. An existing path is an error, never reused; the run folder is never touched. */
export function createDetachedWorktree(repoFolder: string, sha: string, root: string, key: string, run: GitRunner = gitIsolated): { path: string } | { error: string } {
  const path = join(resolve(root), `${basename(repoFolder)}-verify-${key}`);
  if (existsSync(path)) return { error: `${path} already exists` };
  try {
    mkdirSync(resolve(root), { recursive: true });
  } catch {
    return { error: `cannot create ${root}` };
  }
  if (run(repoFolder, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", path, sha]) === undefined) return { error: `git worktree add failed for ${sha}` };
  return { path };
}

/** Remove a worktree through its main repository; with `force`, dirty or locked too, then prune. */
export function removeWorktree(repoFolder: string, path: string, opts: { force?: boolean } = {}, run: GitRunner = gitWrite): boolean {
  const args = opts.force ? ["worktree", "remove", "--force", "--force", "--", path] : ["worktree", "remove", "--", path];
  const ok = run(repoFolder, args) !== undefined;
  if (opts.force) run(repoFolder, ["worktree", "prune"]);
  return ok;
}

/** Boot: remove each clean worktree under `root` that no live lane uses; report the dirty ones. With `force`, dirty ones go too. */
export function sweepLaneWorktrees(root: string, live: ReadonlySet<string>, run: GitRunner = gitWrite, opts: { force?: boolean } = {}): { removed: string[]; dirty: Array<{ path: string; paths: string[] }> } {
  const removed: string[] = [];
  const dirty: Array<{ path: string; paths: string[] }> = [];
  let names: string[] = [];
  try {
    names = readdirSync(resolve(root));
  } catch {
    return { removed, dirty };
  }
  for (const name of names.sort()) {
    const path = join(resolve(root), name);
    if (live.has(path)) continue;
    const status = run(path, ["status", "--porcelain", "--untracked-files=all"]);
    if (status === undefined) continue; // not a git worktree: never touched
    const paths = uncommittedFrom(status, "");
    if (paths.length && !opts.force) {
      dirty.push({ path, paths });
      continue;
    }
    // Removed from its own repository (`git worktree remove` run inside it is refused by git, so ask
    // the main repository, found from the worktree's common dir).
    const common = run(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
    const mainRepo = common ? resolve(common, "..") : undefined;
    if (mainRepo && removeWorktree(mainRepo, path, { force: opts.force === true }, run)) removed.push(path);
  }
  return { removed, dirty };
}

/** Boot: force-sweep every verification worktree root (the detached verify worktrees and the held-out `.work`
 *  folder). A crash can leave any of them behind, and none is a live lane. */
export function sweepVerifyRoots(roots: readonly string[], run: GitRunner = gitWrite): { removed: string[]; dirty: Array<{ path: string; paths: string[] }> } {
  const all = { removed: [] as string[], dirty: [] as Array<{ path: string; paths: string[] }> };
  for (const r of roots) {
    const out = sweepLaneWorktrees(r, new Set(), run, { force: true });
    all.removed.push(...out.removed);
    all.dirty.push(...out.dirty);
  }
  return all;
}

// ---- The PR lane's worktree (ADR-0097, spec §5.4) -------------------------------------------------------------

/** A ref-like name that cannot be read as a git option or climb out of its folder. */
const SAFE_REF = /^[A-Za-z0-9._][A-Za-z0-9._/+@-]*$/;
const refOk = (s: string): boolean => SAFE_REF.test(s) && !s.includes("..") && !s.endsWith("/") && !s.endsWith(".lock");

export interface PrWorktreeFail {
  error: string;
  /** Set when the local branch is behind or has diverged from the PR head: both shas, for the `pr_diverged` item. */
  diverged?: { local: string; remote: string };
}

/** The worktree of a PR round at `<root>/<key>` on the PR's own branch. `fetch` is not a merge (ADR-0081), so
 *  it runs here; it uses the scrubbed environment. A missing local branch is created from `<remote>/<branch>`; a
 *  local branch equal to the PR head or ahead of it is used as it is; one behind or diverged is refused with both
 *  shas; a kept worktree of an earlier round on this branch is reused. Never a guess: every other failure is an
 *  `error`. `base` is `<remote>/<branch>` and `baseSha` the local tip the round starts from. */
export function createPrWorktree(
  projectFolder: string, branch: string, remote: string, root: string, key: string, run?: GitRunner,
): LaneWorktree | PrWorktreeFail {
  if (!refOk(branch)) return { error: `unsafe branch name ${JSON.stringify(branch)}` };
  if (!refOk(remote) || remote.includes("/")) return { error: `unsafe remote name ${JSON.stringify(remote)}` };
  if (!/^[A-Za-z0-9._-]+$/.test(key) || key.startsWith(".")) return { error: `unsafe worktree key ${JSON.stringify(key)}` };
  const write = run ?? gitWrite;
  const fetch = run ?? gitIsolated;
  const path = join(resolve(root), key);
  const base = `${remote}/${branch}`;
  try {
    mkdirSync(resolve(root), { recursive: true });
  } catch {
    return { error: `cannot create ${root}` };
  }
  // A kept worktree of an earlier round (it was dirty) continues as it is, like a code lane's retry.
  if (existsSync(path) && branchOf(path, write) === branch) {
    const tip = headOf(path, write);
    return tip ? { path, branch, base, baseSha: tip } : { error: `cannot read the head of ${path}` };
  }
  if (fetch(projectFolder, ["fetch", "--quiet", "--", remote, branch]) === undefined) return { error: `git fetch ${remote} ${branch} failed` };
  const remoteTip = write(projectFolder, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}^{commit}`])?.trim();
  if (!remoteTip) return { error: `${base} is not readable after the fetch` };
  const local = branchTip(projectFolder, branch, write);
  if (!local) {
    if (write(projectFolder, ["worktree", "add", "--no-track", "-b", branch, "--", path, remoteTip]) === undefined) return { error: `git worktree add failed for ${branch}` };
    return { path, branch, base, baseSha: remoteTip };
  }
  if (local !== remoteTip) {
    const containsRemote = write(projectFolder, ["merge-base", "--is-ancestor", remoteTip, local]) !== undefined;
    if (!containsRemote) {
      const behind = write(projectFolder, ["merge-base", "--is-ancestor", local, remoteTip]) !== undefined;
      return {
        error: `local ${branch} is ${behind ? "behind" : "diverged from"} ${base} (local ${local.slice(0, 12)}, remote ${remoteTip.slice(0, 12)})`,
        diverged: { local, remote: remoteTip },
      };
    }
  }
  if (write(projectFolder, ["worktree", "add", "--", path, branch]) === undefined) return { error: `git worktree add failed for the existing ${branch}` };
  return { path, branch, base, baseSha: local };
}

/** The worktree (the project folder or another) that has `branch` checked out; undefined when none or git fails. */
export function branchCheckedOut(projectFolder: string, branch: string, run: GitRunner = gitRead): { folder: string } | undefined {
  const out = run(projectFolder, ["worktree", "list", "--porcelain"]);
  if (out === undefined) return undefined;
  const hit = parseWorktrees(out).find((w) => w.branch === branch);
  return hit ? { folder: hit.path } : undefined;
}

/** The remote whose fetch URL names `repo` ("owner/name", any case; https, scp-like or ssh form); the first in git's order. */
export function remoteFor(projectFolder: string, repo: string, run: GitRunner = gitRead): string | undefined {
  const out = run(projectFolder, ["remote", "-v"]);
  if (out === undefined) return undefined;
  const want = repo.toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(want)) return undefined;
  for (const line of out.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (!m) continue;
    const url = m[2]!.toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
    if (url.endsWith(`/${want}`) || url.endsWith(`:${want}`)) return m[1]!;
  }
  return undefined;
}
