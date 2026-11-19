/**
 * The nightly golden replay (ADR-0114 T12; spec 2026-11-12-p1-golden-set-design.md §9).
 *
 * The `golden-replay` built-in gate, in order: (1) `replay.enabled` and `replay.golden.enabled`; (2) pace: with
 * `paceSource: "pace"` the P0 `PaceSignal` (ADR-0113) when it is wired, else a hold; with `paceSource: "guard"` the
 * window guard and the API cooldown; (3) budget: the replay spend of the last 24 h and 7 d under `nightTokens` and
 * `weekTokens`, both above 0; (4) `pickRotation`: the `entriesPerNight` entries with the fewest graded runs under the
 * harness the batch runs under, then the oldest last run, then the todo id; (5) the runner starts one batch with
 * `only`, `repeat: runsPerEntry` and `allowNext` = pace and budget again (a no ends the batch; a run is never cut).
 * An observe fire runs the same checks and reports the plan; it starts nothing. No model call.
 *
 * `goldenRunnerWiring` builds what the daemon gives the runner for golden runs: the grader's deps (the base policy
 * frozen by its hash, `realGradeDeps`), the fence (the project's auto-memory folder) and a named candidate harness
 * (`applyCandidate`). Type-only imports from loop-gate (no cycle).
 */
import type { NeoConfig } from "../config";
import type { DispatchDeps } from "./dispatch";
import { applyCandidate, harnessCfgHash } from "./efficiency-boot";
import type { GoldenCfg, ReplayCfg } from "./efficiency-cfg";
import { goldenFromRow, harnessKey, type GoldenEntry, type HarnessKey } from "./golden";
import { realGradeDeps } from "./golden-grade";
import type { Ledger, ReplayRun } from "./ledger";
import type { GateCtx } from "./loop-gate";
import type { GateResult } from "./loop-types";
import type { LoopDef } from "./loops";
import type { GoldenRunnerDeps, ReplayRunner, ReplayRunnerDeps } from "./replay-runner";
import type { VerifyCfg, VerifyMode } from "./verify-cfg";
import { freezeHash } from "./verify-hub";

/** The P0 pace answer (ADR-0113 provides it): may background work start now? */
export interface PaceSignal { paceAllowsBackground(now: number): { ok: boolean; reason: string } }

export interface GoldenGateDeps {
  replay: () => ReplayCfg;
  ledger: Pick<Ledger, "goldenEntries" | "replayRunsByHarness" | "replaySpendSince">;
  /** The daemon's replay runner; absent = the gate is unavailable. */
  runner: () => Pick<ReplayRunner, "run"> | undefined;
  /** The harness a batch runs under: the live one, or the named candidate's (`applyCandidate`). */
  harness: (candidate?: string) => { sha: string; cfgHash: string } | { error: string };
  /** The P0 pace signal; undefined until ADR-0113 lands. */
  pace?: PaceSignal | undefined;
  /** The guard fallback: the window guard holds background work, or the API cooldown is on. */
  guardHeld: (now: number) => boolean;
  now: () => number;
}

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** The grades golden-report.ts counts as graded: an unavailable run is graded too. */
const GRADED = new Set(["pass", "fail", "unavailable"]);

type Answer = { ok: boolean; reason: string };

/** The token caps (spec §9 budget rule): both caps above 0, and each spend under its cap. */
export function goldenBudget(spent: { night: number; week: number }, cfg: GoldenCfg): Answer {
  if (cfg.nightTokens <= 0 || cfg.weekTokens <= 0) return { ok: false, reason: "a golden token cap is 0 (set replay.golden.nightTokens and weekTokens)" };
  if (spent.night >= cfg.nightTokens) return { ok: false, reason: `night cap spent (${spent.night} of ${cfg.nightTokens} tokens in 24 h)` };
  if (spent.week >= cfg.weekTokens) return { ok: false, reason: `week cap spent (${spent.week} of ${cfg.weekTokens} tokens in 7 days)` };
  return { ok: true, reason: `under the caps (${spent.night} of ${cfg.nightTokens} tonight, ${spent.week} of ${cfg.weekTokens} this week)` };
}

/** The todo ids of the next `n` entries: fewest graded runs under `harness`, then the oldest last run, then todo id. */
export function pickRotation(entries: GoldenEntry[], runs: ReplayRun[], harness: HarnessKey, n: number): number[] {
  const facts = new Map<number, { graded: number; last: number }>(entries.map((e) => [e.todoId, { graded: 0, last: -Infinity }]));
  for (const r of runs) {
    const f = facts.get(r.todoId);
    if (!f || harnessKey(r.harnessSha, r.harnessCfg) !== harness) continue;
    if (r.grade !== undefined && GRADED.has(r.grade)) f.graded++;
    f.last = Math.max(f.last, r.startedAt ?? 0);
  }
  return [...facts]
    .sort(([a, fa], [b, fb]) => fa.graded - fb.graded || fa.last - fb.last || a - b)
    .slice(0, Math.max(0, n))
    .map(([id]) => id);
}

