/**
 * The deploy state machine as one pure function (W5, ADR-0096; spec §3.9, §8.1, §8.4-8.8).
 *
 * `TRANSITIONS` is the whole table of spec §8.1; `nextAction` is the only place the step, window, rollback, freeze and
 * unreachable-host rules live. It reads a row and fresh facts and answers with ONE action; the stepper (T21) carries
 * it out with a ledger compare-and-set. Nothing here does I/O, reads a clock or throws.
 *
 * Fail closed: every `move` is checked against `TRANSITIONS`; a missing fact never gives `approved`, `live` or a
 * started step. Only the operator's tap leaves `proposed` (the stepper never asks this module to do it).
 *
 * The three collaborators from T8/T9 (`autoRollbackAllowed`, `judgeWindow`, `afterWindow`) arrive as `MachineDeps`
 * so this file holds no second copy of their rules. Without them the machine refuses to roll back and treats every
 * window as a breach, which ends in `needs_operator`, never in `live`.
 */
import type {
  DeployKind, DeployManifest, DeployState, DeployStep, HealthSample, MigrationCompat, WindowVerdict,
} from "./deploy-types";

/** Spec §8.1. A pair not listed is refused. Final states have no way out. */
export const TRANSITIONS: Readonly<Record<DeployState, readonly DeployState[]>> = {
  checking: ["proposed", "failed", "superseded", "cancelled"],
  proposed: ["approved", "rejected", "superseded", "expired", "cancelled"],
  approved: ["deploying", "failed", "expired", "cancelled"],
  deploying: ["deploying", "verifying", "failed", "needs_operator", "rolling_back"],
  verifying: ["verifying", "live", "rolling_back", "needs_operator"],
  // rolling_back -> rolling_back is the step change rb_up -> rb_window (spec 8.6 runs both inside this state)
  rolling_back: ["rolling_back", "rolled_back", "rollback_failed"],
  needs_operator: ["rolling_back", "live", "failed"],
  rollback_failed: ["rolling_back", "failed"],
  live: [], rolled_back: [], failed: [], rejected: [], expired: [], superseded: [], cancelled: [],
};

export function canTransition(from: DeployState, to: DeployState): boolean {
  return (TRANSITIONS[from] ?? []).includes(to);
}

/** The part of the ledger row (T3 `DeployRow`) the machine reads. The real row satisfies it structurally. */
export interface MachineRow {
  id: number;
  kind: DeployKind;
  state: DeployState;
  step?: DeployStep;
  attempt: number;
  manifest: DeployManifest;
  prevDigests?: Record<string, string>;
  createdAt: number;
  approvedAt?: number;
  /** When the current job step began (the slow-step notice counts from here). */
  stepStartedAt?: number;
  /** Start of the current health window (also the rollback window). */
  windowStartedAt?: number;
  /** Verdicts of the windows that already ended. */
  verdicts?: WindowVerdict[];
  baseline?: unknown;
  restorePoint?: string;
  outcome?: string;
  slowNoticed?: boolean;
  stuckNoticed?: boolean;
}

/** The part of `DeployCfg` (spec §13) the machine reads. */
export interface MachineCfg {
  startWithinMs: number; // 0 = never expires an approved row
  proposalTtlMs: number; // 0 = never
  jobPollMs: number;
  slowStepNoticeMs: number; // 0 = no notice
  unreachableNoticeMs: number; // 0 = no notice
  verify: { windows: number; windowMs: number; sampleMs: number; rollbackWindowMs: number; sampleGapRestart: number };
}

export interface MachineFacts {
  now: number;
  frozen: boolean; // the global deploy freeze
  hostFrozen: boolean; // this host is frozen
  hostReached?: boolean; // false = the last call failed; undefined = no fact (not "down")
  /** Since when the host has not answered (the stepper / heartbeat knows). */
  unreachableSince?: number;
  job?: { opId: string; state: "running" | "done" | "failed" | "unknown"; result?: unknown; exit?: number };
  samples: HealthSample[];
}

