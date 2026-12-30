// WCCA W4 T25 (ADR-0090, ADR-0091): the daemon's boot wiring for the efficiency work, kept out of daemon.ts so it can be
// tested with fakes. It builds the spend book and configures the sink, builds the journal meter, seeds the limits from
// the persisted samples, builds the archive deps (task facts from bounded reads), cuts replay rows a dead process left
// `running`, and runs the once-per-local-day prune. Every step is contained: a failure here reports once and never
// stops the boot or a run (fail closed for the meter, fail open for the bookkeeping).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { endReplayWorktree, gitWrite, type LaneWorktree } from "./lane-worktree";
import type { ReplayCommandDeps } from "./commands";
import { createLedgerMeter, type LedgerMeter } from "./budget";
import { WINDOW_GUARD_HOLD_EVENT } from "./dashboard";
import type { ContextCfg, SpendCfg, TranscriptsCfg } from "./efficiency-cfg";
import { faults } from "./fault";
import { dayKey } from "./local-day";
import { branchOf, git, headOf, uncommittedFrom, type GitRunner } from "./git-read";
import type { Ledger } from "./ledger";
import { configureRateLimitSamples, configureSpend, createSpendBook, ledgerRateLimitSink, type SpendBook, type SpendLedger } from "./spend-book";
import { createPaceSignal, currentPace, type Pace } from "./pace";
import { configurePlanUsage } from "./plan-usage";
import { USAGE_DEFAULTS, type UsageCfg } from "./usage-cfg";
import { setRateLimitSampleEveryMs } from "./session-runner";
import { pruneArchives, type ArchiveCtx, type ArchiveDeps, type TaskFacts } from "./transcript-archive";
import type { UsageMeter } from "./usage";

const DAY_MS = 86_400_000;
/** The ledger meta key holding when the journal first existed (the "counted once since" line of `/usage`). */
export const SPEND_SINCE_KEY = "spend.since";

/** What the frontends receive from the daemon for the W4 surfaces and run paths (one bag, so a surface that builds its
 *  own dispatch deps cannot forget one of them). */
export interface EfficiencyWiring {
  archive?: ArchiveDeps;
  spendBook?: SpendBook;
  contextCfg?: () => ContextCfg;
  /** Epoch ms of the first boot with the journal (`/usage`: "counted once since"). */
  spendSince?: number;
  replay?: ReplayCommandDeps;
}

export type BootLedger = SpendLedger & Pick<Ledger, "latestRateLimitSamples" | "latestRateLimitShares" | "listEvents" | "recordEvent" | "getMeta" | "setMeta">;

/** The event of a pace window whose share is missing or stale (once per outage, ADR-0113 §7). */
export const PACE_UNKNOWN_EVENT = "pace_unknown";

export interface SpendBoot {
  book: SpendBook;
  meter: LedgerMeter;
  /** Epoch ms of the first boot with the journal; undefined when it could not be read. */
  since: number | undefined;
  /** The pace of the pace windows and the model windows now (ADR-0113 §6): the views and the alerts read it. */
  pace: (now: number) => Pace[];
  /** The golden loop's `PaceSignal` (golden-loop.ts): pass it as `GoldenGateDeps.pace`. */
  paceSignal: { paceAllowsBackground(now: number): { ok: boolean; reason: string } };
}

