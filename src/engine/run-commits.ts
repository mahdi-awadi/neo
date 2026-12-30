/**
 * Run commits (ADR-0099, spec §8.1): the engine's own link from a commit to the order that made it. At a dispatch
 * run's end and at each operator-session turn end, the commits made since the last mark go to the ledger's
 * `run_commits` table, under the repository's MAIN folder (a side lane's worktree is temporary).
 *
 * Always on (`history.runCommits.enabled`), and never in the way of a run: the git read is async and bounded, the
 * whole step runs contained (ADR-0010), and a read that fails or a start that is not a commit records nothing and
 * writes one `run_commits_unreadable` event. Git is read through `GitRead` (ADR-0084's bounded runner) and the one
 * commit-log format `parseCommitLog` reads; the trailer check is `checkTrailers` (T9).
 */
import { faults } from "./fault";
import { createGitRead, headOf, type GitRead } from "./git-read";
import { engineTimeouts } from "./limits";
import { COMMIT_LOG_FORMAT, parseCommitLog } from "./history/repo-parse";
import { RUN_COMMITS_DEFAULTS, TRAILERS_DEFAULTS, type HistoryCfg, type RunCommitsCfg } from "./history/defaults";
import { mainWorktreeOf } from "./plan-execute";
import type { Ledger, NewRunCommit } from "./ledger";
import { checkTrailers, trailerModeFor, trailerSetFor, type TrailerMode, type TrailerValues } from "./trailers";

/** One non-merge commit of a run. `at` is the committer time, ms. */
export interface OwnCommit { sha: string; at: number; trailers: TrailerValues }

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The non-merge commits in `start..end` whose committer time is at or after `since` (older branches merged in are
 * left out). `notPushed` also leaves out commits a remote branch holds. Undefined when git cannot say; never throws.
 * Both ends must be full shas (never a name git could read as an option).
 */
export async function ownCommits(
  read: GitRead,
  folder: string,
  range: { start: string; end: string; since: number; notPushed?: boolean },
): Promise<OwnCommit[] | undefined> {
  if (!FULL_SHA.test(range.start) || !FULL_SHA.test(range.end)) return undefined;
  try {
    const r = await read.git(folder, [
      "log", "--no-merges", "--name-only", `--format=${COMMIT_LOG_FORMAT}`,
      `${range.start}..${range.end}`, ...(range.notPushed ? ["--not", "--remotes"] : []),
    ]);
    if (!r.ok) return undefined;
    const parsed = parseCommitLog(r.out);
    // The shared parser is deliberately tolerant for feeds. Provenance needs complete records.
    const records = r.out.split("\x1e");
    if (records[0]?.trim() || records.slice(1).some(record => record.trim() === "") || parsed.length !== records.length - 1) {
      if (r.out.trim() !== "") return undefined;
    }
    return parsed
      .map((c) => ({ sha: c.sha, at: c.at * 1000, trailers: c.trailers }))
      .filter((c) => c.at >= range.since);
  } catch {
    return undefined;
  }
}

/** Write the rows (INSERT OR IGNORE: a commit already recorded under this order stays as it was). */
export function recordRunCommits(ledger: Pick<Ledger, "recordRunCommits">, rows: NewRunCommit[]): number {
  return ledger.recordRunCommits(rows);
}

/** What recording needs from the config: the switch, the clock-skew tolerance and the project's trailer mode. */
export interface RunCommitsEnv {
  read: GitRead;
  cfg: RunCommitsCfg;
  trailerMode: TrailerMode;
  now: () => number;
  /** Complete private source authority; absent preserves canonical host reads. */
  source?: RunCommitsSource;
}

export type Awaitable<T> = T | Promise<T>;
export interface RunCommitsSource {
  read: GitRead;
  head(folder: string): Awaitable<string | undefined>;
  repoKey(folder: string): Awaitable<string>;
  isCurrent(): boolean;
}
export type RunCommitsLedger = Omit<Pick<Ledger, "recordRunCommits" | "recordEvent" | "todoById">, "recordRunCommits"> & {
  recordRunCommits(rows: NewRunCommit[]): Awaitable<number>;
};

/** The env for a project from the `history` config section; absent → the documented defaults (on, trailers off). */
export function runCommitsEnv(history: HistoryCfg | undefined, project: string, read?: GitRead, now: () => number = Date.now): RunCommitsEnv {
  const trailers = history?.trailers ?? TRAILERS_DEFAULTS;
  return {
    read: read ?? createGitRead({ timeoutMs: engineTimeouts().gitReadMs }),
    cfg: history?.runCommits ?? RUN_COMMITS_DEFAULTS,
    trailerMode: trailerModeFor(trailers, project),
    now,
  };
}

/** The turn that made the commits (the run's cause at that point). */
export interface RunCommitsCause { threadId: number; msgId: number }

import type { HeadObservation } from "./run-heads";

export interface RunCommitsRecorder {
  /** Record commits since the last mark. Safe to ignore; finalization should await mark/drain. */
  mark(cause?: RunCommitsCause, observed?: HeadObservation): Promise<void>;
  /** Wait for every observation and ledger append already accepted. Repeated calls are safe. */
  drain(): Promise<void>;
  /** Cancel pending observations, then settle them before retiring their source. */
  dispose(): Promise<void>;
}

