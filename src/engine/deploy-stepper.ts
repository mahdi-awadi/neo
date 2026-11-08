/**
 * The deploy stepper (W5 T21, spec §8.4-8.10, ADR-0096): carries out what `nextAction` (deploy-machine.ts) decides.
 *
 * One pass (`stepAll`) reads every non-final row, gathers fresh host facts (the recorded job FIRST, spec §8.8), asks
 * the pure machine for ONE action and does it with a ledger compare-and-set. The stepper holds no memory between
 * passes: everything it needs lives in the row (ops, step, attempt, samples) and in the row's `baseline` JSON column,
 * which also carries the five small facts the v24 table has no column for (`meta`: stepStartedAt, windowStartedAt,
 * verdicts, slowNoticed, stuckNoticed, plus unreachableSince). No column is added (v24 is frozen).
 *
 * Fail closed: a failed call, a cut answer or a thrown error never starts a step, never moves a row forward and
 * never rolls back; the row keeps its state and the next pass reads the host again. Only an operator tap (the
 * runner's `answer`) leaves `proposed`, `needs_operator` and `rollback_failed`; a migration is never interrupted:
 * `migrate` is polled with no engine timeout.
 */
import { baselineOf, judgeWindow, afterWindow, type Baseline } from "./deploy-health";
import { autoRollbackAllowed } from "./deploy-compat";
import {
  canTransition, FINAL_STATES, nextAction, opIdFor, type MachineAction, type MachineDeps, type MachineFacts, type MachineRow,
} from "./deploy-machine";
import { liveMetaKey, parseStatus, readFreeze, readLive, type CardAnswer, type DeployRunnerDeps } from "./deploy-runner";
import type { DeployState, DeployTarget, HealthSample, HostEntry, ServiceHealth, WindowVerdict } from "./deploy-types";
import type { DeployPatch, DeployRow } from "./ledger";
import { versionBelow } from "./host-heartbeat";
import type { CallResult } from "./host-transport";
import type { Verb } from "./deploy-protocol";

/** The states a pass looks at (`checking` belongs to the revision check, not the stepper). */
const STEPPED: readonly DeployState[] = ["proposed", "approved", "deploying", "verifying", "rolling_back", "needs_operator", "rollback_failed"];
/** A named fact: most actions one pass may chain (a full deploy needs about ten); stops a loop that never settles. */
const MAX_CHAIN = 24;
const JOB_STEPS = ["pull", "backup", "migrate", "up"];

interface Meta {
  stepStartedAt?: number; windowStartedAt?: number; verdicts?: WindowVerdict[];
  slowNoticed?: boolean; stuckNoticed?: boolean; unreachableSince?: number;
}
/** What the `baseline` column holds: the counter deltas the health judge reads, the two baseline samples, the meta. */
interface Stored extends Baseline { first?: HealthSample; second?: HealthSample; m?: Meta }

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const META_KEYS = ["stepStartedAt", "windowStartedAt", "verdicts", "slowNoticed", "stuckNoticed"] as const;

function readStored(row: DeployRow): Stored {
  return isRec(row.baseline) ? (row.baseline as Stored) : {};
}
const metaOf = (s: Stored): Meta => s.m ?? {};
const withMeta = (s: Stored, m: Partial<Meta>): Stored => {
  const next: Meta = { ...metaOf(s), ...m };
  for (const k of Object.keys(next) as Array<keyof Meta>) if (next[k] === undefined) delete next[k];
  return { ...s, m: next };
};

