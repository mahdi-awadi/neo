// WCCA W4 T25 (spec §10.2, §11.3): the replay runner the daemon gives `/replay run|stop`. It runs `runBatch` in the
// background, one batch at a time, and each entry goes through `dispatchToProject` on the replay chat with the stripped
// deps of `replayToolDeps`. The run's end (its verdict, tokens from the journal, interventions, minutes) becomes the
// outcome. A run with no verdict is `unavailable`, never a pass (runBatch enforces that). Never throws.
// ADR-0114 T10 (spec §8): a golden cohort goes through the same `runBatch`. Each run gets its own sealed clone at the
// base, dispatches there with `replay.sealed` (history clamped to the base time, no codebase-memory), is graded by
// `gradeRun`, the grade is written with `gradeReplayRun`, and the clone is removed in `finally`.
import { join } from "node:path";
import { goldenReceipt, gradingContract } from "./golden-receipt";
import { replayUsage } from "./replay-usage";
import { REPLAY_CHAT } from "./chats";
import { awaitHandoff } from "./context-policy";
import type { DispatchDeps, TodoEnd } from "./dispatch";
import { dispatchToProject } from "./dispatch";
import type { ReplayCfg } from "./efficiency-cfg";
import type { Ledger, ReplayEntry as ReplayRow } from "./ledger";
import { git, type GitRunner } from "./git-read";
import { goldenFromRow, type GoldenEntry } from "./golden";
import { gradeRun, type GoldenGrade, type GradeDeps } from "./golden-grade";
import { REPLAY_LABELS, runBatch, replayToolDeps, type ReplayBatch, type ReplayDeps, type ReplayEntry, type ReplayLedger, type ReplayOutcome } from "./replay";
import { createSealedClone, removeSealedClone } from "./sealed-clone";
import type { VerifyMode } from "./verify-cfg";
import { totalTokens } from "./session-runner";
import type { ReplayCommandDeps } from "./commands";
import { CLAUDE_CODE_HARNESS } from "./claude-code-harness";
import { HERMES_HARNESS } from "./efficiency-cfg";

const MINUTE_MS = 60_000;

/** What a golden cohort run needs beyond a recorded one (the daemon wires it; absent = golden runs are refused). */
export interface GoldenRunnerDeps {
  /** The project's current verify mode (spec §8). */
  verifyMode(project: string): VerifyMode;
  /** Roots denied to the worker besides the live project folder (its auto-memory folder). */
  fence?(e: GoldenEntry): string[];
  /** The grader's seams for one entry (frozen base policy, overlay root, exec). */
  gradeDeps(e: GoldenEntry): GradeDeps;
  /** Test seams. */
  grade?: (e: GoldenEntry, clonePath: string, d: GradeDeps) => Promise<GoldenGrade>;
  clone?: typeof createSealedClone;
  git?: GitRunner;
}

export interface ReplayRunnerDeps {
  ledger: ReplayLedger & Pick<Ledger, "orderTokens"> & Partial<Pick<Ledger, "goldenEntries" | "gradeReplayRun" | "orderFacts">>;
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
  golden?: GoldenRunnerDeps;
  /** A named candidate harness (`replay.candidates.<name>`, built with `applyCandidate`): its dispatch deps and its
   *  harness (the patched `harness_cfg`). Absent = a run with a candidate is refused. */
  forCandidate?: (name: string) => CandidateHarness | { error: string };
  /** The plain Claude Code baseline (ADR-0116), selected by the reserved candidate `claude-code`; golden cohorts only.
   *  Absent = such a run is refused. */
  claudeCode?: BaselineHarness;
  /** The Hermes Agent race harness (ADR-0123), selected by the reserved candidate `hermes`; golden cohorts only.
   *  Absent = such a run is refused. */
  hermes?: BaselineHarness;
}

/** A candidate harness: its dispatch deps, its harness key parts and, for a skill trial (ADR-0119), the files it places
 *  in each sealed clone before the run (an error = the run is not started). */
