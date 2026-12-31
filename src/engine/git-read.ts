/** Read-only git and gh queries (spec §7, ADR-0018): the one place the engine spawns `git` or `gh` to
 *  READ a repo. Two forms: `createGitRead` (async, for the scans — bounded by `github.callTimeoutMs`,
 *  no prompts, no pager, never throws) and the small sync `git` (for the few reads inside sync code
 *  paths — a digest line, a stop point — bounded by a short constant). Undefined / ok:false means
 *  "could not read", never "nothing there". */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCommand, runCommandBaseEnv } from "./run-command";
import { spawnSync } from "node:child_process";
import { engineTimeouts, limitMs } from "./limits";
import { exec as defaultExec } from "./update-sys";
import type { ExecResult } from "./updater";


/** Runs one read-only git command in a folder; the seam tests inject. */
export type GitRunner = (folder: string, args: string[]) => string | undefined;

/** What one bounded git run did, with the exit status visible. `status` is null when git did not exit
 *  normally (timeout, signal, spawn error): callers that must tell "git said no" from "git did not answer"
 *  (ADR-0128) read it; everyone else uses `git` below. */
export interface GitRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs one read-only git command and returns its outcome with the exit status; the seam gitState tests inject. */
export type GitRunWithStatus = (folder: string, args: string[]) => GitRun;

export function gitRun(folder: string, args: string[], timeoutMs: number = engineTimeouts().gitReadMs, maxBuffer?: number): GitRun {
  try {
    const r = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", timeout: limitMs(timeoutMs), ...(maxBuffer ? { maxBuffer } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
    // A timeout or a signal leaves `status` null; a spawn error sets `error`. Both count as "did not answer".
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } catch {
    return { status: null, stdout: "", stderr: "" };
  }
}

/** Match gitRun's default child-process output bound. A partial response
 * cannot establish a clean tree, including exit 1 from check-ignore. */
const CHECKOUT_OUTPUT_BYTES = 1024 * 1024;
const CHECKOUT_LIMITS = new Set(["GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_ALLOW_PROTOCOL"]);
export async function gitRunAsync(folder: string, args: string[], timeoutMs = engineTimeouts().gitReadMs): Promise<GitRun> {
  // Carry over discovery and transport restrictions, including an empty
  // protocol list. Other Git variables can redirect the checkout or index.
  const env: Record<string, string> = { ...READ_ENV };
  for (const k of Object.keys(process.env)) {
    if (!k.startsWith("GIT_") || Object.hasOwn(env, k)) continue;
    if (!CHECKOUT_LIMITS.has(k)) return gitRun(folder, args, timeoutMs);
    env[k] = process.env[k]!;
  }
  try {
    const r = await runCommand(["git", "-C", folder, ...args], {
      cwd: process.cwd(), timeoutMs, maxOutputChars: CHECKOUT_OUTPUT_BYTES, env,
    });
    const partial = r.timedOut || r.truncated || r.spawnError !== undefined ||
      Buffer.byteLength(r.stdout) > CHECKOUT_OUTPUT_BYTES || Buffer.byteLength(r.stderr) > CHECKOUT_OUTPUT_BYTES;
    return { status: partial ? null : r.exit, stdout: r.stdout, stderr: r.stderr };
  } catch {
    return { status: null, stdout: "", stderr: "" };
  }
}

/** Launch-time discovery must yield while Git runs. Never let inherited Git routing
 * select a different checkout, or interpret truncated output as a sandbox grant. */
