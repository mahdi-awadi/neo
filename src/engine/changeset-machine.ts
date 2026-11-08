/**
 * The change-set state machine as pure functions (W6, ADR-0103; spec §3.6, §5.5, §5.6, §5.11, §5.12, §5.13).
 *
 * `CHANGESET_TRANSITIONS` and `LEG_TRANSITIONS` are the whole tables of spec §5.5; `nextActions` is the only place the
 * leg hold, the failure pause, the leg gate, the live rule, the regression watch and the done rule live. It reads rows
 * and fresh facts and answers with a list of actions; the runner carries each out with a ledger compare-and-set. Nothing
 * here does I/O, reads a clock or throws.
 *
 * Fail closed: every move is checked against the tables (a move that is not in a table becomes a `wait`); a missing
 * fact never queues a leg, never gives `ready` or `live`, and never ends a change-set. One tick moves a leg at most
 * one step, so a todo that ended while its leg was still `queued` first moves the leg to `running`.
 *
 * Idempotence: `decide`, `propose` and `notice` are repeated on every tick while their cause stands. The runner keeps
 * them to one by (kind, ref) (decisions), by the open deploy (proposals) and by item key (notices).
 */
import type { ChangesetsCfg } from "./changeset-cfg";
import type {
  ChangesetKind, ChangesetState, GateRecord, LegDecisionWhy, LegRole, LegState, LiveFact,
} from "./changeset-types";
import type { Environment } from "./deploy-types";
import type { TodoStatus } from "./ledger";
import type { OrderVerdict } from "./verdict";
import { FINAL_CHANGESET_STATES } from "./changeset-types";

/** Spec §5.5, change-set table. A pair not listed is refused. Final states have no way out. */
export const CHANGESET_TRANSITIONS: Readonly<Record<ChangesetState, readonly ChangesetState[]>> = {
  proposed: ["running", "rejected", "expired", "superseded", "cancelled"],
  running: ["needs_operator", "done", "cancelled"],
  needs_operator: ["running", "done", "cancelled"],
  done: [], cancelled: [], rejected: [], expired: [], superseded: [],
};

/** Spec §5.5, leg table. `live` is final except `live → ready` (a regression). */
export const LEG_TRANSITIONS: Readonly<Record<LegState, readonly LegState[]>> = {
  held: ["queued", "paused", "cancelled"],
  queued: ["running", "failed", "cancelled"],
  running: ["checking", "ready", "live", "failed"],
  checking: ["ready", "failed"],
  ready: ["live"],
  live: ["ready"],
  failed: ["queued", "skipped", "cancelled"],
  paused: ["held", "cancelled"],
  skipped: [], cancelled: [],
};

export function canMoveChangeset(from: ChangesetState, to: ChangesetState): boolean {
  return (CHANGESET_TRANSITIONS[from] ?? []).includes(to);
}
export function canMoveLeg(from: LegState, to: LegState): boolean {
  return (LEG_TRANSITIONS[from] ?? []).includes(to);
}

/** The part of the change-set row (ledger v25) the machine reads. The real row satisfies it structurally. */
export interface MachineChangeset {
  id: number;
  state: ChangesetState;
  kind: ChangesetKind;
  /** The target environments, dev to prod. */
  envs: readonly Environment[];
  createdAt: number;
}
/** The part of the leg row the machine reads. */
export interface MachineLeg {
  id: number;
  key: string;
  seq: number;
  role: LegRole;
  after: readonly string[];
  state: LegState;
  noChange?: boolean;
  /** When the leg turned `ready` (the not-live notice counts from here). */
  readyAt?: number;
}
/** What a `leg` action may write besides the state. */
export interface LegPatch {
  noChange?: boolean; headSha?: string; orderId?: string; verificationId?: number;
}

export interface LegFacts {
  todo?: { id: number; status: TodoStatus; orderId?: string; verdict?: OrderVerdict; headSha?: string; verificationId?: number };
  gate?: { state: "pending" | "pass" | "fail" | "coverage"; record?: GateRecord; reason?: string };
  live: LiveFact[];                                        // one per target environment
  changed?: string[];                                      // real paths the leg's commits changed (base..head)
  decision?: LegDecisionWhy;                               // an open leg decision
}

export type CsAction =
  | { do: "queue"; leg: string }
  | { do: "leg"; leg: string; to: LegState; reason: string; patch?: LegPatch }
  | { do: "gate"; leg: string }
  | { do: "decide"; leg: string; why: LegDecisionWhy; env?: Environment; detail: string }
  | { do: "propose"; leg: string; env: Environment }
  | { do: "set"; to: ChangesetState; reason: string }
  | { do: "notice"; leg: string; env: Environment }
  | { do: "wait"; why: string; leg?: string };

export type MachineCfg = Pick<ChangesetsCfg, "proposalTtlMs" | "notLiveNoticeHours" | "proposeDeploys">;

const HOUR_MS = 3_600_000;
const NO_FACTS: LegFacts = { live: [] };
const PROVIDER_SIDE: readonly LegRole[] = ["provider", "expand", "contract"];