/** The sink, the journal meter and the seeded limits. `cfg` is read live, so a config reload moves the guard. */
export function bootSpend(d: {
  ledger: BootLedger;
  usage: Pick<UsageMeter, "seed" | "rateLimits">;
  cfg: () => {
    spend?: SpendCfg; usage?: UsageCfg; budgetWindowUsd: number; subscriptionInteractiveReservePct: number; budgetWindowMs: number;
    solo?: { enabled: boolean }; providers?: { ownWork: string };
  };
  now: () => number;
}): SpendBoot {
  const cfg = d.cfg();
  const usageCfg = (): UsageCfg => d.cfg().usage ?? USAGE_DEFAULTS;
  faults.guard("usage.plan", () => configurePlanUsage({ ...usageCfg().plan, solo: cfg.solo?.enabled }));
  const book = createSpendBook({ ledger: d.ledger, limits: () => d.usage.rateLimits(), now: d.now, ...(cfg.spend ? { holdAfter: cfg.spend.sinkFailureHold } : {}) });
  configureSpend(book);
  configureRateLimitSamples(ledgerRateLimitSink(d.ledger));
  const sampleEveryMs = cfg.spend?.rateLimitSampleEveryMs;
  if (sampleEveryMs !== undefined) setRateLimitSampleEveryMs(sampleEveryMs);
  faults.guard("spend.seed", () => d.usage.seed(d.ledger.latestRateLimitSamples()));
  // The newest sample of a type can have no number; the newest share of the same reset fills it (ADR-0113 §5).
  faults.guard("spend.seedShares", () => d.usage.seed(d.ledger.latestRateLimitShares()));
  const pace = (now: number): Pace[] => currentPace({ ledger: d.ledger, limits: () => d.usage.rateLimits(), cfg: usageCfg, now });
  const paceFacts = (type: string, now: number): Pace | undefined => pace(now).find((p) => p.type === type);
  const meter = createLedgerMeter({
    costUsdIn: book.costUsdIn,
    windowBudgetUsd: cfg.budgetWindowUsd,
    reservePct: () => d.cfg().subscriptionInteractiveReservePct,
    windowMs: cfg.budgetWindowMs,
    guard: () => d.cfg().spend?.windowGuard ?? "off",
    solo: () => {
      const current = d.cfg();
      return current.solo?.enabled
        ? { provider: current.providers?.ownWork, maxSampleAgeMs: (current.usage ?? USAGE_DEFAULTS).pace.maxSampleAgeMs }
        : undefined;
    },
    limits: () => d.usage.rateLimits(),
    onWouldHold: (h) => faults.guard("spend.wouldHold", () => d.ledger.recordEvent(WINDOW_GUARD_HOLD_EVENT, {
      data: h.kind === "pace" ? { rule: "pace", type: h.type, share: h.share, elapsed: h.elapsed, resetsAt: h.resetsAt } : { type: h.type, share: h.share, resetsAt: h.resetsAt },
    })),
    pace: () => {
      const s = d.cfg().spend;
      return { mode: s?.paceGuard ?? "off", slack: s?.paceSlack ?? 0, windows: usageCfg().pace.windows, facts: paceFacts };
    },
    onPaceUnknown: (type) => faults.guard("spend.paceUnknown", () => d.ledger.recordEvent(PACE_UNKNOWN_EVENT, { data: { type } })),
    bookingFailing: () => book.failing(),
    onError: (e) => faults.report("spend.meter", e),
    now: d.now,
  });
  const since = faults.guard("spend.since", () => {
    const known = d.ledger.getMeta(SPEND_SINCE_KEY)?.value;
    if (typeof known === "number") return known;
    const at = d.now();
    d.ledger.setMeta(SPEND_SINCE_KEY, at, at);
    return at;
  });
  const paceSignal = createPaceSignal({ meter, windows: () => usageCfg().pace.windows, slack: () => d.cfg().spend?.paceSlack ?? 0, facts: paceFacts });
  return { book, meter, since, pace, paceSignal };
}

/** The task facts a compaction record and a compact-facts block carry (spec §6.5): git reads are bounded and any one
 *  that fails is left out; the plan, the decisions and the verify mode come from the engine's own state. */
export function taskFactsOf(d: {
  ledger: Pick<Ledger, "openPlans" | "openDecisionsFor">;
  transcripts: () => TranscriptsCfg;
  verifyMode?: (project: string) => string | undefined;
  run?: GitRunner;
}): (c: ArchiveCtx) => TaskFacts {
  const run = d.run ?? git;
  return (c) => {
    const dirty = uncommittedFrom(run(c.folder, ["status", "--porcelain", "--untracked-files=all"]) ?? "", "");
    const plan = d.ledger.openPlans(c.project, 1)[0];
    const branch = branchOf(c.folder, run);
    const head = headOf(c.folder, run);
    const mode = d.verifyMode?.(c.project);
    return {
      ...(branch ? { branch } : {}),
      ...(head ? { head: head.slice(0, 12) } : {}),
      dirty: dirty.length,
      dirtySample: dirty.slice(0, d.transcripts().factsDirtySample),
      ...(plan ? { plan: { path: plan.path, done: plan.stepsDone, total: plan.stepsTotal } } : {}),
      ...(c.todoId !== undefined ? { todoId: c.todoId } : {}),
      openDecisions: d.ledger.openDecisionsFor(c.project, c.folder, 100).length,
      ...(mode ? { verifyMode: mode } : {}),
    };
  };
}

/** The archive deps: the ledger, the live config, and the facts above. */
export function bootArchive(d: { ledger: ArchiveDeps["ledger"]; transcripts: () => TranscriptsCfg; now: () => number; facts: ArchiveDeps["facts"]; alert?: (line: string) => void }): ArchiveDeps {
  return { ledger: d.ledger, cfg: d.transcripts, now: d.now, facts: d.facts, ...(d.alert ? { alert: d.alert } : {}) };
}