function toMachineRow(row: DeployRow): MachineRow {
  const s = readStored(row);
  const m = metaOf(s);
  return {
    id: row.id, kind: row.kind, state: row.state, ...(row.step ? { step: row.step } : {}), attempt: row.attempt,
    manifest: row.manifest, ...(row.prevDigests ? { prevDigests: row.prevDigests } : {}), createdAt: row.createdAt,
    ...(row.approvedAt !== undefined ? { approvedAt: row.approvedAt } : {}),
    ...(m.stepStartedAt !== undefined ? { stepStartedAt: m.stepStartedAt } : {}),
    ...(m.windowStartedAt !== undefined ? { windowStartedAt: m.windowStartedAt } : {}),
    ...(m.verdicts ? { verdicts: m.verdicts } : {}),
    baseline: s,
    ...(row.restorePoint ? { restorePoint: row.restorePoint } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(m.slowNoticed ? { slowNoticed: true } : {}), ...(m.stuckNoticed ? { stuckNoticed: true } : {}),
  };
}

const inflight = new WeakMap<object, Set<string>>();

export function machineDepsFor(d: DeployRunnerDeps): MachineDeps {
  return {
    autoRollbackAllowed,
    judgeWindow: (samples, baseline, manifest) => {
      const b: Baseline = {};
      if (isRec(baseline)) {
        for (const k of ["requests", "errors", "spanMs"] as const) if (typeof baseline[k] === "number") b[k] = baseline[k] as number;
      }
      return judgeWindow(samples, b, manifest, d.cfg().verify);
    },
    afterWindow,
  };
}

function event(d: DeployRunnerDeps, kind: string, data: Record<string, unknown>): void {
  try { d.ledger.recordEvent(kind, { data }); } catch { /* the trail is best effort; the CAS is the fact */ }
  try { d.trace?.(kind, data); } catch { /* ignore */ }
}

let opCounter = 0;
const stOpId = (d: DeployRunnerDeps): string => `st.${d.now().toString(36)}.${(opCounter++).toString(36)}`;

/** One pass over every non-final row. Per target single-flight. Never throws. */
export async function stepAll(d: DeployRunnerDeps): Promise<void> {
  await recheckVersions(d);
  let rows: DeployRow[];
  try { rows = d.ledger.deploysInStates(STEPPED); } catch { return; }
  let busy = inflight.get(d.ledger);
  if (!busy) { busy = new Set(); inflight.set(d.ledger, busy); }
  const gate = busy;
  await Promise.all(rows.map(async (r) => {
    const key = `${r.project}:${r.env}`;
    if (gate.has(key)) return;
    gate.add(key);
    try {
      await stepRow(d, r.id);
    } catch (e) {
      event(d, "deploy_step", { id: r.id, ok: false, error: e instanceof Error ? e.message : "error" });
    } finally {
      gate.delete(key);
    }
  }));
}

/** Boot: the same pass. An approved row older than `startWithinMs` expires with zero host calls (review focus 2). */
export async function reconcileAtBoot(d: DeployRunnerDeps): Promise<void> {
  await stepAll(d);
}

class Ctx {
  constructor(readonly d: DeployRunnerDeps, readonly id: number) {}
  row(): DeployRow | undefined { return this.d.ledger.deployById(this.id); }
}

async function stepRow(d: DeployRunnerDeps, id: number): Promise<void> {
  const ctx = new Ctx(d, id);
  let forced: MachineFacts["job"] | undefined;
  for (let i = 0; i < MAX_CHAIN; i++) {
    const row = ctx.row();
    if (!row || FINAL_STATES.includes(row.state)) return;
    const host = d.registry.host(row.host);
    const target = d.registry.target(row.project, row.env);
    const cfg = d.cfg();
    const mDeps = machineDepsFor(d);
    const mrow = toMachineRow(row);
    const now = d.now();
    const hostRow = d.ledger.hostRow(row.host);
    const baseFacts: MachineFacts = {
      now, frozen: isFrozen(d), hostFrozen: hostRow?.frozen ?? false, samples: row.samples ?? [],
    };
    // An approved row past its start-by deadline expires before ANY host call (review focus 2).
    if (row.state === "approved") {
      const a0 = nextAction(mrow, baseFacts, cfg, mDeps);
      if (a0.do === "move") { await applyMove(d, row, a0); continue; }
    }
    if (row.state === "proposed") {
      const a0 = nextAction(mrow, baseFacts, cfg, mDeps);
      if (a0.do === "move") { await applyMove(d, row, a0); continue; }
      return;
    }
    if (!host || !target) return; // the registry lost the target: no fact, no action
    const facts: MachineFacts = { ...baseFacts };
    const since = metaOf(readStored(row)).unreachableSince;
    if (since !== undefined) facts.unreachableSince = since;
    const jobStep = (row.state === "deploying" && JOB_STEPS.includes(row.step ?? "pull")) || (row.state === "rolling_back" && (row.step ?? "rb_up") === "rb_up");
    if (jobStep) {
      const opId = opIdFor(row.id, row.step ?? "pull", Math.max(1, row.attempt));
      if (forced && forced.opId === opId) facts.job = forced;
      else {
        const j = await readJob(d, row, host, opId);
        if (j === "down") facts.hostReached = false;
        else if (j === "cut") return;
        else facts.job = j;
      }
    } else if (since !== undefined && row.state !== "needs_operator" && row.state !== "rollback_failed") {
      facts.hostReached = (await reach(d, row, host)) ? undefined : false;
      if (facts.hostReached === undefined) delete facts.unreachableSince;
    }
    const fresh = ctx.row();
    if (!fresh || fresh.state !== row.state) continue;
    const a = nextAction(toMachineRow(fresh), facts, cfg, mDeps);
    forced = undefined;
    switch (a.do) {
      case "wait": case "poll_job": return;
      case "move": await applyMove(d, fresh, a); continue;
      case "notice": await notice(d, fresh, a); continue;
      case "sample": if (!(await doSample(d, fresh, host, target))) return; continue;
      case "preflight": if (!(await doPreflight(d, fresh, host, target))) return; continue;
      case "start_job": {
        const r = await doStart(d, fresh, host, a);
        if (r === "wait") return;
        if (r === "refused") forced = { opId: a.opId, state: "failed", exit: 1 };
        continue;
      }
      default: return;
    }
  }
}

const isFrozen = (d: DeployRunnerDeps): boolean => readFreeze(d.ledger);

// ---- host facts ----

function patchStored(d: DeployRunnerDeps, id: number, fn: (s: Stored) => Stored, extra: DeployPatch = {}): boolean {
  const row = d.ledger.deployById(id);
  if (!row) return false;
  return d.ledger.patchDeploy(id, row.state, { ...extra, baseline: fn(readStored(row)) }, d.now());
}

function markReached(d: DeployRunnerDeps, id: number, ok: boolean): void {
  const row = d.ledger.deployById(id);
  if (!row) return;
  const since = metaOf(readStored(row)).unreachableSince;
  if (ok && since === undefined) return;
  if (!ok && since !== undefined) return;
  // The host answers again: the outage is over, so the stuck notice may be raised again by the next one (spec §10.4).
  if (ok) resolveItem(d, row, "deploy_stuck");
  patchStored(d, id, (s) => withMeta(s, ok ? { unreachableSince: undefined, stuckNoticed: undefined } : { unreachableSince: d.now() }));
}

/** Resolves the open deploy item of `kind` for this deploy (its key is the deploy id). Never throws. */
function resolveItem(d: DeployRunnerDeps, row: Pick<DeployRow, "id" | "project">, kind: string): void {
  try {
    for (const r of d.ledger.attentionRows(row.project, "deploy")) {
      if (r.kind === kind && r.key === `${row.id}` && r.resolvedAt === undefined) d.ledger.updateAttention(r.id, { resolvedAt: d.now() });
    }
  } catch { /* an item that cannot be resolved stays; the trail has the facts */ }
}

async function call(d: DeployRunnerDeps, host: HostEntry, verb: Verb, req: unknown): Promise<CallResult> {
  try {
    return await d.transport.call(host, verb, req as never);
  } catch (e) {
    return { ok: false, error: { kind: "spawn", detail: e instanceof Error ? e.message : String(e) } };
  }
}

/** A cheap read to learn whether the host answers again. */
async function reach(d: DeployRunnerDeps, row: DeployRow, host: HostEntry): Promise<boolean> {
  const r = await call(d, host, "version", { opId: stOpId(d) });
  const ok = r.ok && r.res.ok;
  markReached(d, row.id, ok);
  return ok;
}

/** The recorded job's state, read before anything starts. "down" = no answer; "cut" = a truncated answer (no fact). */
async function readJob(d: DeployRunnerDeps, row: DeployRow, host: HostEntry, opId: string): Promise<NonNullable<MachineFacts["job"]> | "down" | "cut"> {
  const r = await call(d, host, "job", { opId: stOpId(d), job: opId });
  if (!r.ok) { markReached(d, row.id, false); return "down"; }
  markReached(d, row.id, true);
  if (r.res.truncated || !r.res.ok) return "cut";
  const data = r.res.data;
  if (!isRec(data)) return "cut";
  const state = data.state;
  if (state !== "running" && state !== "done" && state !== "failed" && state !== "unknown") return "cut";
  if (state !== "unknown" && typeof data.opId === "string" && data.opId !== opId) return "cut";
  return {
    opId, state, ...(data.result !== undefined ? { result: data.result } : {}),
    ...(typeof data.exit === "number" ? { exit: data.exit } : {}),
  };
}

function cleanServices(raw: unknown): ServiceHealth[] {
  if (!Array.isArray(raw)) return [];
  const out: ServiceHealth[] = [];
  for (const s of raw) {
    if (!isRec(s) || typeof s.service !== "string" || typeof s.state !== "string") continue;
    const h = s.health;
    out.push({
      service: s.service, state: s.state, restarts: typeof s.restarts === "number" ? s.restarts : 0,
      ...(h === "healthy" || h === "unhealthy" || h === "starting" || h === "none" ? { health: h } : {}),
      ...(typeof s.image === "string" ? { image: s.image } : {}), ...(typeof s.revision === "string" ? { revision: s.revision } : {}),
      ...(Array.isArray(s.http)
        ? { http: s.http.filter(isRec).map((x) => ({
          url: String(x.url), ok: x.ok === true, ms: typeof x.ms === "number" ? x.ms : 0, ...(typeof x.status === "number" ? { status: x.status } : {}),
        })) }
        : {}),
    });
  }
  return out;
}

/** One health reading. undefined = the host did not answer (the caller marks it unreachable). */
async function takeSample(d: DeployRunnerDeps, row: DeployRow, host: HostEntry, target: DeployTarget): Promise<HealthSample | undefined> {
  const r = await call(d, host, "health", { opId: stOpId(d), project: row.manifest.project, services: row.manifest.services });
  if (!r.ok) { markReached(d, row.id, false); return undefined; }
  markReached(d, row.id, true);
  const at = d.now();
  if (!r.res.ok || r.res.truncated || !isRec(r.res.data)) return { at, reached: false, services: [] };
  const c = r.res.data.counters;
  const sample: HealthSample = { at, reached: true, services: cleanServices(r.res.data.services) };
  if (isRec(c) && typeof c.requests === "number" && typeof c.errors === "number") sample.counters = { requests: c.requests, errors: c.errors };
  if (target.healthUrl && d.probePublic) {
    try { sample.publicHealth = await d.probePublic(target.healthUrl); } catch { sample.publicHealth = { ok: false }; }
  }
  return sample;
}

async function doSample(d: DeployRunnerDeps, row: DeployRow, host: HostEntry, target: DeployTarget): Promise<boolean> {
  const s = await takeSample(d, row, host, target);
  if (!s) return false;
  const cur = d.ledger.deployById(row.id);
  if (!cur || cur.state !== row.state) return false;
  const keep = Math.max(1, d.cfg().samplesKeep);
  return d.ledger.patchDeploy(row.id, cur.state, { samples: [...(cur.samples ?? []), s].slice(-keep) }, d.now());
}

// ---- actions ----

const digestOf = (s: string): string => (s.includes("@") ? s.slice(s.lastIndexOf("@") + 1) : s);

function transition(d: DeployRunnerDeps, row: DeployRow, to: DeployState, patch: DeployPatch, extra: Record<string, unknown> = {}): boolean {
  if (!canTransition(row.state, to)) return false;
  const now = d.now();
  const full: DeployPatch = { ...patch, ...(FINAL_STATES.includes(to) ? { endedAt: now } : {}) };
  if (!d.ledger.transitionDeploy(row.id, [row.state], to, full, now)) return false;
  event(d, "deploy_state", { id: row.id, project: row.project, env: row.env, from: row.state, to, ...extra });
  clearNotices(d, row, to);
  return true;
}

/** The items a state change clears (spec §10.4): a step that ended is no longer slow; a rollback that is retried or closed
 *  is no longer failed; a final deploy is no longer stuck. `version_unconfirmed` clears only when the probe shows the sha. */
function clearNotices(d: DeployRunnerDeps, row: DeployRow, to: DeployState): void {
  resolveItem(d, row, "deploy_slow_step");
  if (row.state === "rollback_failed") resolveItem(d, row, "deploy_rollback_failed");
  if (FINAL_STATES.includes(to)) {
    resolveItem(d, row, "deploy_stuck");
    resolveItem(d, row, "deploy_rollback_failed");
  }
}

async function editCard(d: DeployRunnerDeps, id: number, ctx?: { armed?: boolean }): Promise<void> {
  try {
    const r = d.ledger.deployById(id);
    if (r) await d.cards.edit(r, ctx);
  } catch { /* a failed edit leaves old buttons; the state refuses a stale tap */ }
}

const OUTCOME_STATES: readonly DeployState[] = ["failed", "needs_operator", "rollback_failed", "rolled_back", "rolling_back", "expired"];

async function applyMove(d: DeployRunnerDeps, row: DeployRow, a: Extract<MachineAction, { do: "move" }>): Promise<void> {
  const now = d.now();
  const stored = readStored(row);
  const patch = a.patch ?? {};
  const meta: Partial<Meta> = {};
  for (const k of META_KEYS) if (k in patch) (meta as Record<string, unknown>)[k] = (patch as Record<string, unknown>)[k];
  const out: DeployPatch = {
    ...(a.step ? { step: a.step } : {}),
    ...(patch.attempt !== undefined ? { attempt: patch.attempt } : {}),
    ...(patch.restorePoint !== undefined ? { restorePoint: patch.restorePoint } : {}),
    baseline: withMeta(stored, meta),
  };
  // A new window starts after every sample taken so far: the boundary sample belongs to the window that just ended
  // (with a coarse clock it carries the same time as the new start, and must not be judged twice).
  if (typeof meta.windowStartedAt === "number" && row.samples) {
    const start = meta.windowStartedAt;
    out.samples = row.samples.filter((x) => x.at < start);
  }
  const outcome = patch.outcome ?? (OUTCOME_STATES.includes(a.to) ? a.reason : undefined);
  if (outcome !== undefined) out.outcome = outcome;
  if (!transition(d, row, a.to, out, { reason: a.reason, step: a.step })) return;
  await afterEnter(d, row, a.to);
  await editCard(d, row.id);
}

async function afterEnter(d: DeployRunnerDeps, before: DeployRow, to: DeployState): Promise<void> {
  const row = d.ledger.deployById(before.id);
  if (!row) return;
  try {
    if (to === "live") {
      setBelief(d, row, row.sha, { ...(liveDigests(d, row)), ...row.manifest.images }, before.state);
      await checkVersion(d, row);
    } else if (to === "rolled_back") {
      if (row.prevDigests) setBelief(d, row, row.prevSha, { ...liveDigests(d, row), ...row.prevDigests }, before.state);
    } else if (to === "rollback_failed") {
      raise(d, row, "deploy_rollback_failed", `Deploy #${row.id} of ${row.project}/${row.env}: the rollback failed`, row.outcome, "high");
    }
  } catch { /* the state move is the fact; the belief is rewritten by the next heartbeat adoption */ }
}

function liveDigests(d: DeployRunnerDeps, row: DeployRow): Record<string, string> {
  return readLive(d.ledger, row.project, row.env)?.digests ?? {};
}

function setBelief(d: DeployRunnerDeps, row: DeployRow, sha: string | undefined, digests: Record<string, string>, _from: DeployState): void {
  const now = d.now();
  const prev = readLive(d.ledger, row.project, row.env);
  const prevSha = prev && prev.sha !== "" ? prev.sha : row.prevSha;
  d.ledger.setMeta(liveMetaKey(row.project, row.env), { sha: sha ?? "", digests, deployId: row.id, at: now }, now);
  if (sha) {
    d.ledger.recordDeploySeen(row.project, row.folder, prevSha, sha, now, row.manifest.fromBranch, { env: row.env, by: "neo", deployId: row.id, digests });
  }
}

const versionShows = (seen: string, sha: string): boolean => seen.length >= 7 && (sha.startsWith(seen) || seen.startsWith(sha));

/** An open `version_unconfirmed` item clears when the version URL shows the sha, or a newer deploy took over (spec §10.4). */
async function recheckVersions(d: DeployRunnerDeps): Promise<void> {
  if (!d.fetchVersion) return;
  try {
    for (const project of d.ledger.attentionProjects("deploy")) {
      for (const item of d.ledger.attentionRows(project, "deploy")) {
        if (item.kind !== "version_unconfirmed" || item.resolvedAt !== undefined) continue;
        const dep = d.ledger.deployById(Number(item.key));
        if (!dep) { resolveItem(d, { id: Number(item.key), project }, "version_unconfirmed"); continue; }
        const live = readLive(d.ledger, dep.project, dep.env);
        if (live?.deployId !== undefined && live.deployId !== dep.id) { resolveItem(d, dep, "version_unconfirmed"); continue; }
        const target = d.registry.target(dep.project, dep.env);
        if (!target) continue;
        let seen: string | undefined;
        try { seen = await d.fetchVersion(target); } catch { seen = undefined; }
        if (seen !== undefined && versionShows(seen.trim(), dep.sha)) resolveItem(d, dep, "version_unconfirmed");
      }
    }
  } catch { /* a failed recheck leaves the item open */ }
}

async function checkVersion(d: DeployRunnerDeps, row: DeployRow): Promise<void> {
  const target = d.registry.target(row.project, row.env);
  if (!target || !d.fetchVersion) return;
  let seen: string | undefined;
  try { seen = await d.fetchVersion(target); } catch { seen = undefined; }
  if (seen === undefined) return;
  const s = seen.trim();
  if (versionShows(s, row.sha)) return;
  raise(d, row, "version_unconfirmed", `${row.project}/${row.env} still shows ${s.slice(0, 12)} after deploy #${row.id}`,
    "The health windows passed; the version URL still shows the old commit. Nothing was rolled back.", "low");
}

function raise(d: DeployRunnerDeps, row: DeployRow, kind: string, title: string, detail: string | undefined, severity: "high" | "normal" | "low"): void {
  try {
    d.raise?.({
      project: row.project, folder: row.folder, source: "deploy", kind, key: `${row.id}`, title,
      ...(detail ? { detail } : {}), severity,
    });
  } catch { /* an alert that cannot be raised is logged by the trail below */ }
  event(d, "deploy_notice", { id: row.id, kind, title });
}

async function notice(d: DeployRunnerDeps, row: DeployRow, a: Extract<MachineAction, { do: "notice" }>): Promise<void> {
  raise(d, row, a.kind === "stuck" ? "deploy_stuck" : "deploy_slow_step", a.text, undefined, "normal");
  patchStored(d, row.id, (s) => withMeta(s, a.kind === "stuck" ? { stuckNoticed: true } : { slowNoticed: true }));
}

async function doPreflight(d: DeployRunnerDeps, row: DeployRow, host: HostEntry, target: DeployTarget): Promise<boolean> {
  const cfg = d.cfg();
  const fail = async (text: string): Promise<boolean> => {
    if (transition(d, row, "failed", { outcome: text })) {
      event(d, "deploy_step", { id: row.id, step: "preflight", ok: false, reason: text });
      await editCard(d, row.id);
    }
    return true;
  };
  const r = await call(d, host, "status", { opId: stOpId(d), project: row.manifest.project });
  if (!r.ok) { markReached(d, row.id, false); return false; }
  markReached(d, row.id, true);
  if (r.res.truncated) return false; // a cut answer decides nothing; the start-by rule still applies
  if (!r.res.ok) {
    if (r.res.error?.code === "busy") return false;
    return fail(`The host refused the status call (${r.res.error?.code ?? "no reason"}). Nothing changed.`);
  }
  const data = r.res.data;
  const st = parseStatus(data);
  if (!st || !isRec(data)) return fail("The host's status answer cannot be read. Nothing changed.");
  if (st.host !== host.name || st.env !== host.env) {
    return fail(`The host reports itself as ${st.host ?? "?"}/${st.env ?? "?"}, not ${host.name}/${host.env}. Nothing changed.`);
  }
  if (versionBelow(r.res.shim.version, cfg.minShimVersion)) {
    return fail(`The deploy shim ${r.res.shim.version} is older than ${cfg.minShimVersion}. Nothing changed.`);
  }
  if (typeof data.diskFreeMb !== "number" || !Number.isFinite(data.diskFreeMb)) return fail("The host did not report free disk. Nothing changed.");
  if (data.diskFreeMb < cfg.minFreeDiskMb) return fail(`Free disk ${data.diskFreeMb} MB is below ${cfg.minFreeDiskMb} MB. Nothing changed.`);
  if (Array.isArray(data.locks) && data.locks.includes(row.manifest.project)) return false; // the host lock is held: wait
  if (row.policyHash !== undefined) {
    const accepted = d.policyHash(row.folder);
    if (accepted !== row.policyHash) return fail("The checks changed since the proposal; propose again. Nothing changed.");
  }
  const running: Record<string, string> = {};
  for (const s of st.projects[row.manifest.project]?.services ?? []) if (s.image) running[s.name] = s.image;
  const belief = liveDigests(d, row);
  const firstDeploy = Object.keys(belief).length === 0 || row.manifest.firstNeoDeploy;
  if (!firstDeploy && !row.breakGlass) {
    const lines: string[] = [];
    for (const [svc, want] of Object.entries(belief)) {
      const have = running[svc];
      if (have === undefined || digestOf(have) !== digestOf(want)) lines.push(`${svc}: running ${have ? digestOf(have).slice(0, 19) : "(none)"}, expected ${digestOf(want).slice(0, 19)}`);
    }
    if (lines.length > 0) return fail(`The host runs other images than Neo expects (${lines.join("; ")}). Nothing changed.`);
  }
  const prev: Record<string, string> = {};
  for (const svc of row.manifest.services) if (running[svc]) prev[svc] = running[svc];
  const first = await takeSample(d, row, host, target);
  const cur = d.ledger.deployById(row.id);
  if (!cur || cur.state !== "approved") return true;
  const base = withMeta({ ...readStored(cur), ...(first ? { first } : {}) }, { stepStartedAt: d.now(), slowNoticed: false });
  const ok = transition(d, cur, "deploying", {
    step: "pull", attempt: 1, startedAt: d.now(), baseline: base, ...(Object.keys(prev).length ? { prevDigests: prev } : {}),
  }, { reason: "preflight passed", step: "pull" });
  if (ok) await editCard(d, row.id);
  return true;
}

/** Writes the op id first, then makes the call. "wait": nothing started (no answer or busy). "refused": the host said no. */
async function doStart(d: DeployRunnerDeps, row: DeployRow, host: HostEntry, a: Extract<MachineAction, { do: "start_job" }>): Promise<"started" | "wait" | "refused"> {
  let stored = readStored(row);
  if (a.step === "up") {
    const target = d.registry.target(row.project, row.env);
    const second = target ? await takeSample(d, row, host, target) : undefined;
    if (second) stored = { ...stored, second, ...baselineOf(stored.first, second) };
  }
  stored = withMeta(stored, { stepStartedAt: d.now(), slowNoticed: false });
  const fresh = d.ledger.deployById(row.id);
  if (!fresh || fresh.state !== row.state) return "wait";
  const ops = fresh.ops ?? [];
  const wrote = d.ledger.patchDeploy(row.id, fresh.state, {
    ops: ops.includes(a.opId) ? ops : [...ops, a.opId], hostJob: a.opId, baseline: stored,
    ...(fresh.attempt < 1 ? { attempt: 1 } : {}),
  }, d.now());
  if (!wrote) return "wait";
  const r = await call(d, host, a.verb, a.req);
  event(d, "deploy_step", { id: row.id, step: a.step, opId: a.opId, ok: r.ok && r.res.ok });
  if (!r.ok) { markReached(d, row.id, false); return "wait"; }
  markReached(d, row.id, true);
  if (r.res.ok) return "started";
  if (r.res.error?.code === "busy") return "wait"; // a held lock or a rollout in progress: wait, never roll back
  return "refused";
}

// ---- the operator's answers on needs_operator / rollback_failed (AC 5.5.16) ----

export const OPERATOR_ACTIONS = ["keep_live", "handled", "rollback_app", "rollback_confirm", "retry_rollback"] as const;

function nextRbAttempt(row: DeployRow): number {
  const ops = new Set(row.ops ?? []);
  let n = 1;
  while (ops.has(opIdFor(row.id, "rb_up", n))) n++;
  return n;
}

/** The runner's `answer` calls this after the admin and the hash checks. */
export async function operatorAnswer(
  d: DeployRunnerDeps, row: DeployRow, a: CardAnswer, armed: Map<number, { at: number; by: string }>,
): Promise<{ ok: boolean; text: string }> {
  const no = (text: string) => ({ ok: false, text });
  const by = `${a.surface}:${a.by}`;
  const now = d.now();
  const resolved = (action: string, to: DeployState) => event(d, "deploy_resolved", { id: row.id, action, to, by, ref: a.ref });
  switch (a.action) {
    case "keep_live": {
      if (row.state !== "needs_operator") return no(`Deploy #${row.id} is ${row.state}; nothing to keep.`);
      if (!transition(d, row, "live", { outcome: `kept live by ${by}` })) return no(`Deploy #${row.id} changed state first.`);
      resolved("keep_live", "live");
      await afterEnter(d, row, "live");
      await editCard(d, row.id);
      return { ok: true, text: `Deploy #${row.id} is kept as the live version.` };
    }
    case "handled": {
      if (row.state !== "needs_operator" && row.state !== "rollback_failed") return no(`Deploy #${row.id} is ${row.state}; nothing to hand over.`);
      if (!transition(d, row, "failed", { outcome: `handled by ${by}` })) return no(`Deploy #${row.id} changed state first.`);
      resolved("handled", "failed");
      await editCard(d, row.id);
      return { ok: true, text: `Deploy #${row.id} is closed as handled by you. The next host check adopts what runs.` };
    }
    case "rollback_app": {
      if (row.state !== "needs_operator") return no(`Deploy #${row.id} is ${row.state}; nothing to roll back.`);
      if (!row.prevDigests || Object.keys(row.prevDigests).length === 0) return no("There are no previous images to roll back to.");
      armed.set(row.id, { at: now, by });
      await editCard(d, row.id, { armed: true });
      return { ok: true, text: `Rollback armed for deploy #${row.id}. The app returns to its previous images over the migrated database. Tap Confirm within ${Math.round(d.cfg().breakGlassConfirmMs / 60_000)} min.` };
    }
    case "rollback_confirm": {
      if (row.state !== "needs_operator") return no(`Deploy #${row.id} is ${row.state}; nothing to roll back.`);
      const arm = armed.get(row.id);
      if (!arm || arm.by !== by) return no("Tap Roll back app first, then Confirm.");
      armed.delete(row.id);
      if (now - arm.at > d.cfg().breakGlassConfirmMs) return no("The Confirm came too late. Tap Roll back app again.");
      const attempt = nextRbAttempt(row);
      const base = withMeta(readStored(row), { windowStartedAt: undefined, stepStartedAt: undefined, slowNoticed: false });
      if (!transition(d, row, "rolling_back", { step: "rb_up", attempt, baseline: base, outcome: `manual rollback (break-glass) by ${by}` }, { reason: "operator rollback" })) {
        return no(`Deploy #${row.id} changed state first.`);
      }
      event(d, "break_glass", { id: row.id, project: row.project, env: row.env, by, ref: a.ref, action: "rollback_app" });
      resolved("rollback_app", "rolling_back");
      await editCard(d, row.id);
      return { ok: true, text: `Rolling back deploy #${row.id}.` };
    }
    case "retry_rollback": {
      if (row.state !== "rollback_failed") return no(`Deploy #${row.id} is ${row.state}; nothing to retry.`);
      const attempt = nextRbAttempt(row);
      const base = withMeta(readStored(row), { windowStartedAt: undefined, stepStartedAt: undefined, slowNoticed: false });
      if (!transition(d, row, "rolling_back", { step: "rb_up", attempt, baseline: base }, { reason: "retry rollback" })) {
        return no(`Deploy #${row.id} changed state first.`);
      }
      resolved("retry_rollback", "rolling_back");
      await editCard(d, row.id);
      return { ok: true, text: `Retrying the rollback of deploy #${row.id}.` };
    }
    default:
      return no("That action is not a deploy resolution.");
  }
}