/** The one guard: a move not in the table is a wait, never an action. */
function legMove(l: MachineLeg, to: LegState, reason: string, patch?: LegPatch): CsAction {
  if (!canMoveLeg(l.state, to)) return { do: "wait", why: `refused ${l.state} -> ${to}: ${reason}`, leg: l.key };
  return patch ? { do: "leg", leg: l.key, to, reason, patch } : { do: "leg", leg: l.key, to, reason };
}
function setMove(cs: MachineChangeset, to: ChangesetState, reason: string): CsAction {
  if (!canMoveChangeset(cs.state, to)) return { do: "wait", why: `refused ${cs.state} -> ${to}: ${reason}` };
  return { do: "set", to, reason };
}

/** Keys of every leg downstream of a leg in `from` (transitively, by `after`). */
export function downstreamOf(legs: readonly MachineLeg[], from: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of legs) {
      if (out.has(l.key)) continue;
      if (l.after.some((k) => from.has(k) || out.has(k))) { out.add(l.key); grew = true; }
    }
  }
  return out;
}

const satisfied = (l: MachineLeg): boolean => l.state === "skipped" || (l.state === "live");

function envOk(f: LiveFact | undefined): boolean {
  return !!f && (f.state === "live" || f.state === "not_applicable");
}
function factFor(f: LegFacts, env: Environment): LiveFact | undefined {
  return f.live.find((x) => x.env === env);
}

/** The environment a `live` leg now regresses in (a commit without it is shown there), else undefined. A confirmation never regresses. */
function regressedEnv(cs: MachineChangeset, l: MachineLeg, f: LegFacts): Environment | undefined {
  if (l.state !== "live" || l.noChange) return undefined;
  return cs.envs.find((e) => {
    const fact = factFor(f, e);
    return fact?.state === "not_live" && fact.source !== "confirm";
  });
}

/** What a leg does on this tick (never more than one table step). `held` is handled by the caller. */
function legStep(cs: MachineChangeset, l: MachineLeg, f: LegFacts, cfg: MachineCfg, now: number): CsAction[] {
  const t = f.todo;
  switch (l.state) {
    case "queued": {
      if (!t) return [];
      if (t.status === "failed" || t.status === "cancelled") return [legMove(l, "failed", `the todo ${t.status}`)];
      if (t.status === "running" || t.status === "awaiting-acceptance" || t.status === "done") {
        return [legMove(l, "running", t.status === "done" ? "the todo ended" : "the todo runs")];
      }
      return [];
    }
    case "running": {
      if (!t) return [];
      if (t.status === "failed" || t.status === "cancelled") return [legMove(l, "failed", `the todo ${t.status}`)];
      if (t.status !== "done") return [];     // queued, retry, waiting, running, awaiting-acceptance: the leg stays running
      const patch: LegPatch = {
        ...(t.orderId ? { orderId: t.orderId } : {}), ...(t.headSha ? { headSha: t.headSha } : {}),
        ...(t.verificationId !== undefined ? { verificationId: t.verificationId } : {}),
      };
      if (t.verdict === "no_change_needed") return [legMove(l, "live", "no change needed", { ...patch, noChange: true })];
      if (t.verdict === "ready") {
        return PROVIDER_SIDE.includes(l.role)
          ? [legMove(l, "checking", "ready; the leg gate runs", patch)]
          : [legMove(l, "ready", "ready", patch)];
      }
      return [legMove(l, "failed", `the order ended ${t.verdict ?? "with no verdict"}`)];
    }
    case "checking": {
      const g = f.gate;
      if (!g) return [{ do: "gate", leg: l.key }];
      if (g.state === "pass") return [legMove(l, "ready", "the leg gate passed")];
      if (g.state === "fail") return [legMove(l, "failed", g.reason ?? "a contract cell failed")];
      if (g.state === "coverage") {
        return f.decision === "coverage" ? []
          : [{ do: "decide", leg: l.key, why: "coverage", detail: g.reason ?? "the contract leg has unchecked consumers" }];
      }
      return [];                              // pending: the cells run in the background
    }
    case "ready": {
      if (cs.envs.length > 0 && cs.envs.every((e) => envOk(factFor(f, e)))) return [legMove(l, "live", "live in every target environment")];
      const out: CsAction[] = [];
      let prevOk = true;
      let proposed = false;
      for (const env of cs.envs) {
        const fact = factFor(f, env);
        if (envOk(fact)) continue;
        if (fact?.source === "confirm") out.push({ do: "decide", leg: l.key, why: "confirm", env, detail: `Neo cannot see ${env}; confirm it is live` });
        if (cfg.proposeDeploys && prevOk && !proposed && fact?.source === "belief") {
          out.push({ do: "propose", leg: l.key, env });
          proposed = true;
        }
        if (cfg.notLiveNoticeHours > 0 && l.readyAt !== undefined && now - l.readyAt >= cfg.notLiveNoticeHours * HOUR_MS) {
          out.push({ do: "notice", leg: l.key, env });
        }
        prevOk = false;
      }
      return out;
    }
    case "live": {
      const bad = regressedEnv(cs, l, f);
      if (bad === undefined) return [];
      return [
        legMove(l, "ready", `a regression in ${bad}`),
        { do: "decide", leg: l.key, why: "regressed", env: bad, detail: `${bad} shows a commit without this leg` },
      ];
    }
    case "failed":
      return f.decision === undefined
        ? [{ do: "decide", leg: l.key, why: "failed", detail: "the leg failed" }] : [];
    default:
      return [];
  }
}