export interface RunCommitsRun { orderId: string; folder: string; todoId?: number; observed?: HeadObservation }

/** Created at the run's start. Everything inside is contained: a fault is reported, never thrown. */
export function createRunCommitsRecorder(
  ledger: RunCommitsLedger,
  env: RunCommitsEnv,
  run: RunCommitsRun,
): RunCommitsRecorder {
  const ctx = { orderId: run.orderId, folder: run.folder };
  const unreadable = (reason: string): void =>
    faults.guard("runCommits.event", () => ledger.recordEvent("run_commits_unreadable", { orderId: run.orderId, folder: run.folder, data: { reason } }), ctx);
  const noop: RunCommitsRecorder = { mark: async () => {}, drain: async () => {}, dispose: async () => {} };
  if (!env.cfg.enabled) return noop;
  const source: RunCommitsSource = env.source ?? {
    read: env.read, head: folder => headOf(folder), repoKey: folder => mainWorktreeOf(folder), isCurrent: () => true,
  };
  if (!source || !source.read || typeof source.read.git !== "function" || typeof source.head !== "function" || typeof source.repoKey !== "function" || typeof source.isCurrent !== "function") {
    unreadable("incomplete source authority"); return noop;
  }
  let disposed = false;
  const current = (): boolean => {
    if (disposed) return false;
    try { return source.isCurrent(); }
    catch (error) { faults.report("runCommits.authority", error, ctx); return false; }
  };
  const observe = <T>(fn: () => Awaitable<T>): Promise<T | undefined> => {
    try {
      if (!current()) return Promise.resolve(undefined);
      return Promise.resolve(fn()).then(value => current() ? value : undefined).catch(error => { if (current()) faults.report("runCommits.source", error, ctx); return undefined; });
    } catch (error) { faults.report("runCommits.source", error, ctx); return Promise.resolve(undefined); }
  };
  // Invoke before returning: canonical HEAD is still captured at creation, not a microtask later.
  // A sealed workspace always supplies its own authority. A shared observation is
  // the freshly read SHA, never the earlier base that the ledger may retain.
  const capture = (sample?: HeadObservation) => observe(() =>
    !env.source && sample?.folder === run.folder ? sample.sha : source.head(run.folder));
  const startHead = capture(run.observed);
  const repoKey = observe(() => !env.source && run.observed?.folder === run.folder && run.observed.mainWorktree
    ? run.observed.mainWorktree : source.repoKey(run.folder));
  let since = env.now() - env.cfg.clockSkewMs;
  let last = startHead;
  let pending = Promise.all([startHead, repoKey]).then(([head]) => {
    if (current() && !head) unreadable("no start commit");
  }).catch(error => { if (current()) faults.report("runCommits.start", error, ctx); });
  async function drain(): Promise<void> {
    let tail: Promise<void>;
    do { tail = pending; await tail; } while (tail !== pending);
  }
  return {
    mark(cause, observed) {
      if (!current()) return Promise.resolve();
      const endHead = capture(observed);
      const start = last, from = since;
      last = endHead;
      since = env.now() - env.cfg.clockSkewMs;
      pending = pending.then(async () => {
        const [startSha, end, main] = await Promise.all([start, endHead, repoKey]);
        if (!current() || !startSha) return;
        if (!end || !main) return unreadable("no end commit or repository identity");
        if (end === startSha) return;
        // Canonical side-lanes may retire immediately after fire-and-forget mark().
        // Their objects live in the main repository; private source authority stays exact.
        const commits = await ownCommits(source.read, env.source === undefined ? main : run.folder, { start: startSha, end, since: from });
        if (!current()) return;
        if (!commits) return unreadable("git read failed");
        if (commits.length === 0) return;
        const todo = run.todoId === undefined ? undefined : faults.guard("runCommits.todo", () => ledger.todoById(run.todoId!), ctx);
        const verdicts = env.trailerMode === "off" ? undefined : checkTrailers(
          commits,
          trailerSetFor({ orderId: run.orderId, ...(cause ? { threadId: cause.threadId } : {}), ...(run.todoId !== undefined ? { todoId: run.todoId } : {}), ...(todo?.planId !== undefined ? { planId: todo.planId } : {}) }),
        );
        const at = env.now();
        if (!current()) return;
        await ledger.recordRunCommits(commits.map((c): NewRunCommit => ({
          folder: main, sha: c.sha, orderId: run.orderId,
          ...(run.todoId !== undefined ? { todoId: run.todoId } : {}),
          ...(cause ? { threadId: cause.threadId, msgId: cause.msgId } : {}),
          committedAt: c.at, trailers: c.trailers,
          ...(verdicts ? { trailersOk: !verdicts.missing.includes(c.sha) } : {}), at,
        })));
      }).catch(error => { if (current()) faults.report("runCommits.mark", error, ctx); });
      return pending;
    },
    drain,
    async dispose() { disposed = true; await drain(); },
  };
}