export interface CandidateHarness {
  dispatchDeps: () => DispatchDeps;
  harness: () => { sha: string; cfgHash: string };
  prepareClone?: (clonePath: string) => string | undefined;
}

/** A harness that is not Neo: it runs one golden entry in the runner's sealed clone and says how it ended. The runner
 *  makes the clone, grades with `gradeRun` and removes the clone, exactly as for a Neo run. */
export interface BaselineHarness {
  harness(): { sha: string; cfgHash: string } | { error: string };
  run(e: GoldenEntry, clone: { path: string; branch: string; fence: string[] }, run: { runId: number; batch: string }): Promise<ReplayOutcome>;
}

/** `run`'s options (T5 seams): only these todos, each `repeat` times, `allowNext` asked before each run, a candidate. */
export interface ReplayRunOpts {
  only?: number[];
  repeat?: number;
  allowNext?: () => { ok: boolean; reason: string };
  candidate?: string;
}
export interface ReplayRunner extends ReplayCommandDeps {
  run(cohort: string, label?: string, opts?: ReplayRunOpts): { batch: string } | { refused: string };
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function summaryLine(b: ReplayBatch): string {
  const c = b.counts;
  const n = c.done + c.failed + c.skipped + c.unavailable + c.queued + c.running;
  return `Replay ${b.cohort} (batch ${b.batch}): ${n} entries — done ${c.done}, unavailable ${c.unavailable}, failed ${c.failed}, skipped ${c.skipped}${b.stopped ? " (stopped)" : ""}. /replay report ${b.cohort} ${b.batch} compares them.`;
}

interface Launch {
  dispatchDeps: () => DispatchDeps;
  verifyMode: VerifyMode;
  sealed?: { path: string; branch: string; fence: string[] };
  historyUntil?: number;
}

/** One run through dispatch on the replay chat; its end becomes the outcome. */
async function launch(d: ReplayRunnerDeps, entry: ReplayEntry, run: { runId: number; batch: string }, l: Launch): Promise<ReplayOutcome> {
  const dispatch = d.dispatch ?? dispatchToProject;
  const startedAt = d.now();
  let interventions = 0;
  const sink = { intervention: () => void interventions++, reply: () => {}, report: () => {} };
  const deps = replayToolDeps(l.dispatchDeps(), sink, l.sealed ? { historyUntil: l.historyUntil ?? 0, noCodebaseMemory: true } : {});
  let launched: string | undefined;
  const usage = replayUsage(run.runId);
  let ended!: (e: TodoEnd) => void;
  const done = new Promise<TodoEnd>((r) => (ended = r));
  let refused: string | undefined;
  let said: string;
  try {
    said = await usage.scope(() => dispatch(entry.project, entry.brief, deps, REPLAY_CHAT, {
      workClass: "background",
      root: deps.workRoot,
      size: entry.size,
      workKind: entry.workKind,
      acceptance: entry.acceptance,
      replay: {
        batch: run.batch, todoId: entry.todoId, baseSha: entry.baseSha, policyHash: entry.policyHash, verifyMode: l.verifyMode, worktreeRoot: d.cfg().worktreeRoot, runId: run.runId,
        ...(l.sealed ? { sealed: l.sealed } : {}),
      },
      hooks: {
        quietStart: true,
        onLaunched: (id, mode) => { if (mode === "run") launched = id; },
        onRefused: (reason) => { refused = reason; },
        onEnd: (e) => ended(e),
      },
    }));
  } catch (error) {
    return {
      state: "failed", ...(launched ? { orderId: launched } : {}),
      usageReceipt: JSON.stringify(usage.receipt(launched)),
      interventions, minutes: Math.max(0, (d.now() - startedAt) / MINUTE_MS),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!launched) return {
    state: "failed", usageReceipt: JSON.stringify(usage.receipt()),
    detail: refused ? `not started: ${refused}` : said,
  };
  const end = await done;
  const usageReceipt = usage.receipt(end.orderId);
  if (l.sealed && deps.contextPolicy) {
    // Dispatch sends its result before a tracked post-turn handoff ends. Keep the sealed clone
    // and capture its final bookings before freezing the receipt.
    if (await awaitHandoff(entry.folder) === "timed-out") {
      usageReceipt.tokenGaps.push("post-turn handoff did not settle");
      usageReceipt.costGaps.push("post-turn handoff did not settle");
    } else {
      Object.assign(usageReceipt, usage.receipt(end.orderId));
    }
  }
  if (l.verifyMode === "observe" && deps.verify) {
    // Observe verification can launch after dispatch delivers onEnd. A later journal read still
    // includes its linked bookings, but completion cannot be claimed at this boundary.
    usageReceipt.tokenGaps.push("observe verification can outlast the replay end");
    usageReceipt.costGaps.push("observe verification can outlast the replay end");
  }
  const minutes = Math.max(0, (d.now() - startedAt) / MINUTE_MS);
  const tokens = totalTokens(d.ledger.orderTokens(end.orderId));
  const base = { orderId: end.orderId, interventions, minutes, tokens, usageReceipt: JSON.stringify(usageReceipt) };
  if (end.orderId !== launched) return { state: "unavailable", ...base, detail: "the run ended under a different order" };
  if (end.continuation) return { state: "unavailable", ...base, detail: "the run was handed off, not finished" };
  if (end.stopped || (!end.ok && end.verdict?.verdict === "ready")) return { state: "unavailable", ...base, detail: end.failure ?? "the worker did not finish" };
  if (!end.verdict) return { state: "done", ...base, detail: end.failure };
  return { state: "done", ...base, verdict: end.verdict.verdict };
}

/** One entry as a run through dispatch. */
export function replayDispatcher(d: ReplayRunnerDeps, dispatchDeps: () => DispatchDeps = d.dispatchDeps): ReplayDeps["dispatch"] {
  return (entry, run) => launch(d, entry, run, { dispatchDeps, verifyMode: entry.verifyMode });
}

/** One golden entry as a run (spec §8): sealed clone → dispatch with `replay.sealed` → grade → `gradeReplayRun`, the
 *  clone removed in `finally`. A clone that cannot be made is `failed` "not started" with no tokens and no grade. */
export function goldenDispatcher(d: ReplayRunnerDeps, g: GoldenRunnerDeps, entries: ReadonlyMap<number, GoldenEntry>, dispatchDeps: () => DispatchDeps = d.dispatchDeps, baseline?: BaselineHarness, prepareClone?: CandidateHarness["prepareClone"]): ReplayDeps["dispatch"] {
  return async (stub, run) => {
    const e = entries.get(stub.todoId);
    if (!e) return { state: "skipped", detail: "the stored golden entry is unreadable" };
    const root = join(d.cfg().worktreeRoot, "golden");
    const made = (g.clone ?? createSealedClone)(e.folder, e.baseSha, root, `${e.overlay.key}-r${run.runId}`);
    if ("error" in made) return { state: "failed", detail: `not started: ${made.error}` };
    try {
      const unprepared = prepareClone?.(made.path);
      if (unprepared) return { state: "failed", detail: `not started: ${unprepared}` };
      // History only up to the base commit: its committer time (ms); unreadable = no history (fail closed).
      const ct = Number((g.git ?? git)(made.path, ["show", "-s", "--format=%ct", e.baseSha])?.trim());
      const historyUntil = Number.isFinite(ct) && ct > 0 ? ct * 1000 : 0;
      const fence = [...new Set([e.folder, ...(g.fence?.(e) ?? [])])];
      const verifyMode = g.verifyMode(e.project);
      const dGrade = g.gradeDeps(e);
      const contract = gradingContract(e, dGrade, verifyMode);
      const o = baseline
        ? await baseline.run(e, { path: made.path, branch: made.branch, fence }, run)
        : await launch(d, { ...stub, project: e.project, brief: e.brief, size: e.size, workKind: e.workKind, baseSha: e.baseSha, policyHash: e.policyHash, acceptance: [] }, run, {
          dispatchDeps, verifyMode, sealed: { path: made.path, branch: made.branch, fence }, historyUntil,
        });
      if (o.state === "failed" || o.state === "skipped") return o;
      let grade: GoldenGrade;
      let receipt: string | undefined;
      try {
        const resultHead = (g.git ?? git)(made.path, ["rev-parse", "--verify", `refs/heads/${made.branch}^{commit}`])?.trim();
        grade = dGrade.policy && !contract
          ? { grade: "unavailable", tests: "unavailable", checks: [], uncommitted: 0, detail: "frozen grading contract does not match" }
          : await (g.grade ?? gradeRun)(e, made.path, dGrade);
        const after = (g.git ?? git)(made.path, ["rev-parse", "--verify", `refs/heads/${made.branch}^{commit}`])?.trim();
        const orderHead = o.orderId && d.ledger.orderFacts?.(o.orderId).headSha;
        if (contract && contract === gradingContract(e, dGrade, verifyMode) &&
          resultHead && resultHead === after && (!o.orderId || !orderHead || resultHead === orderHead)) {
          // A passing Neo order must independently bind its verified HEAD. A failed
          // sealed run can attest the grader's stable checkout even with no ready verdict.
          if (grade.grade !== "pass" || !o.orderId || orderHead === resultHead) {
            receipt = goldenReceipt(e, run.runId, resultHead, grade, JSON.stringify(grade), dGrade, contract);
          }
        }
      } catch (err) {
        grade = { grade: "unavailable", tests: "unavailable", checks: [], uncommitted: 0, detail: `grading failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      try {
        d.ledger.gradeReplayRun!(run.runId, grade.grade, JSON.stringify(grade), receipt);
      } catch (err) {
        d.report("replay.grade", err);
      }
      return o;
    } finally {
      removeSealedClone(root, made.path);
    }
  };
}

/** A golden row in the shape `runBatch` reads (its todo, a replay label and a readable stand-in record); the real
 *  entry is looked up by todo in `goldenDispatcher`. An unreadable golden row stays unreadable (runBatch skips it). */
const STAND_IN = { verdict: "ready", tokens: 0, tokensSource: "journal", interventions: 0, minutes: 0, orderIds: [] };
function batchRow(r: ReplayRow, readable: boolean): ReplayRow {
  return { ...r, label: (REPLAY_LABELS as readonly string[]).includes(r.label) ? r.label : "other", recorded: readable ? STAND_IN : null };
}

/** `{ enabled, run, stop }` for the commands. One batch runs at a time. */
export function createReplayRunner(d: ReplayRunnerDeps): ReplayRunner {
  let running = false;
  let stopping = false;
  return {
    enabled: () => d.cfg().enabled,
    run(cohort, label, opts = {}) {
      if (!d.cfg().enabled) return { refused: "replay is off (set replay.enabled)" };
      if (running) return { refused: "another replay batch is running" };
      let dispatchDeps = d.dispatchDeps;
      let harness = d.harness;
      let baseline: BaselineHarness | undefined;
      let prepareClone: CandidateHarness["prepareClone"];
      const reserved: Record<string, { what: string; h: BaselineHarness | undefined }> = {
        [CLAUDE_CODE_HARNESS]: { what: "the plain Claude Code baseline", h: d.claudeCode },
        [HERMES_HARNESS]: { what: "the Hermes Agent race harness", h: d.hermes },
      };
      const named = opts.candidate !== undefined && Object.prototype.hasOwnProperty.call(reserved, opts.candidate) ? opts.candidate : undefined;
      if (named !== undefined) {
        // A baseline (ADR-0116, ADR-0123): a reserved name; a config candidate may not take it.
        const r = reserved[named]!;
        if (Object.prototype.hasOwnProperty.call(d.cfg().candidates, named)) return { refused: `replay.candidates.${named} uses the reserved name of ${r.what}; rename it` };
        if (!r.h) return { refused: `the ${named} harness is not available` };
        const h = r.h.harness();
        if ("error" in h) return { refused: `${named}: ${h.error}` };
        baseline = r.h;
        harness = () => h;
      } else if (opts.candidate !== undefined) {
        // Never run a named candidate under the live harness: unknown or unwired = refused.
        if (!d.forCandidate) return { refused: "candidate harnesses are not available" };
        const c = d.forCandidate(opts.candidate);
        if ("error" in c) return { refused: `candidate ${opts.candidate}: ${c.error}` };
        ({ dispatchDeps, harness, prepareClone } = c);
      }
      const pick = (r: ReplayRow): boolean => (label === undefined || r.label === label) && (opts.only === undefined || opts.only.includes(r.todoId));
      const golden = (d.ledger.goldenEntries?.(cohort) ?? []).filter(pick);
      let ledger: ReplayDeps["ledger"] = d.ledger;
      let dispatch: ReplayDeps["dispatch"];
      // The golden rows are picked here (their label is the work kind, which runBatch's label filter does not see).
      let batchLabel = label;
      if (golden.length > 0) {
        batchLabel = undefined;
        if (!d.cfg().golden.enabled) return { refused: "golden runs are off (set replay.golden.enabled)" };
        if (!d.golden || !d.ledger.gradeReplayRun) return { refused: "golden runs are not available (no grader)" };
        const entries = new Map<number, GoldenEntry>();
        for (const r of golden) {
          const e = goldenFromRow(r);
          if (e) entries.set(r.todoId, e);
        }
        const rows = golden.map((r) => batchRow(r, entries.has(r.todoId)));
        const labels = new Map(golden.map((r) => [r.todoId, r.label]));
        const real = d.ledger;
        // runBatch reads recorded rows: this view hands it the golden rows, and the run row keeps the entry's own label.
        ledger = new Proxy(real, {
          get(t, k) {
            if (k === "replayEntries") return () => rows;
            if (k === "startReplayRun") return (s: Parameters<ReplayLedger["startReplayRun"]>[0]) => t.startReplayRun({ ...s, label: labels.get(s.todoId) ?? s.label });
            const v = Reflect.get(t, k) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        });
        dispatch = goldenDispatcher(d, d.golden, entries, dispatchDeps, baseline, prepareClone);
      } else {
        if (baseline) return { refused: `the ${opts.candidate} harness runs golden cohorts only` };
        if (prepareClone) return { refused: `candidate ${opts.candidate} runs golden cohorts only` };
        if (d.ledger.replayEntries(cohort).filter(pick).length === 0) {
          return { refused: `no entries in cohort "${cohort}"${label ? ` with label ${label}` : ""}` };
        }
        dispatch = replayDispatcher(d, dispatchDeps);
      }
      running = true;
      stopping = false;
      const started = d.now();
      const batch = `${cohort}-${started.toString(36)}`;
      // runBatch names the batch from its first clock read: hand it the instant the answer above was named from.
      let firstRead = true;
      const now = (): number => (firstRead ? ((firstRead = false), started) : d.now());
      void runBatch(cohort, {
        ledger,
        dispatch,
        cfg: d.cfg,
        harness,
        now,
        stopRequested: () => stopping,
        heldByReserve: d.heldByReserve,
        sleep: d.sleep ?? defaultSleep,
        holdPollMs: d.holdPollMs(),
        ...(opts.allowNext ? { allowNext: opts.allowNext } : {}),
      }, {
        ...(batchLabel === undefined ? {} : { label: batchLabel }),
        ...(opts.only === undefined ? {} : { only: opts.only }),
        ...(opts.repeat === undefined ? {} : { repeat: opts.repeat }),
      })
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