export async function discoverGit(folder: string, query: "head" | "metadata", timeoutMs = engineTimeouts().revParseMs): Promise<string | undefined> {
  const env = runCommandBaseEnv();
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const args = query === "head" ? ["HEAD"] : ["--path-format=absolute", "--git-dir", "--git-common-dir"];
  const result = await runCommand(["git", "rev-parse", ...args], {
    cwd: folder, timeoutMs, replaceEnv: true,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return result.exit === 0 && !result.timedOut && !result.truncated ? result.stdout : undefined;
}

/** Cheap negative for optional discovery reads only. No cached absence across calls.
 * Preserve gitRun's exit statuses for authority checks, including gitState. Fall through
 * to Git for a worktree marker, a possible bare repo, explicit routing or any ambiguity. */
export function unversionedFolder(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!folder || env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined || env.GIT_COMMON_DIR !== undefined) return false;
  try {
    let here = realpathSync.native(folder);
    for (;;) {
      const marker = lstatSync(join(here, ".git"), { throwIfNoEntry: false });
      if ((marker && (!marker.isDirectory() || lstatSync(join(here, ".git", "HEAD"), { throwIfNoEntry: false }))) ||
          lstatSync(join(here, "HEAD"), { throwIfNoEntry: false })) return false;
      const parent = dirname(here);
      if (parent === here) return true;
      here = parent;
    }
  } catch { return false; }
}

/** One bounded, read-only git query in `folder`; undefined on any failure. It must never hold up a report or a
 *  heartbeat: bounded by `engineTimeouts().gitReadMs` (default 5 s; 0 = no bound). */
export function git(folder: string, args: string[], timeoutMs: number = engineTimeouts().gitReadMs, maxBuffer?: number): string | undefined {
  const optionalDiscovery = (args[0] === "rev-parse" && (
    (args.length === 2 && (args[1] === "HEAD" || args[1] === "--show-toplevel")) ||
    (args.length === 3 && args[1] === "--path-format=absolute" && args[2] === "--git-common-dir")
  )) || (args.length === 3 && args[0] === "worktree" && args[1] === "list" && args[2] === "--porcelain");
  if (optionalDiscovery && unversionedFolder(folder)) return undefined;
  const r = gitRun(folder, args, timeoutMs, maxBuffer);
  return r.status === 0 ? r.stdout : undefined;
}

/** The full HEAD sha. */
export function headOf(folder: string, run: GitRunner = git): string | undefined {
  return run(folder, ["rev-parse", "HEAD"])?.trim() || undefined;
}

/** A local branch's tip, or undefined when there is no such branch. Read as `refs/heads/<branch>`
 *  only, so a branch name is never taken as an option. */
export function branchTip(folder: string, branch: string, run: GitRunner = git): string | undefined {
  return run(folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])?.trim() || undefined;
}

/** The checked-out branch (`HEAD` when detached). */
export function branchOf(folder: string, run: GitRunner = git): string | undefined {
  return run(folder, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
}

/** A commit: short sha and subject. */
export interface CommitLine {
  sha: string;
  subject: string;
  /** Committer time, ms. */
  at?: number;
}

const SEP = "\u001f"; // a field separator no subject contains

/** Commits reachable from HEAD but not from `since`, newest first, at most `limit`. Undefined when
 *  git fails (e.g. `since` is not in this repo any more). */
export function commitsAfter(folder: string, since: string, limit: number, run: GitRunner = git, to = "HEAD"): CommitLine[] | undefined {
  const out = run(folder, ["log", `--max-count=${limit}`, `--format=%h${SEP}%s${SEP}%ct`, `${since}..${to}`]);
  if (out === undefined) return undefined;
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, subject, ct] = l.split(SEP);
      const at = Number(ct) * 1000;
      return { sha: sha!, subject: subject ?? "", ...(Number.isFinite(at) && at > 0 ? { at } : {}) };
    });
}

/** Local branches not merged into `into`, each with its newest commit subject. Undefined on failure. */
export function unmergedBranches(folder: string, into: string, run: GitRunner = git): Array<{ branch: string; subject: string }> | undefined {
  const out = run(folder, ["for-each-ref", "--no-merged", into, `--format=%(refname:short)${SEP}%(subject)`, "refs/heads"]);
  if (out === undefined) return undefined;
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [branch, subject] = l.split(SEP);
      return { branch: branch!, subject: subject ?? "" };
    });
}

/** Does `sha` name a commit in this repo? Only meaningful once git is known to read the repo (a
 *  failed read and a missing commit look alike). */
export function hasCommit(folder: string, sha: string, run: GitRunner = git): boolean {
  return run(folder, ["cat-file", "-e", `${sha}^{commit}`]) !== undefined;
}

/** Is `ancestor` contained in `of`? Both must exist (see hasCommit). */
export function isAncestor(folder: string, ancestor: string, of: string, run: GitRunner = git): boolean {
  return run(folder, ["merge-base", "--is-ancestor", ancestor, of]) !== undefined;
}

/** One async read: ok with its stdout, or not ok with stderr ("timeout" when it was killed). */
export interface GitResult {
  ok: boolean;
  out: string;
  err?: string;
}

