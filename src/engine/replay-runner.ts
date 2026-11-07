// WCCA W4 T25 (spec §10.2, §11.3): the replay runner the daemon gives `/replay run|stop`. It runs `runBatch` in the
// background, one batch at a time, and each entry goes through `dispatchToProject` on the replay chat with the stripped
// deps of `replayToolDeps`. The run's end (its verdict, tokens from the journal, interventions, minutes) becomes the
// outcome. A run with no verdict is `unavailable`, never a pass (runBatch enforces that). Never throws.
import { REPLAY_CHAT } from "./chats";
import type { DispatchDeps, TodoEnd } from "./dispatch";
import { dispatchToProject } from "./dispatch";
import type { ReplayCfg } from "./efficiency-cfg";
import type { Ledger } from "./ledger";
import { runBatch, replayToolDeps, type ReplayBatch, type ReplayDeps, type ReplayEntry, type ReplayLedger, type ReplayOutcome } from "./replay";
import { totalTokens } from "./session-runner";
import type { ReplayCommandDeps } from "./commands";

const MINUTE_MS = 60_000;

export interface ReplayRunnerDeps {
  ledger: ReplayLedger & Pick<Ledger, "orderTokens">;
  /** The deps of the operator path, read per entry (so a config reload applies); stripped by `replayToolDeps`. */
  dispatchDeps: () => DispatchDeps;
  cfg: () => ReplayCfg;
  harness: () => { sha: string; cfgHash: string };
  now: () => number;
  heldByReserve: () => boolean;
  /** The pause between two checks of a hold (the scheduler tick). */
  holdPollMs: () => number;
  /** One line to the operator when a batch ends. */
  announce: (line: string) => void;
  /** Contained fault report. */
  report: (component: string, e: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: the dispatch entry point. */
  dispatch?: typeof dispatchToProject;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function summaryLine(b: ReplayBatch): string {
  const c = b.counts;
  const n = c.done + c.failed + c.skipped + c.unavailable + c.queued + c.running;
  return `Replay ${b.cohort} (batch ${b.batch}): ${n} entries — done ${c.done}, unavailable ${c.unavailable}, failed ${c.failed}, skipped ${c.skipped}${b.stopped ? " (stopped)" : ""}. /replay report ${b.cohort} ${b.batch} compares them.`;
}

/** One entry as a run through dispatch. */
export function replayDispatcher(d: ReplayRunnerDeps): ReplayDeps["dispatch"] {
  const dispatch = d.dispatch ?? dispatchToProject;
  return async (entry: ReplayEntry, run: { runId: number; batch: string }): Promise<ReplayOutcome> => {
    const startedAt = d.now();
    let interventions = 0;
    const sink = { intervention: () => void interventions++, reply: () => {}, report: () => {} };
    const deps = replayToolDeps(d.dispatchDeps(), sink);
    let launched = false;
    let ended!: (e: TodoEnd) => void;
    const done = new Promise<TodoEnd>((r) => (ended = r));
    let refused: string | undefined;
    const said = await dispatch(entry.project, entry.brief, deps, REPLAY_CHAT, {
      workClass: "background",
      root: deps.workRoot,
      size: entry.size,
      workKind: entry.workKind,
      acceptance: entry.acceptance,
      replay: { batch: run.batch, todoId: entry.todoId, baseSha: entry.baseSha, policyHash: entry.policyHash, verifyMode: entry.verifyMode, worktreeRoot: d.cfg().worktreeRoot, runId: run.runId },
      hooks: {
        quietStart: true,
        onLaunched: (_id, mode) => { launched = mode === "run"; },
        onRefused: (reason) => { refused = reason; },
        onEnd: (e) => ended(e),
      },
    });
    if (!launched) return { state: "failed", detail: refused ? `not started: ${refused}` : said };
    const end = await done;
    const minutes = Math.max(0, (d.now() - startedAt) / MINUTE_MS);
    const tokens = totalTokens(d.ledger.orderTokens(end.orderId));
    const base = { orderId: end.orderId, interventions, minutes, tokens };
    if (end.continuation) return { state: "unavailable", ...base, detail: "the run was handed off, not finished" };
    if (!end.verdict) return { state: "done", ...base, detail: end.failure };
    return { state: "done", ...base, verdict: end.verdict.verdict };
  };
}

/** `{ enabled, run, stop }` for the commands. One batch runs at a time. */
export function createReplayRunner(d: ReplayRunnerDeps): ReplayCommandDeps {
  let running = false;
  let stopping = false;
  return {
    enabled: () => d.cfg().enabled,
    run(cohort, label) {
      if (!d.cfg().enabled) return { refused: "replay is off (set replay.enabled)" };
      if (running) return { refused: "another replay batch is running" };
      if (d.ledger.replayEntries(cohort).filter((e) => label === undefined || e.label === label).length === 0) {
        return { refused: `no entries in cohort "${cohort}"${label ? ` with label ${label}` : ""}` };
      }
      running = true;
      stopping = false;
      const started = d.now();
      const batch = `${cohort}-${started.toString(36)}`;
      // runBatch names the batch from its first clock read: hand it the instant the answer above was named from.
      let firstRead = true;
      const now = (): number => (firstRead ? ((firstRead = false), started) : d.now());
      void runBatch(cohort, {
        ledger: d.ledger,
        dispatch: replayDispatcher(d),
        cfg: d.cfg,
        harness: d.harness,
        now,
        stopRequested: () => stopping,
        heldByReserve: d.heldByReserve,
        sleep: d.sleep ?? defaultSleep,
        holdPollMs: d.holdPollMs(),
      }, label === undefined ? {} : { label })
        .then((b) => d.announce(b.refused ? `Replay ${cohort} refused: ${b.refused}.` : summaryLine(b)))
        .catch((e) => d.report("replay.batch", e))
        .finally(() => { running = false; });
      return { batch };
    },
    stop() {
      if (!running) return false;
      stopping = true;
      return true;
    },
  };
}