/** Once per local day: the transcript archives past `transcripts.archive.keepDays` and the spend rows past
 *  `spend.keepDays` (0 = keep). Each prune is contained on its own; a day is spent even when one fails, so a broken
 *  disk does not retry on every heartbeat tick. */
export function createDailyPrune(d: {
  now: () => number;
  archive: ArchiveDeps;
  ledger: Pick<Ledger, "pruneSpend">;
  spend: () => SpendCfg | undefined;
}): () => boolean {
  let lastDay = "";
  return () => {
    const now = d.now();
    const day = dayKey(now);
    if (day === lastDay) return false;
    lastDay = day;
    faults.guard("archive.prune", () => pruneArchives(d.archive));
    const keep = d.spend()?.keepDays ?? 0;
    if (keep > 0) faults.guard("spend.prune", () => d.ledger.pruneSpend(now - keep * DAY_MS));
    return true;
  };
}

/** At boot: a replay row a dead process left `running` becomes `unavailable`, worktrees it left under the replay root go,
 *  and so do the `replay/*` branches a cut run left in the cohorts' repositories (a replay's work is always thrown away).
 *  Returns the number of rows cut. */
export function bootReplay(d: {
  ledger: Pick<Ledger, "cutRunningReplays" | "cohorts" | "replayEntries">;
  now: () => number;
  worktreeRoot: string;
  sweep: (roots: readonly string[]) => unknown;
  /** Test seam: the git writer (default the worktree module's). */
  git?: GitRunner;
}): number {
  const cut = faults.guard("replay.cut", () => d.ledger.cutRunningReplays(d.now())) ?? 0;
  faults.guard("replay.sweep", () => d.sweep([d.worktreeRoot]));
  faults.guard("replay.branches", () => {
    const run = d.git ?? gitWrite;
    const folders = new Set<string>();
    for (const c of d.ledger.cohorts()) for (const e of d.ledger.replayEntries(c.cohort)) folders.add(e.folder);
    for (const folder of folders) {
      const names = (run(folder, ["for-each-ref", "--format=%(refname:short)", "refs/heads/replay/"]) ?? "").split("\n").filter((n) => n.startsWith("replay/"));
      for (const branch of names) endReplayWorktree(folder, { path: join(d.worktreeRoot, ".gone"), branch } as LaneWorktree, run);
    }
  });
  return cut;
}

/** The config sections that make up a harness (spec §10.2); a candidate patch may touch only these. */
export const HARNESS_SECTIONS = ["models", "workers", "planner", "implementer", "subagents", "briefs", "verify", "contextPolicy", "workerContext", "sizes", "workerToolOutput"] as const;

/** The hash of the harness config sections a replay is run under (spec §10.2). */
export function harnessCfgHash(cfg: Record<string, unknown>): string {
  const picked: Record<string, unknown> = {};
  for (const k of HARNESS_SECTIONS) picked[k] = cfg[k] ?? null;
  return createHash("sha256").update(JSON.stringify(picked)).digest("hex");
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Plain objects merge key by key; anything else (array, scalar) in the patch replaces. Never mutates. */
function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlain(base) || !isPlain(patch)) return structuredClone(patch);
  const out: Record<string, unknown> = { ...structuredClone(base) };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base[k], v);
  return out;
}

/**
 * The raw config with `replay.candidates[name]` applied (spec §6). Pure; changes only harness sections, each
 * deep-merged (plain objects merge, arrays and scalars replace). Unknown name or a key outside HARNESS_SECTIONS
 * is an error (fail closed).
 */
export function applyCandidate(cfg: Record<string, unknown>, name: string): Record<string, unknown> | { error: string } {
  const candidates = isPlain(cfg.replay) && isPlain(cfg.replay.candidates) ? cfg.replay.candidates : {};
  if (!Object.prototype.hasOwnProperty.call(candidates, name)) return { error: `unknown candidate "${name}"` };
  const patch = candidates[name];
  if (!isPlain(patch)) return { error: `candidate "${name}" is not an object` };
  for (const k of Object.keys(patch)) {
    if (!(HARNESS_SECTIONS as readonly string[]).includes(k)) return { error: `candidate "${name}" patches "${k}", which is not a harness section` };
  }
  const out: Record<string, unknown> = { ...cfg };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(cfg[k], v);
  return out;
}