function pace(d: GoldenGateDeps, cfg: GoldenCfg, now: number): Answer {
  if (cfg.paceSource === "guard") {
    return d.guardHeld(now) ? { ok: false, reason: "the window guard or the API cooldown holds background work" } : { ok: true, reason: "guard clear" };
  }
  if (!d.pace) return { ok: false, reason: "no pace signal (P0 not live; or set replay.golden.paceSource to guard)" };
  return d.pace.paceAllowsBackground(now);
}

/** Pace, then budget: asked by the gate and again before each run of the batch. */
function allow(d: GoldenGateDeps): Answer {
  const now = d.now();
  const cfg = d.replay().golden;
  const p = pace(d, cfg, now);
  if (!p.ok) return p;
  return goldenBudget({ night: d.ledger.replaySpendSince(now - DAY_MS), week: d.ledger.replaySpendSince(now - WEEK_MS) }, cfg);
}

/** The `golden-replay` gate. A hold is a quiet skip; a missing runner or an unknown candidate is a gate error. */
export async function goldenReplayGate(_loop: LoopDef, ctx: GateCtx, d: GoldenGateDeps): Promise<GateResult> {
  const cfg = d.replay();
  const g = cfg.golden;
  if (!cfg.enabled) return { fire: false, detail: "replay is off (replay.enabled)" };
  if (!g.enabled) return { fire: false, detail: "golden runs are off (replay.golden.enabled)" };
  const a = allow(d);
  if (!a.ok) return { fire: false, detail: `held: ${a.reason}` };

  const h = d.harness(g.candidate);
  if ("error" in h) return { fire: false, error: true, detail: `golden-replay: candidate ${g.candidate}: ${h.error}` };
  const entries = d.ledger.goldenEntries(g.cohort).map(goldenFromRow).filter((e): e is GoldenEntry => e !== undefined);
  const only = pickRotation(entries, d.ledger.replayRunsByHarness(g.cohort), harnessKey(h.sha, h.cfgHash), g.entriesPerNight);
  if (only.length === 0) return { fire: false, detail: `no readable golden entries in cohort ${g.cohort}` };
  const plan = `${only.length} ${only.length === 1 ? "entry" : "entries"} × ${g.runsPerEntry} runs`;

  if (ctx.observe) {
    return { fire: true, context: `observe: would start a golden batch on ${g.cohort}: ${plan} (todos ${only.map((id) => `#${id}`).join(", ")}${g.candidate ? `, candidate ${g.candidate}` : ""}); nothing started` };
  }
  const runner = d.runner();
  if (!runner) return { fire: false, error: true, detail: "built-in gate not available: golden-replay (no replay runner)" };
  const r = runner.run(g.cohort, undefined, { only, repeat: g.runsPerEntry, allowNext: () => allow(d), ...(g.candidate ? { candidate: g.candidate } : {}) });
  if ("refused" in r) return { fire: false, detail: `golden batch refused: ${r.refused}` };
  return { fire: true, context: `golden batch ${r.batch}: ${plan}` };
}

/** What the daemon reads for the runner's golden path and its candidates. */
export interface GoldenWiringDeps {
  cfg: () => NeoConfig;
  replay: () => ReplayCfg;
  ledger: Pick<Ledger, "policyByHash">;
  verify: { cfg(): VerifyCfg; modeFor(project: string): VerifyMode };
  /** The auto-memory folder of a project folder (denied to the worker); undefined = none. */
  memoryDir: (folder: string) => string | undefined;
  /** The operator path's dispatch deps built over a (patched) config. */
  dispatchDepsFor: (cfg: NeoConfig) => DispatchDeps;
  /** The running build's head. */
  harnessSha: () => string;
}

/** The runner's `golden` and `forCandidate` (T10 refuses golden and candidate runs without them). */
export function goldenRunnerWiring(d: GoldenWiringDeps): { golden: GoldenRunnerDeps; forCandidate: NonNullable<ReplayRunnerDeps["forCandidate"]> } {
  return {
    golden: {
      verifyMode: (project) => d.verify.modeFor(project),
      fence: (e) => {
        const m = d.memoryDir(e.folder);
        return m ? [m] : [];
      },
      gradeDeps: (e) => {
        const f = freezeHash({ ledger: d.ledger }, e.folder, e.policyHash);
        const replay = d.replay();
        return realGradeDeps({ policy: f.kind === "frozen" ? f.policy : undefined, verify: d.verify.cfg(), golden: replay.golden, replayRoot: replay.worktreeRoot });
      },
    },
    forCandidate: (name) => {
      const patched = applyCandidate(d.cfg() as unknown as Record<string, unknown>, name);
      // A refusal is `{ error }` alone; a patched config is the whole config.
      if (Object.keys(patched).length === 1 && typeof patched.error === "string") return { error: patched.error };
      const cfg = patched as unknown as NeoConfig;
      const cfgHash = harnessCfgHash(patched);
      return { dispatchDeps: () => d.dispatchDepsFor(cfg), harness: () => ({ sha: d.harnessSha(), cfgHash }) };
    },
  };
}
