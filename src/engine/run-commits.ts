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
import { repoOf } from "./plan-execute";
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
    return parseCommitLog(r.out)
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
}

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

export interface RunCommitsRecorder {
  /** Record the commits made since the last mark (the first mark starts at the run's start HEAD). Fire and forget. */
  mark(cause?: RunCommitsCause): void;
}

export interface RunCommitsRun { orderId: string; folder: string; todoId?: number }

/** Created at the run's start. Everything inside is contained: a fault is reported, never thrown. */
export function createRunCommitsRecorder(
  ledger: Pick<Ledger, "recordRunCommits" | "recordEvent" | "todoById">,
  env: RunCommitsEnv,
  run: RunCommitsRun,
): RunCommitsRecorder {
  const ctx = { orderId: run.orderId, folder: run.folder };
  const unreadable = (reason: string): void =>
    faults.guard("runCommits.event", () => ledger.recordEvent("run_commits_unreadable", { orderId: run.orderId, folder: run.folder, data: { reason } }), ctx);
  if (!env.cfg.enabled) return { mark: () => {} };

  const state = faults.guard("runCommits.start", () => ({
    last: headOf(run.folder), main: repoOf(run.folder).main, since: env.now() - env.cfg.clockSkewMs,
  }), ctx);
  if (!state) return { mark: () => {} };
  let { last, since } = state;
  if (!last) unreadable("no start commit");

  return {
    mark(cause) {
      faults.contain("runCommits.mark", async () => {
        if (!last) return;
        const end = headOf(run.folder);
        if (!end) return unreadable("no end commit");
        if (end === last) return;
        const [start, from] = [last, since];
        last = end; // before the await: a second mark never reads the same range
        since = env.now() - env.cfg.clockSkewMs;
        const commits = await ownCommits(env.read, state.main, { start, end, since: from });
        if (!commits) return unreadable("git read failed");
        if (commits.length === 0) return;
        const todo = run.todoId === undefined ? undefined : faults.guard("runCommits.todo", () => ledger.todoById(run.todoId!), ctx);
        const verdicts = env.trailerMode === "off" ? undefined : checkTrailers(
          commits,
          trailerSetFor({ orderId: run.orderId, ...(cause ? { threadId: cause.threadId } : {}), ...(run.todoId !== undefined ? { todoId: run.todoId } : {}), ...(todo?.planId !== undefined ? { planId: todo.planId } : {}) }),
        );
        const at = env.now();
        recordRunCommits(ledger, commits.map((c): NewRunCommit => ({
          folder: state.main, sha: c.sha, orderId: run.orderId,
          ...(run.todoId !== undefined ? { todoId: run.todoId } : {}),
          ...(cause ? { threadId: cause.threadId, msgId: cause.msgId } : {}),
          committedAt: c.at, trailers: c.trailers,
          ...(verdicts ? { trailersOk: !verdicts.missing.includes(c.sha) } : {}),
          at,
        })));
      }, ctx);
    },
  };
}