/** The async read boundary the producers take (tests pass a fake). */
export interface GitRead {
  git(folder: string, args: string[]): Promise<GitResult>;
  /** Optional fast path for immutable revision:path pairs. An omitted key still needs a normal Git read. */
  blobs?(folder: string, specs: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** `gh` runs in the folder, so it finds the repo from its remote. */
  gh(folder: string, args: string[]): Promise<GitResult>;
}

/** Failed HEAD resolution alone cannot distinguish an unborn branch from a broken read.
 * Require Git's machine-readable confirmation before omitting commit-dependent facts. */
export async function unbornBranch(g: (args: string[]) => Promise<GitResult>): Promise<string | undefined> {
  const status = await g(["status", "--porcelain=v2", "--branch", "--untracked-files=no"]);
  if (!status.ok) return undefined;
  const name = /^# branch\.oid \(initial\)\n# branch\.head (\S+)(?:\n|$)/.exec(status.out)?.[1];
  return name === "(detached)" || name === "(unknown)" ? undefined : name;
}

/** No terminal prompt (a missing credential fails at once), no optional index lock (a background
 *  `git status` must never make a working session's `git commit` fail on index.lock), no pager, no
 *  prompts from gh, no colour codes in the output. */
const READ_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GH_PAGER: "", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };

/** cat-file reports byte counts even for UTF-8. Reject incomplete or ambiguous
 *  framing as a unit. Missing objects still need the single-read error checks. */
function parseBlobs(text: string, specs: readonly string[], budget: number): Map<string, string> {
  if (text.includes("\uFFFD") || Buffer.byteLength(text) > budget) return new Map();
  const bytes = Buffer.from(text);
  const blobs = new Map<string, string>();
  const decoder = new TextDecoder();
  let pos = 0;
  for (const spec of specs) {
    const nl = bytes.indexOf(10, pos);
    if (nl < 0) return new Map();
    const header = bytes.toString("utf8", pos, nl);
    pos = nl + 1;
    if (header === spec + " missing") continue;
    const match = /^[0-9a-f]{40}(?:[0-9a-f]{24})? blob (\d+)$/.exec(header);
    if (!match) return new Map();
    const end = pos + Number(match[1]);
    if (end >= bytes.length || bytes[end] !== 10) return new Map();
    blobs.set(spec, decoder.decode(bytes.subarray(pos, end)));
    pos = end + 1;
  }
  return pos === bytes.length ? blobs : new Map();
}

async function gitBlobs(folder: string, specs: readonly string[], timeoutMs: number, budget: number): Promise<ReadonlyMap<string, string>> {
  // The scrubbed runner must not open a different store from git() under explicit Git routing.
  if (Object.keys(process.env).some(k => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG.*)$/.test(k))) return new Map();
  if (!specs.length || !specs.every(s => /^[0-9a-f]{40}(?:[0-9a-f]{24})?:[^\r\n\0]+$/.test(s))) return new Map();
  const stdin = Buffer.from(specs.join("\n") + "\n");
  if (stdin.length > budget) return new Map();
  const result = await runCommand(["git", "cat-file", "--batch"], {
    cwd: folder, stdin, env: { ...READ_ENV, GIT_NO_LAZY_FETCH: "1" }, timeoutMs, maxOutputChars: budget,
  });
  if (result.exit !== 0 || result.truncated || result.timedOut || result.stderr) return new Map();
  return parseBlobs(result.stdout, specs, budget);
}