/**
 * All the actions for one change-set on one tick. A final change-set gets none. A `proposed` one only expires
 * (the operator's tap is the only way out of `proposed` into `running`).
 */
export function nextActions(cs: MachineChangeset, legs: readonly MachineLeg[], facts: ReadonlyMap<string, LegFacts>,
  cfg: MachineCfg, now: number): CsAction[] {
  if (FINAL_CHANGESET_STATES.includes(cs.state)) return [];
  if (cs.state === "proposed") {
    return cfg.proposalTtlMs > 0 && now - cs.createdAt >= cfg.proposalTtlMs
      ? [setMove(cs, "expired", "no answer in time")] : [];
  }
  if (cs.state !== "running" && cs.state !== "needs_operator") return [];

  const ordered = [...legs].sort((a, b) => a.seq - b.seq || a.key.localeCompare(b.key));
  const byKey = new Map(ordered.map((l) => [l.key, l]));
  const failed = new Set(ordered.filter((l) => l.state === "failed").map((l) => l.key));
  const down = downstreamOf(ordered, failed);
  const out: CsAction[] = [];
  let regress = false;
  // A leg that regresses on this tick is no longer satisfied for the legs it holds (§5.12), even though its row still says `live`.
  const regressed = new Set(ordered.filter((l) => regressedEnv(cs, l, facts.get(l.key) ?? NO_FACTS) !== undefined).map((l) => l.key));
  const done = (l: MachineLeg): boolean => satisfied(l) && !regressed.has(l.key);

  for (const l of ordered) {
    const f = facts.get(l.key) ?? NO_FACTS;
    if (l.state === "held") {
      if (down.has(l.key)) { out.push(legMove(l, "paused", "a leg it depends on failed")); continue; }
      const upstream = l.after.map((k) => byKey.get(k));
      const before = ordered.filter((o) => o.seq < l.seq);
      if (upstream.every((u) => !!u && done(u)) && before.every(done)) out.push({ do: "queue", leg: l.key });
      continue;
    }
    if (l.state === "paused") {
      if (!down.has(l.key)) out.push(legMove(l, "held", "the failure it waited on is gone"));
      continue;
    }
    const acts = legStep(cs, l, f, cfg, now);
    if (acts.some((a) => a.do === "decide" && a.why === "regressed")) regress = true;
    out.push(...acts);
  }

  const openDecision = ordered.some((l) => (facts.get(l.key) ?? NO_FACTS).decision !== undefined);
  if (ordered.length > 0 && !regress && ordered.every(satisfied)) {
    out.push(setMove(cs, "done", "every leg is live or skipped"));
  } else if (cs.state === "running" && openDecision) {
    out.push(setMove(cs, "needs_operator", "a leg decision is open"));
  } else if (cs.state === "needs_operator" && !openDecision) {
    out.push(setMove(cs, "running", "no leg decision is open"));
  }
  return out;
}

/**
 * A cancelled change-set starts nothing, yet a leg that was `running` or `checking` at the cancel still ends (§5.13): its
 * result is recorded (the order's head, the gate), and only that. The leg moves and the gate run; no queue, no decision,
 * no proposal, no notice and no change-set move.
 */
export function recordActions(cs: MachineChangeset, legs: readonly MachineLeg[], facts: ReadonlyMap<string, LegFacts>,
  cfg: MachineCfg, now: number): CsAction[] {
  if (cs.state !== "cancelled") return [];
  const out: CsAction[] = [];
  for (const l of [...legs].sort((a, b) => a.seq - b.seq || a.key.localeCompare(b.key))) {
    if (l.state !== "running" && l.state !== "checking") continue;
    out.push(...legStep(cs, l, facts.get(l.key) ?? NO_FACTS, cfg, now).filter((a) => a.do === "leg" || a.do === "gate"));
  }
  return out;
}

/**
 * The leg moves of a cancel (§5.13): `held`, `paused`, `queued` and `failed` legs become `cancelled` (the runner
 * cancels a queued leg's todo); `running`, `checking`, `ready` and `live` legs are untouched.
 */
export function cancelActions(legs: readonly MachineLeg[]): CsAction[] {
  return legs
    .filter((l) => l.state === "held" || l.state === "paused" || l.state === "queued" || l.state === "failed")
    .map((l) => legMove(l, "cancelled", "the change-set was cancelled"));
}