export type MachineAction =
  | { do: "wait"; why: string; at?: number }
  | { do: "start_job"; step: DeployStep; verb: "pull" | "backup" | "migrate" | "up"; opId: string; req: unknown }
  | { do: "poll_job"; opId: string }
  | { do: "preflight" }
  | { do: "sample" }
  | { do: "move"; to: DeployState; step?: DeployStep; reason: string; patch?: Partial<MachineRow> }
  | { do: "notice"; kind: "slow_step" | "stuck"; text: string };

export type AfterWindows = "continue" | "live" | "live_warn" | "breach";

/** T8 and T9 behind one seam. Wire the real functions where the machine is used. */
export interface MachineDeps {
  autoRollbackAllowed(c: MigrationCompat): boolean;
  judgeWindow(samples: HealthSample[], baseline: unknown, manifest: DeployManifest): WindowVerdict;
  afterWindow(index: number, verdicts: WindowVerdict[], windows: number): AfterWindows;
}

export const FAIL_CLOSED_DEPS: MachineDeps = {
  autoRollbackAllowed: () => false,
  judgeWindow: () => ({ kind: "severe", reasons: ["no health judge wired"] }),
  afterWindow: () => "breach",
};

/** The protocol's shortest op id (`OP_ID_RE`, deploy-protocol.ts). */
const MIN_OP_ID = 8;

/** "d42.pull.1" (spec §3.9). A leading zero keeps the shortest ids ("d1.up.1") at the protocol's minimum length. */
export function opIdFor(id: number, step: DeployStep, attempt: number): string {
  const op = `d${id}.${step}.${attempt}`;
  return op.length >= MIN_OP_ID ? op : `d0${id}.${step}.${attempt}`;
}

const wait = (why: string, at?: number): MachineAction => (at === undefined ? { do: "wait", why } : { do: "wait", why, at });
/** The one list of final states (no way out): the stepper, the card taps and this machine all read it. */
export const FINAL_STATES: readonly DeployState[] = ["live", "rolled_back", "failed", "rejected", "expired", "superseded", "cancelled"];