export function createGitRead(o: { timeoutMs: number; batchBytes?: number; exec?: (cmd: string[], opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult> }): GitRead {
  const run = o.exec ?? defaultExec;
  const budget = o.batchBytes ?? 0;
  const result = (r: ExecResult): GitResult =>
    r.code === 0 ? { ok: true, out: r.out } : { ok: false, out: r.out, err: r.code === 124 ? "timeout" : r.err.trim() };
  return {
    git: async (folder, args) => result(await run(["git", "-C", folder, ...args], { timeoutMs: o.timeoutMs, env: READ_ENV })),
    ...(!o.exec && budget > 0 && Number.isSafeInteger(budget) ? {
      blobs: (folder: string, specs: readonly string[]) => gitBlobs(folder, specs, o.timeoutMs, budget),
    } : {}),
    gh: async (folder, args) => result(await run(["gh", ...args], { cwd: folder, timeoutMs: o.timeoutMs, env: READ_ENV })),
  };
}

/** Commits ahead in a `%(upstream:track,nobracket)` value ("ahead 3, behind 1" → 3; "" → 0). */
export function aheadOf(track: string): number {
  return Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
}

/** One entry of `git worktree list --porcelain`. */
export interface WorktreeEntry {
  path: string;
  head?: string;
  /** The short branch name; absent when detached. */
  branch?: string;
  /** git says it can be pruned (its folder is gone). */
  prunable: boolean;
  bare: boolean;
}

/** `git worktree list --porcelain` → its entries, in git's order: the main worktree first (git lists
 *  it first even when run from a linked one), then the linked ones. The one parser. */
export function parseWorktrees(porcelain: string): WorktreeEntry[] {
  return porcelain
    .split("\n\n")
    .map((b) => b.trim())
    .filter(Boolean)
    .flatMap((b) => {
      const path = /^worktree (.+)$/m.exec(b)?.[1];
      if (!path) return [];
      const head = /^HEAD (\w+)$/m.exec(b)?.[1];
      const branch = /^branch refs\/heads\/(.+)$/m.exec(b)?.[1];
      return [{ path, ...(head ? { head } : {}), ...(branch ? { branch } : {}), prunable: /^prunable\b/m.test(b), bare: /^bare$/m.test(b) }];
    });
}

/** A fresh launch observation. A linked checkout's HEAD belongs to its own
 * entry, while commit history belongs to the first (main) worktree. */
export function launchWorktreeFacts(folder: string): { mainWorktree: string; head?: string } | undefined {
  // An explicit Git routing override can make HEAD differ from the worktree
  // listing even when a listed path matches. Let the individual reads handle it.
  if (Object.keys(process.env).some(k => k.startsWith("GIT_") && !CHECKOUT_LIMITS.has(k) &&
      k !== "GIT_TERMINAL_PROMPT" && k !== "GIT_OPTIONAL_LOCKS" && k !== "GIT_PAGER")) return;
  if (unversionedFolder(folder)) return;
  const result = gitRun(folder, ["--no-pager", "worktree", "list", "--porcelain", "-z"]);
  const text = result.stdout;
  if (result.status !== 0 || !text.startsWith("worktree ") || !text.endsWith("\0\0") || /[\r\n]/.test(text)) return;
  const entries = parseWorktrees(text.replaceAll("\0", "\n"));
  const mainWorktree = entries[0]?.path;
  if (!mainWorktree) return;
  const resolved = realpathSync.native(folder);
  const matches = entries.filter(entry => entry.path === resolved);
  const checkout = matches.length === 1 ? matches[0] : undefined;
  const head = !checkout?.bare && !checkout?.prunable ? checkout?.head : undefined;
  return { mainWorktree, ...(head && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) && /[1-9a-f]/.test(head) ? { head } : {}) };
}

/** The handoff note is written FOR a reset, so it never counts as uncommitted work (ADR-0021). */
const HANDOFF_NOTE = "HANDOFF.md";

/** The uncommitted paths in `git status --porcelain --untracked-files=all` output (relative to the
 *  repo root; a rename counts as its new name) UNDER the folder, minus the folder's own HANDOFF.md —
 *  `prefix` is the folder inside its repo (`git rev-parse --show-prefix`). A sub-folder (a desk under
 *  /home/neo) is never charged with its parent repo's changes (ADR-0048). The one rule for
 *  "uncommitted work". */
export function uncommittedFrom(porcelain: string, prefix: string): string[] {
  const note = prefix + HANDOFF_NOTE;
  // With -z paths are literal. A rename or copy lists the destination first and then one
  // extra NUL-delimited source path, even if a path itself contains an arrow or newline.
  if (porcelain.includes("\0")) {
    const records = porcelain.split("\0");
    const paths: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const entry = records[i]!;
      if (entry.length <= 3) continue;
      const path = entry.slice(3);
      if (path.startsWith(prefix) && path !== note) paths.push(path);
      if (/[RC]/.test(entry.slice(0, 2))) i++;
    }
    return paths;
  }
  return porcelain
    .split("\n")
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3).replace(/^"|"$/g, "").split(" -> ").pop()!)
    .filter((p) => p.startsWith(prefix) && p !== note);
}