/** The one revision-label rule (spec §8.2 step 6): the label equals the sha, or is a prefix of it at least 7 long. */
export function revisionMatches(revision: string, sha: string): boolean {
  return revision === sha || (revision.length >= 7 && sha.startsWith(revision));
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** One plain refusal text for a `pull` answer that does not list exactly the manifest's images. */
function pullMismatch(result: unknown, m: DeployManifest): string | undefined {
  const pulled = isRecord(result) ? result.pulled : undefined;
  if (!isRecord(pulled)) return "the pull answer lists no images";
  const want = Object.keys(m.images).sort();
  const got = Object.keys(pulled).sort();
  if (want.length === 0 || want.join("\n") !== got.join("\n")) return "the pull answer does not list exactly the manifest's services";
  for (const svc of want) {
    const e = pulled[svc];
    if (!isRecord(e) || e.image !== m.images[svc]) return `pulled digest differs from the manifest for ${svc}`;
    if (e.revision !== undefined && !(typeof e.revision === "string" && revisionMatches(e.revision, m.sha))) return `image revision label differs from the commit for ${svc}`;
  }
  return undefined;
}

const hasMigrations = (m: DeployManifest) => m.migrations.length > 0;
/** A backup runs for any migration, an unknown compatibility, or when the manifest asks (never skipped before a migrate). */
const needsBackup = (m: DeployManifest) => m.backup || hasMigrations(m) || m.compat === "unknown";

function nextStepAfter(step: DeployStep, m: DeployManifest): DeployStep {
  if (step === "pull") return needsBackup(m) ? "backup" : hasMigrations(m) ? "migrate" : "up";
  if (step === "backup") return hasMigrations(m) ? "migrate" : "up";
  return "up"; // migrate -> up
}

function unreachable(row: MachineRow, f: MachineFacts, cfg: MachineCfg): MachineAction {
  const since = f.unreachableSince;
  if (cfg.unreachableNoticeMs > 0 && since !== undefined && !row.stuckNoticed && f.now - since >= cfg.unreachableNoticeMs) {
    return { do: "notice", kind: "stuck", text: `deploy ${row.id}: the host has not answered for ${Math.round((f.now - since) / 60000)} min` };
  }
  return wait("host unreachable");
}

function breach(row: MachineRow, f: MachineFacts, deps: MachineDeps, fresh: boolean): MachineAction {
  if (!fresh) return { do: "move", to: "needs_operator", reason: "health breach with no fresh samples" };
  if (f.frozen || f.hostFrozen) return { do: "move", to: "needs_operator", reason: "health breach while the deploy freeze is on" };
  const m = row.manifest;
  if (deps.autoRollbackAllowed(m.compat) && m.autoRollback && row.prevDigests && Object.keys(row.prevDigests).length > 0) {
    return { do: "move", to: "rolling_back", step: "rb_up", reason: "health breach, automatic rollback", patch: { attempt: 1 } };
  }
  return { do: "move", to: "needs_operator", reason: "health breach; no automatic rollback is allowed" };
}

function jobRequest(step: DeployStep, row: MachineRow): { verb: "pull" | "backup" | "migrate" | "up"; req: Record<string, unknown> } {
  const m = row.manifest;
  const attempt = Math.max(1, row.attempt);
  const opId = opIdFor(row.id, step, attempt);
  switch (step) {
    case "pull": return { verb: "pull", req: { opId, project: m.project, images: m.images } };
    case "backup": return { verb: "backup", req: { opId, project: m.project } };
    case "migrate": return { verb: "migrate", req: { opId, project: m.project, images: m.images } };
    case "rb_up": return { verb: "up", req: { opId, project: m.project, images: row.prevDigests ?? {}, services: m.services } };
    default: return { verb: "up", req: { opId, project: m.project, images: m.images, services: m.services } };
  }
}

/** The start / poll / slow-notice part shared by every job step. Undefined when the job is done or failed. */
function jobGate(step: DeployStep, row: MachineRow, f: MachineFacts, cfg: MachineCfg): MachineAction | undefined {
  const attempt = Math.max(1, row.attempt);
  const opId = opIdFor(row.id, step, attempt);
  const j = f.job && f.job.opId === opId ? f.job : undefined;
  if (j && (j.state === "done" || j.state === "failed")) return undefined;
  if (f.hostReached === false) return unreachable(row, f, cfg);
  if (j && j.state === "running") {
    if (cfg.slowStepNoticeMs > 0 && !row.slowNoticed && row.stepStartedAt !== undefined && f.now - row.stepStartedAt >= cfg.slowStepNoticeMs) {
      return { do: "notice", kind: "slow_step", text: `deploy ${row.id}: step ${step} has run for ${Math.round((f.now - row.stepStartedAt) / 60000)} min` };
    }
    return { do: "poll_job", opId };
  }
  // no record, or "unknown": the start never reached the host. Start it (the same op id is idempotent on the host).
  if (f.frozen || f.hostFrozen) return wait("deploy freeze: no step starts");
  const { verb, req } = jobRequest(step, row);
  if (step === "migrate" && !row.restorePoint) return { do: "move", to: "failed", reason: "no restore point before the migration" };
  if (step === "rb_up" && !row.prevDigests) return { do: "move", to: "rollback_failed", reason: "no previous images to roll back to" };
  return { do: "start_job", step, verb, opId, req };
}

function deployingAction(row: MachineRow, f: MachineFacts, cfg: MachineCfg, deps: MachineDeps): MachineAction {
  const m = row.manifest;
  const step: DeployStep = row.step ?? "pull";
  if (step !== "pull" && step !== "backup" && step !== "migrate" && step !== "up") {
    return { do: "move", to: "needs_operator", reason: `unknown deploy step ${step}` };
  }
  const gate = jobGate(step, row, f, cfg);
  if (gate) return gate;
  const j = f.job as NonNullable<MachineFacts["job"]>;
  const failed = j.state === "failed";
  switch (step) {
    case "pull": {
      if (failed) return { do: "move", to: "failed", reason: "pull failed; nothing changed" };
      const bad = pullMismatch(j.result, m);
      if (bad) return { do: "move", to: "failed", reason: bad };
      return { do: "move", to: "deploying", step: nextStepAfter("pull", m), reason: "pull verified", patch: { attempt: 1, stepStartedAt: f.now, slowNoticed: false } };
    }
    case "backup": {
      const rp = isRecord(j.result) ? j.result.restorePoint : undefined;
      if (failed || typeof rp !== "string" || rp.trim() === "") return { do: "move", to: "failed", reason: "the backup named no restore point" };
      return { do: "move", to: "deploying", step: nextStepAfter("backup", m), reason: "backup done", patch: { attempt: 1, restorePoint: rp, stepStartedAt: f.now, slowNoticed: false } };
    }
    case "migrate": {
      if (failed || (j.exit !== undefined && j.exit !== 0)) {
        return { do: "move", to: "needs_operator", reason: `migration failed; restore point ${row.restorePoint ?? "unknown"}` };
      }
      return { do: "move", to: "deploying", step: "up", reason: "migration done", patch: { attempt: 1, stepStartedAt: f.now, slowNoticed: false } };
    }
    default: {
      if (failed) {
        if (!f.frozen && !f.hostFrozen && deps.autoRollbackAllowed(m.compat) && m.autoRollback && row.prevDigests && Object.keys(row.prevDigests).length > 0) {
          return { do: "move", to: "rolling_back", step: "rb_up", reason: "up failed, automatic rollback", patch: { attempt: 1 } };
        }
        return { do: "move", to: "needs_operator", reason: "up failed; no automatic rollback is allowed" };
      }
      return { do: "move", to: "verifying", step: "window1", reason: "services up", patch: { windowStartedAt: f.now, verdicts: [], attempt: 1 } };
    }
  }
}

/** Shared sampling clock for a window. Returns the in-window samples and the "what now" for an empty or running window. */
function windowState(row: MachineRow, f: MachineFacts, windowMs: number, cfg: MachineCfg) {
  const start = row.windowStartedAt as number;
  const inWin = f.samples.filter((s) => s.at >= start).sort((a, b) => a.at - b.at);
  const last = inWin.length ? inWin[inWin.length - 1].at : undefined;
  const gapLimit = cfg.verify.sampleGapRestart * cfg.verify.sampleMs;
  const gap = gapLimit > 0 && f.now - (last ?? start) > gapLimit;
  const over = f.now - start >= windowMs;
  return { inWin, last, gap, over, fresh: inWin.some((s) => s.reached) };
}

function sampleOrWait(f: MachineFacts, cfg: MachineCfg, last: number | undefined): MachineAction {
  const due = (last ?? Number.NEGATIVE_INFINITY) + cfg.verify.sampleMs;
  return f.now >= due ? { do: "sample" } : wait("next sample", due);
}

function verifyingAction(row: MachineRow, f: MachineFacts, cfg: MachineCfg, deps: MachineDeps): MachineAction {
  const step: DeployStep = row.step ?? "window1";
  if (step !== "window1" && step !== "window2") return { do: "move", to: "needs_operator", reason: `unknown verify step ${step}` };
  if (row.windowStartedAt === undefined) {
    return { do: "move", to: "verifying", step, reason: "window start unknown; restarting the window", patch: { windowStartedAt: f.now, verdicts: [] } };
  }
  if (f.hostReached === false) return unreachable(row, f, cfg);
  const w = windowState(row, f, cfg.verify.windowMs, cfg);
  // A gap restarts the window whether or not the window is over: an outage past the window end proves nothing.
  if (w.gap) {
    return { do: "move", to: "verifying", step, reason: "sample gap; the window restarts", patch: { windowStartedAt: f.now } };
  }
  const index = step === "window1" ? 0 : 1;
  if (w.inWin.length === 0) {
    if (!w.over) return sampleOrWait(f, cfg, undefined);
    return breach(row, f, deps, false);
  }
  const verdict = deps.judgeWindow(w.inWin, row.baseline, row.manifest);
  if (verdict.kind === "severe") return breach(row, f, deps, w.fresh);
  if (!w.over) return sampleOrWait(f, cfg, w.last);
  const verdicts = [...(row.verdicts ?? []), verdict];
  const after = deps.afterWindow(index, verdicts, cfg.verify.windows);
  switch (after) {
    case "continue":
      return { do: "move", to: "verifying", step: "window2", reason: "window 1 soft; looking at window 2", patch: { windowStartedAt: f.now, verdicts } };
    case "live":
      return { do: "move", to: "live", reason: "health windows passed", patch: { verdicts } };
    case "live_warn":
      return { do: "move", to: "live", reason: "one soft window; live with a warning", patch: { verdicts, outcome: "one health window was soft" } };
    default:
      return breach(row, f, deps, w.fresh);
  }
}

function rollingBackAction(row: MachineRow, f: MachineFacts, cfg: MachineCfg, deps: MachineDeps): MachineAction {
  const step: DeployStep = row.step ?? "rb_up";
  if (step === "rb_up") {
    const gate = jobGate("rb_up", row, f, cfg);
    if (gate) return gate;
    const j = f.job as NonNullable<MachineFacts["job"]>;
    if (j.state === "failed") return { do: "move", to: "rollback_failed", reason: "the rollback up failed" };
    return { do: "move", to: "rolling_back", step: "rb_window", reason: "rollback up done", patch: { windowStartedAt: f.now, attempt: 1 } };
  }
  if (step !== "rb_window") return { do: "move", to: "rollback_failed", reason: `unknown rollback step ${step}` };
  if (row.windowStartedAt === undefined) {
    return { do: "move", to: "rolling_back", step, reason: "window start unknown; restarting the window", patch: { windowStartedAt: f.now } };
  }
  if (f.hostReached === false) return unreachable(row, f, cfg);
  const w = windowState(row, f, cfg.verify.rollbackWindowMs, cfg);
  if (w.gap) return { do: "move", to: "rolling_back", step, reason: "sample gap; the window restarts", patch: { windowStartedAt: f.now } };
  if (w.inWin.length === 0) {
    return w.over ? { do: "move", to: "rollback_failed", reason: "no samples after the rollback" } : sampleOrWait(f, cfg, undefined);
  }
  const target = { ...row.manifest, images: row.prevDigests ?? {} };
  const verdict = deps.judgeWindow(w.inWin, row.baseline, target);
  if (verdict.kind === "severe") return { do: "move", to: "rollback_failed", reason: `the rolled-back services are unhealthy: ${verdict.reasons.join("; ")}` };
  if (!w.over) return sampleOrWait(f, cfg, w.last);
  return { do: "move", to: "rolled_back", reason: "rollback window passed" };
}

function decide(row: MachineRow, f: MachineFacts, cfg: MachineCfg, deps: MachineDeps): MachineAction {
  switch (row.state) {
    case "checking": return wait("revision check running");
    case "proposed":
      if (cfg.proposalTtlMs > 0 && f.now - row.createdAt >= cfg.proposalTtlMs) return { do: "move", to: "expired", reason: "proposal expired" };
      return wait("waiting for the operator's tap");
    case "approved": {
      if (cfg.startWithinMs > 0) {
        if (row.approvedAt === undefined) return { do: "move", to: "expired", reason: "no approval time recorded; never started" };
        if (f.now - row.approvedAt >= cfg.startWithinMs) return { do: "move", to: "expired", reason: "not started within the start-by deadline" };
      }
      if (f.frozen || f.hostFrozen) return wait("deploy freeze: no step starts");
      if (f.hostReached === false) return unreachable(row, f, cfg);
      return { do: "preflight" };
    }
    case "deploying": return deployingAction(row, f, cfg, deps);
    case "verifying": return verifyingAction(row, f, cfg, deps);
    case "rolling_back": return rollingBackAction(row, f, cfg, deps);
    case "needs_operator": return wait("waiting for the operator");
    case "rollback_failed": return wait("rollback failed; waiting for the operator");
    default: return wait(FINAL_STATES.includes(row.state) ? "final" : "unknown state");
  }
}

/** What to do next for one row. Never throws; an impossible move becomes a wait. */
export function nextAction(row: MachineRow, f: MachineFacts, cfg: MachineCfg, deps: MachineDeps = FAIL_CLOSED_DEPS): MachineAction {
  let a: MachineAction;
  try {
    a = decide(row, f, cfg, deps);
  } catch {
    return wait("machine error; holding the row");
  }
  if (a.do === "move" && !canTransition(row.state, a.to)) return wait(`refused move ${row.state} -> ${a.to}`);
  return a;
}
