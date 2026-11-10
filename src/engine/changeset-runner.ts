/**
 * The change-set runner (W6 T14, ADR-0103; spec §5, §6, §7.6-§7.8, §8). It carries out what the pure machine
 * (`changeset-machine.ts`) decides: create and the hash-bound approval card, the tick (single-flight, never throws, every
 * move a ledger compare-and-set plus one event), leg queueing through the todo queue (one open todo per leg: the unique
 * index in the ledger means a crash never queues twice), the leg gate (compatibility cells through `hub.verifyCell`, at
 * most `maxCellsPerRun` per gate), the engine decisions and their two handlers, retry, cancel, the regression watch, the
 * run-time split, handoff files, and the ready-leg deploy proposals. It also builds the real `compat` dep of the W5 deploy
 * runner (`createDeployCompat`).
 *
 * Neo never pushes, merges, tags or deploys: the only git calls are reads, `fetch`, `ls-remote` and the local-exclude
 * append the handoff writer makes; the only deploy call is `DeployRunner.propose` with `{ kind: "engine" }` (a card, not
 * a deploy). Fail closed: a missing fact is never `live`, never `ready`, never `done`.
 *
 * Seams beyond spec §3.10, all injected: `queue.submit` (T22 wraps `TodoQueue.submit` with the dispatch deps and the chat),
 * `plan` (the file-system and policy reads `planChangeset` needs). The runner keeps no state between ticks except the
 * single-flight flag, the in-flight gate promises and a bounded memo of git diffs keyed by (base, head).
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import EN_CONSOLE from "../frontends/web/locales/en/console.json";
import type { AcceptanceItem } from "./acceptance";
import { raise } from "./attention";
import { CATALOG_NAME_RE } from "./catalog";
import type { ChangesetsCfg } from "./changeset-cfg";
import { canMoveLeg, downstreamOf, nextActions, cancelActions, recordActions, type CsAction, type LegFacts } from "./changeset-machine";
import { planChangeset, unordered, type CreateRequest, type PlanCtx } from "./changeset-plan";
import { csCardView, csResultLine, csThreadLine, type CsFacts, type CsLegFacts, type CsLine, type CsMove } from "./changeset-text";
import {
  CHANGESET_KINDS, FINAL_CHANGESET_STATES, LEG_ROLES, type ChangesetPlan, type GateRecord, type LegDecisionWhy, type LegRole, type LiveFact,
  type PlannedLeg,
} from "./changeset-types";
import type { ContractText } from "./contracts";
import type { DeployCompat, CompatCellPlan, DeployRunner } from "./deploy-runner";
import { ENVIRONMENTS, OPEN_STATES, ACTIVE_STATES, type Environment } from "./deploy-types";
import {
  closeEngineDecision, engineText, openEngineDecision, raiseEngineDecision, registerEngineHandler, type Catalogue, type EngineAnswer,
  type EngineCard, type EngineDecisionDeps,
} from "./engine-decisions";
import { faults } from "./fault";
import type { GitRead } from "./git-read";
import { handoffRel, handoffText, removeHandoff, writeHandoff, type HandoffInput, type HandoffIo } from "./handoff";
import type { Cause, ChangesetRow, Ledger, LegPatch, LegRow } from "./ledger";
import { deployedVersion, legLive, liveBelief, liveSourceFor, type LiveDeps } from "./live-facts";
import { ORDER_SIZES, type OrderSize } from "./order-size";
import type { ProjectRegistry } from "./project-registry";
import type { ContractsCfg } from "./verify-cfg";
import type { VerifyHub } from "./verify-hub";
import type { CellInput } from "./verify";
import type { WorkKind } from "./verdict";

// ---------------------------------------------------------------------------------------------------------
// Public shapes

export type CsCaller =
  | { kind: "company"; sessionId?: string; orderId?: string; customerDriven: boolean; cause?: Cause }
  | { kind: "operator"; by: string };

/** What the runner hands the todo queue for a leg. T22 wraps `TodoQueue.submit` (adding the dispatch deps and the chat). */
export interface LegSubmit {
  project: string; brief: string; workClass: "interactive" | "background"; cause?: Cause;
  engineSize: OrderSize; workKind: WorkKind; acceptance: AcceptanceItem[]; changesetLegId: number;
}
export interface LegQueue { submit(p: LegSubmit): Promise<unknown>; retry(id: number): string; cancel(id: number): string }

export interface ChangesetView { list: CsFacts[]; sheet?: CsFacts; legs?: LegRow[] }
export interface ChangesetRunner {
  create(raw: unknown, c: CsCaller): Promise<{ ok: true; id: number; text: string } | { ok: false; text: string }>;
  /** Single-flight; never throws. */
  tick(): Promise<void>;
  status(id?: number): ChangesetView;
  /** Operator or company cancel. The tool restricts the company to a `proposed` one. */
  cancel(id: number, by: string): { ok: boolean; text: string };
  retryLeg(id: number, key: string, by: string): Promise<{ ok: boolean; text: string }>;
  /** The operator says a ready leg is live in an environment (any source; `/changeset confirm`, W6 edge 16). */
  confirmLeg(id: number, key: string, env: string, by: string): { ok: boolean; text: string };
  /** Resolves when no background gate is running (tests, shutdown). */
  idle(): Promise<void>;
}

export interface ChangesetRunnerDeps {
  ledger: Ledger;
  registry: Pick<ProjectRegistry, "graph" | "target" | "targets">;
  queue: LegQueue;
  hub: Pick<VerifyHub, "verifyCell">;
  deploy?: Pick<DeployRunner, "propose">;
  live: LiveDeps;
  git: GitRead;
  handoff: HandoffIo;
  decisions: EngineDecisionDeps;
  say: (text: string, cause?: Cause, priority?: "normal" | "result") => void;
  cfg: () => ChangesetsCfg;
  contracts: () => ContractsCfg;
  now: () => number;
  /** The reads `planChangeset` needs beyond the graph and the registry. */
  plan: () => Pick<PlanCtx, "resolve" | "policy" | "realPath" | "acceptance">;
}

// ---------------------------------------------------------------------------------------------------------
// Small pure helpers

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const HASH = 12;
const HOUR_MS = 3_600_000;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ENV_RANK = (e: Environment): number => ENVIRONMENTS.indexOf(e);
const isEnv = (s: string): s is Environment => (ENVIRONMENTS as readonly string[]).includes(s);

export const approvalRef = (cs: Pick<ChangesetRow, "id" | "planHash">): string => `${cs.id}:${cs.planHash.slice(0, HASH)}`;
/** The ref of a leg decision (spec §5.11, §5.12, §8). */
export function legDecisionRef(id: number, key: string, why: LegDecisionWhy, env?: Environment): string {
  if (why === "failed") return `${id}:${key}:failed`;
  if (why === "coverage") return `${id}:contract:coverage`;
  if (why === "split") return `${id}:${key}:split`;
  return `${id}:${key}:${why}:${env}`;
}
export function parseLegRef(ref: string): { id: number; key: string; why: LegDecisionWhy; env?: Environment } | undefined {
  const m = /^(\d{1,15}):(.+):(failed|coverage|split|(confirm|regressed):([a-z]+))$/.exec(ref);
  if (!m) return undefined;
  const id = Number(m[1]);
  if (!Number.isSafeInteger(id)) return undefined;
  if (m[4]) return isEnv(m[5]!) ? { id, key: m[2]!, why: m[4] as LegDecisionWhy, env: m[5] as Environment } : undefined;
  return { id, key: m[2]!, why: m[3] as LegDecisionWhy };
}

/** Pure: a gate record to the state the machine reads (spec §5.10, §7.7). */
export function evaluateGate(role: LegRole, rec: GateRecord): NonNullable<LegFacts["gate"]> {
  const fail = rec.cells.find((c) => c.result === "fail");
  if (fail) {
    const at = fail.sha ? ` live at ${fail.sha.slice(0, 7)}` : "";
    return { state: "fail", record: rec, reason: `${fail.consumer},${at} in ${fail.env}, fails its contract checks against this contract` };
  }
  if (role !== "contract") return { state: "pass", record: rec };
  const gaps = gateGaps(rec);
  if (gaps.length === 0) return { state: "pass", record: rec };
  return { state: "coverage", record: rec, reason: gaps.map((g) => `${g.consumer} in ${g.env}: ${g.reason ?? g.result}`).join("; ") };
}
/** The cells a contract leg still needs: not a pass, not "does not run there", not confirmed. */
export function gateGaps(rec: GateRecord): GateRecord["cells"] {
  return rec.cells.filter((c) => c.result !== "pass" && c.result !== "not_applicable" && !rec.confirmed.some((x) => x.consumer === c.consumer && x.env === c.env));
}

const REQUEST = z.object({
  title: z.string().min(3).max(120),
  kind: z.enum(CHANGESET_KINDS),
  apis: z.array(z.string().regex(CATALOG_NAME_RE)).min(1).max(5),
  envs: z.array(z.enum(ENVIRONMENTS)).min(1).max(3).optional(),
  legs: z.array(z.object({
    project: z.string().min(1).max(200),
    role: z.enum(LEG_ROLES),
    task: z.string().min(40),
    size: z.enum(ORDER_SIZES).optional(),
    workKind: z.enum(["feature", "bug", "chore", "ui", "migration", "contract"]).optional(),
    touches: z.array(z.string().min(1).max(300)).max(50).optional(),
    acceptance: z.unknown().optional(),
  }).strict()).min(2),
}).strict();

/** Step text of a card line: arrays joined, "a|b" pairs of `affected` through the catalogue. */
function lineText(cat: Catalogue, l: CsLine): string {
  const p: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(l.params)) {
    if (!Array.isArray(v)) { p[k] = v; continue; }
    p[k] = k === "items" && l.key === "cs.card.affected"
      ? v.map((x) => { const [project = "", via = ""] = x.split("|"); return engineText(cat, "cs.card.affectedItem", { project, via }); }).join(", ")
      : v.join(", ");
  }
  return engineText(cat, l.key, p);
}

// ---------------------------------------------------------------------------------------------------------
// Live helpers shared by the runner and the compat dep

const EN_CATALOGUE = EN_CONSOLE as unknown as Catalogue;

export interface LiveEnv {
  ledger: Ledger;
  registry: Pick<ProjectRegistry, "graph" | "target" | "targets">;
  git: GitRead;
}
async function hasRemote(g: GitRead, folder: string): Promise<boolean> {
  const r = await g.git(folder, ["remote"]);
  return r.ok && r.out.trim() !== "";
}
async function currentBranch(g: GitRead, folder: string): Promise<string | undefined> {
  const r = await g.git(folder, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const b = r.ok ? r.out.trim() : "";
  return b && b !== "HEAD" ? b : undefined;
}
/** The base branch of a repository, by the scan's rule: the target's `fromBranch`, else the remote's default branch, else
 *  `main` or `master` when the remote has it, else the checked-out branch. Never the checked-out branch first: a folder on
 *  `dev` must not make a push of `dev` look live (W6 review). */
async function baseBranchOf(g: GitRead, folder: string, fromBranch?: string): Promise<string | undefined> {
  if (fromBranch) return fromBranch;
  const head = await g.git(folder, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const dflt = head.ok ? head.out.trim().replace(/^origin\//, "") : "";
  if (dflt) return dflt;
  for (const b of ["main", "master"]) {
    const r = await g.git(folder, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}^{commit}`]);
    if (r.ok && r.out.trim()) return b;
  }
  return currentBranch(g, folder);
}
async function sourceFor(e: LiveEnv, project: string, folder: string, env: Environment) {
  const facts = () => ({
    registry: e.registry, type: e.registry.graph().entry(project)?.entry.type,
    legacyProbe: e.ledger.getMeta(`deploy:${project}`) !== undefined,
  });
  // The pure precedence rule tells us whether remote discovery can affect the result.
  // Explicit sources need no Git process; fallback discovery remains fresh on every read.
  const current = facts();
  const withoutRemote = liveSourceFor(project, env, { ...current, hasRemote: false });
  const withRemote = liveSourceFor(project, env, { ...current, hasRemote: true });
  if (withoutRemote === withRemote) return withoutRemote;
  const remote = await hasRemote(e.git, folder);
  // A target, component type or probe can change while Git is being read.
  return liveSourceFor(project, env, { ...facts(), hasRemote: remote });
}
/** The commit a project runs in an environment, when Neo can see it. `na`: it does not run there. As a `provider` (the contract it
 *  serves is the baseline of a leg or a cell), a library is live at its newest release tag and a project Neo cannot probe at the
 *  commit the operator confirmed; as a consumer those stay `unknown`, which the contract gate reports as a gap to confirm. */
export async function liveShaOf(e: LiveEnv, project: string, folder: string, env: Environment, as: "provider" | "consumer" = "consumer"): Promise<{ sha: string } | "na" | "unknown"> {
  const source = await sourceFor(e, project, folder, env);
  if (source === "none") return "na";
  if (source === "belief" || source === "probe") {
    const v = liveBelief(e.ledger, project, env) ?? deployedVersion(e.ledger, project, env);
    return v ? { sha: v.sha } : "unknown";
  }
  if (source === "release" && as === "provider") {
    // A library: the newest release tag's commit (sorted by date, then by version name for tags made in one second).
    const r = await e.git.git(folder, ["for-each-ref", "--sort=-v:refname", "--sort=-creatordate", "--count=1", "--format=%(*objectname) %(objectname)", "refs/tags"]);
    const sha = r.ok ? r.out.trim().split(/\s+/).find((x) => SHA_RE.test(x)) : undefined;
    return sha ? { sha } : "unknown";
  }
  if (source === "confirm" && as === "provider") {
    // The commit the operator confirmed live: the newest leg of the project with a confirmation in this environment.
    for (const leg of e.ledger.legsOfProject(project)) {
      if (leg.headSha && SHA_RE.test(leg.headSha) && leg.live?.some((f) => f.env === env && f.source === "confirm" && f.state === "live")) return { sha: leg.headSha };
    }
    return "unknown";
  }
  if (source === "remote") {
    const base = await baseBranchOf(e.git, folder, e.registry.target(project, env)?.fromBranch);
    const r = base ? await e.git.git(folder, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`]) : undefined;
    const sha = r?.ok ? r.out.trim() : "";
    return SHA_RE.test(sha) ? { sha } : "unknown";
  }
  return "unknown";
}
/** A contract file at a commit, bounded; undefined when absent or too large. */
export async function contractAt(g: GitRead, folder: string, sha: string, path: string, maxBytes: number): Promise<string | undefined> {
  if (!SHA_RE.test(sha)) return undefined;
  const spec = `${sha}:${path}`;
  const size = await g.git(folder, ["cat-file", "-s", spec]);
  if (!size.ok || !(Number(size.out.trim()) <= maxBytes)) return undefined;
  const r = await g.git(folder, ["show", spec]);
  return r.ok ? r.out : undefined;
}
export function contractText(api: string, type: ContractText["type"], project: string, sha: string, path: string, text: string): ContractText {
  return { api, type, project, sha, path, text, hash: sha256(text) };
}

// ---------------------------------------------------------------------------------------------------------
// The compat dep of the W5 deploy runner (spec §7.8)

export interface DeployCompatDeps extends LiveEnv {
  hub: Pick<VerifyHub, "freezeAt" | "verifyCell">;
  /** `catalog.enabled`. */
  catalogEnabled: () => boolean;
  contracts: () => ContractsCfg;
}
const PLAN_MEMO_MAX = 200;
/** The real `compat` dep: `plan` lists the cells a proposal needs and remembers their inputs; `run` runs one (cached rows are the
 *  deploy runner's own read). A restart loses the inputs: a cell of a row left `checking` is then `unavailable`, never a pass. */
export function createDeployCompat(d: DeployCompatDeps): DeployCompat {
  const inputs = new Map<string, CellInput>();
  const remember = (k: string, v: CellInput): void => {
    inputs.set(k, v);
    while (inputs.size > PLAN_MEMO_MAX) inputs.delete(inputs.keys().next().value as string);
  };
  return {
    enabled: () => d.catalogEnabled() && d.contracts().matrix.enabled && d.contracts().matrix.onProposal,
    retryMs: () => d.contracts().matrix.unavailableRetryMs,
    async plan(i) {
      const graph = d.registry.graph();
      const me = graph.entry(i.project);
      if (!me) return undefined;
      const maxBytes = d.contracts().maxFileBytes;
      const cells: CompatCellPlan[] = [];
      const add = (cell: Omit<CompatCellPlan, "key">, consumer: { project: string; folder: string; sha: string }, c: ContractText): void => {
        const frozen = d.hub.freezeAt(consumer.folder, consumer.sha);
        const covers = frozen.kind === "frozen" && frozen.policy.groups.contract.some((x) => x.side === "consumer" && (x.apis === undefined || x.apis.includes(c.api)));
        if (!covers || frozen.kind !== "frozen") { cells.push(cell); return; }
        const key = { consumer: consumer.project, consumerSha: consumer.sha, api: c.api, contractHash: c.hash, env: i.env, policyHash: frozen.hash };
        cells.push({ ...cell, key });
        remember(JSON.stringify(key), { consumer: consumer.project, folder: consumer.folder, sha: consumer.sha, api: c.api, env: i.env, contract: c });
      };
      // As a provider: each API whose contract file changed gets a cell per consumer with a live commit here.
      for (const api of me.entry.provides) {
        const next = await contractAt(d.git, i.folder, i.sha, api.contract, maxBytes);
        if (next === undefined) continue;
        const prev = i.liveSha ? await contractAt(d.git, i.folder, i.liveSha, api.contract, maxBytes) : undefined;
        if (prev !== undefined && prev === next) continue;
        const c = contractText(api.name, api.type, i.project, i.sha, api.contract, next);
        for (const consumer of graph.consumersOf(api.name)) {
          const folder = graph.entry(consumer)?.folder;
          if (!folder) continue;
          const live = await liveShaOf(d, consumer, folder, i.env);
          if (live === "na" || live === "unknown") continue;
          add({ project: consumer, api: api.name, role: "provider", env: i.env }, { project: consumer, folder, sha: live.sha }, c);
        }
      }
      // As a consumer: each API it consumes whose provider runs here gets one cell (this project at the deploy commit).
      for (const name of me.entry.consumes) {
        const prov = graph.providerOf(name);
        const pfolder = prov ? graph.entry(prov.project)?.folder : undefined;
        if (!prov || !pfolder) continue;
        const live = await liveShaOf(d, prov.project, pfolder, i.env, "provider");
        if (live === "na" || live === "unknown") continue;
        const text = await contractAt(d.git, pfolder, live.sha, prov.api.contract, maxBytes);
        if (text === undefined) continue;
        add({ project: prov.project, api: name, role: "consumer", env: i.env }, { project: i.project, folder: i.folder, sha: i.sha },
          contractText(name, prov.api.type, prov.project, live.sha, prov.api.contract, text));
      }
      return cells;
    },
    async run(cell) {
      const input = cell.key ? inputs.get(JSON.stringify(cell.key)) : undefined;
      if (!input) return { result: "unavailable", reason: "the cell was planned before a restart" };
      const r = await d.hub.verifyCell(input);
      return { result: r.result, reason: r.reason };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// The runner

type OptionId = "approve" | "reject" | "retry" | "skip" | "keepBoth" | "cancel" | "keep" | "live" | "confirmAll" | "continue";
const LATER_PREFIX = "cs-later:";
const SPLIT_OK_PREFIX = "cs-split-ok:";
const DIFF_MEMO_MAX = 200;

export interface ChangesetRunnerWithIdle extends ChangesetRunner { idle(): Promise<void> }

export function createChangesetRunner(d: ChangesetRunnerDeps): ChangesetRunnerWithIdle {
  const { ledger } = d;
  let ticking = false;
  let running: Promise<void> | undefined;
  const gates = new Map<number, Promise<void>>();
  const diffMemo = new Map<string, string[] | undefined>();
  const env: LiveEnv = { ledger, registry: d.registry, git: d.git };

  const causeOf = (cs: Pick<ChangesetRow, "causeMsgId" | "threadId">): Cause | undefined =>
    cs.causeMsgId !== undefined && cs.threadId !== undefined ? { msgId: cs.causeMsgId, threadId: cs.threadId } : undefined;
  const event = (kind: string, data: Record<string, unknown>, cs?: Pick<ChangesetRow, "causeMsgId" | "threadId">): void => {
    try { ledger.recordEvent(kind, { data, at: d.now(), ...(cs && causeOf(cs) ? { cause: causeOf(cs)! } : {}) }); } catch { /* best effort (ADR-0010) */ }
  };
  const say = (text: string, cs: ChangesetRow, priority?: "normal" | "result"): void => {
    try { d.say(text, causeOf(cs), priority); } catch { /* best effort */ }
  };

  // ---- the live dep: remote reads throttled per folder; confirmations from the leg rows ----
  function liveDeps(legs: readonly LegRow[]): LiveDeps {
    const every = d.cfg().remoteReadEveryMs;
    const base = d.live;
    return {
      ...base,
      confirmation: (legId, e) => {
        const f = legs.find((l) => l.id === legId)?.live?.find((x) => x.env === e && x.source === "confirm" && x.state === "live" && x.by);
        return f ? { by: f.by!, ref: f.ref ?? "", at: f.at ?? 0 } : base.confirmation(legId, e);
      },
      git: {
        ...base.git,
        fetch: async (folder) => {
          const k = `cs-remote:fetch:${folder}`;
          const last = (ledger.getMeta(k)?.value as { at?: number } | undefined)?.at;
          if (last !== undefined && d.now() - last < every) return false;
          ledger.setMeta(k, { at: d.now() }, d.now());
          return base.git.fetch(folder);
        },
        releaseTags: async (folder) => {
          const k = `cs-remote:tags:${folder}`;
          const hit = ledger.getMeta(k)?.value as { at?: number; tags?: Array<{ tag: string; sha: string }> } | undefined;
          if (hit?.at !== undefined && hit.tags && d.now() - hit.at < every) return hit.tags;
          const r = await base.git.releaseTags(folder);
          if (r) ledger.setMeta(k, { at: d.now(), tags: r.slice(0, 500) }, d.now());
          return r;
        },
      },
    };
  }

  // ---- facts for the card and the views ----
  function csFacts(cs: ChangesetRow, legs: readonly LegRow[], withCard = false): CsFacts {
    const live = (l: LegRow) => l.live?.map((f) => ({ env: f.env, state: f.state }));
    const out: CsFacts = {
      id: cs.id, title: cs.title, kind: cs.kind, provider: cs.provider, apis: cs.apis, envs: cs.envs, state: cs.state, planHash: cs.planHash,
      at: cs.updatedAt,
      legs: legs.map((l): CsLegFacts => ({
        key: l.key, seq: l.seq, project: l.project, role: l.role, state: l.state,
        ...(live(l) ? { live: live(l)! } : {}), ...(l.headSha ? { sha: l.headSha } : {}), ...(l.todoId !== undefined ? { todoId: l.todoId } : {}),
        ...(l.reason ? { reason: l.reason } : {}),
        waitsOn: l.after.filter((k) => { const u = legs.find((x) => x.key === k); return u && u.state !== "live" && u.state !== "skipped"; }),
      })),
    };
    if (withCard) {
      const changed = new Set(legs.map((l) => l.project));
      const blast = d.registry.graph().blastRadius(cs.provider);
      const affected = [...new Set([...blast.direct, ...blast.transitive])].filter((p) => !changed.has(p) && p !== cs.provider)
        .map((p) => ({ project: p, via: cs.apis.find((a) => blast.viaApi[a]?.includes(p)) ?? cs.provider }));
      if (affected.length) out.affected = affected;
      const pc = d.plan();
      const checks: NonNullable<CsFacts["checks"]> = [];
      for (const l of legs) {
        const side = l.role === "consumer" ? "consumer" : "provider";
        const n = pc.policy(l.folder)?.contract.filter((c) => c.side === side).length ?? 0;
        if (n > 0 && !checks.some((c) => c.project === l.project && c.side === side)) checks.push({ project: l.project, side, count: n });
      }
      if (checks.length) out.checks = checks;
    }
    return out;
  }

  // ---- cards ----
  function approvalCard(cs: ChangesetRow, legs: readonly LegRow[]): EngineCard {
    const f = csFacts(cs, legs, true);
    const cardLines = csCardView(f).lines.filter((l) => l.key !== "cs.card.title" && l.key !== "cs.card.state");
    return {
      kind: "changeset", ref: approvalRef(cs), titleKey: "cs.card.title", contextKey: "cs.card.context",
      // `linesJson`: the step lines as catalogue keys and params, so the console words them in its own language.
      facts: { id: cs.id, title: cap(cs.title, 100), kind: cs.kind, provider: cs.provider, linesJson: JSON.stringify(cardLines) },
      options: [
        { id: "approve", labelKey: "cs.card.button.approve", explanationKey: "cs.card.explain.approve" },
        { id: "reject", labelKey: "cs.card.button.reject", explanationKey: "cs.card.explain.reject" },
      ],
      recommended: { id: "approve", reasonKey: "cs.card.reason.approve" },
      expand: (cat) => ({
        lines: cardLines.map((l) => lineText(cat, l)).join("\n"),
      }),
    };
  }
  function optionsFor(why: LegDecisionWhy, cs: ChangesetRow, leg: LegRow, hard: boolean, splitSafe: boolean): { ids: OptionId[]; rec: OptionId; reason: string } {
    switch (why) {
      case "failed": {
        const ids: OptionId[] = ["retry"];
        if (cs.kind === "additive" && leg.role === "consumer") ids.push("skip");
        if (leg.role === "contract") ids.push("keepBoth");
        ids.push("cancel", "keep");
        return { ids, rec: "retry", reason: "failed" };
      }
      case "confirm": return { ids: ["live", "keep"], rec: "keep", reason: "confirm" };
      case "coverage": return { ids: ["confirmAll", "keepBoth", "keep"], rec: hard ? "keepBoth" : "keep", reason: hard ? "keepBoth" : "coverage" };
      case "regressed": return { ids: ["keep", "cancel"], rec: "keep", reason: "regressed" };
      case "split": return { ids: ["continue", "cancel"], rec: splitSafe ? "continue" : "cancel", reason: splitSafe ? "split" : "splitCancel" };
    }
  }
  function legCard(cs: ChangesetRow, leg: LegRow, why: LegDecisionWhy, env: Environment | undefined, detail: string, waiting: string[], hard: boolean, splitSafe: boolean): EngineCard {
    const o = optionsFor(why, cs, leg, hard, splitSafe);
    return {
      kind: "changeset-leg", ref: legDecisionRef(cs.id, leg.key, why, env), titleKey: `cs.leg.title.${why}`, contextKey: "cs.leg.context",
      facts: { id: cs.id, seq: leg.seq, project: leg.project, role: leg.role, title: cap(cs.title, 100), detail: cap(detail, 300), waiting: waiting.join(", ") },
      options: o.ids.map((id) => ({ id, labelKey: `cs.card.button.${id}`, explanationKey: `cs.card.explain.${id}` })),
      recommended: { id: o.rec, reasonKey: `cs.card.reason.${o.reason}` },
      project: leg.project, folder: leg.folder,
      expand: (cat, f) => ({
        lines: [
          engineText(cat, "cs.leg.change", { title: String(f.title) }),
          f.detail ? engineText(cat, "cs.leg.detail", { detail: String(f.detail) }) : "",
          f.waiting ? engineText(cat, "cs.leg.waitingOn", { projects: String(f.waiting) }) : "",
        ].filter(Boolean).join("\n"),
      }),
    };
  }
  async function raiseSafe(card: EngineCard, fallback: EngineCard | undefined, cause: Cause | undefined, cs: ChangesetRow): Promise<void> {
    try {
      await raiseEngineDecision(d.decisions, card, cause);
    } catch (e) {
      event("changeset_card_failed", { id: cs.id, kind: card.kind, ref: card.ref, error: e instanceof Error ? e.message.slice(0, 200) : "error" }, cs);
      if (!fallback) return;
      try { await raiseEngineDecision(d.decisions, fallback, cause); } catch (e2) {
        faults.report("changeset.card", e2, { changeset: cs.id });
      }
    }
  }
  async function ensureApprovalCard(cs: ChangesetRow, legs: readonly LegRow[]): Promise<void> {
    if (openEngineDecision(ledger, "changeset", approvalRef(cs))) return;
    const card = approvalCard(cs, legs);
    // A title the card check refuses (jargon from the planner) falls back to a plain one.
    const plain: EngineCard = { ...card, facts: { ...card.facts, title: `#${cs.id}` } };
    await raiseSafe(card, plain, causeOf(cs), cs);
  }

  const laterKey = (cs: ChangesetRow, leg: LegRow, ref: string): string => `${LATER_PREFIX}${ref}:${leg.attempts}`;
  function suppressed(cs: ChangesetRow, leg: LegRow, ref: string): boolean {
    const at = (ledger.getMeta(laterKey(cs, leg, ref))?.value as { at?: number } | undefined)?.at;
    if (at === undefined) return false;
    const hours = d.cfg().notLiveNoticeHours;
    return hours <= 0 || d.now() - at < hours * HOUR_MS;
  }

  /** True when the operator chose "Wait" on this leg's coverage card and `notLiveNoticeHours` have passed since. */
  function coverageWaitOver(cs: ChangesetRow, leg: LegRow): boolean {
    const at = (ledger.getMeta(laterKey(cs, leg, legDecisionRef(cs.id, leg.key, "coverage")))?.value as { at?: number } | undefined)?.at;
    const hours = d.cfg().notLiveNoticeHours;
    return at !== undefined && hours > 0 && d.now() - at >= hours * HOUR_MS;
  }

  // ---- diffs for the run-time split ----
  async function changedPaths(leg: LegRow): Promise<string[] | undefined> {
    if (!leg.baseSha || !leg.headSha || !SHA_RE.test(leg.baseSha) || !SHA_RE.test(leg.headSha)) return undefined;
    const k = `${leg.folder}:${leg.baseSha}:${leg.headSha}`;
    if (diffMemo.has(k)) return diffMemo.get(k);
    const top = await d.git.git(leg.folder, ["rev-parse", "--show-toplevel"]);
    const r = await d.git.git(leg.folder, ["diff", "--name-only", leg.baseSha, leg.headSha]);
    let out: string[] | undefined;
    if (r.ok && top.ok) {
      const root = top.out.trim();
      out = r.out.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 2000).map((rel) => {
        try { return realpathSync(join(root, rel)); } catch { return join(root, rel); }
      });
    }
    diffMemo.set(k, out);
    while (diffMemo.size > DIFF_MEMO_MAX) diffMemo.delete(diffMemo.keys().next().value as string);
    return out;
  }

  // ---- gathering the facts of a change-set's legs ----
  const HAS_LIVE = new Set(["ready", "live"]);
  async function legFacts(cs: ChangesetRow, leg: LegRow, all: readonly LegRow[]): Promise<LegFacts> {
    const f: LegFacts = { live: [] };
    // The open todo first: a checkpoint continuation or a build carries the leg after the todo the leg first recorded.
    const todo = ledger.openTodoForLeg(leg.id) ?? ledger.todoForLeg(leg.id) ?? (leg.todoId !== undefined ? ledger.todoById(leg.todoId) : undefined);
    if (todo) {
      const o = todo.orderId ? ledger.orderFacts(todo.orderId) : {};
      f.todo = {
        id: todo.id, status: todo.status, ...(todo.orderId ? { orderId: todo.orderId } : {}),
        ...(o.verdict ? { verdict: o.verdict } : {}), ...(o.headSha ? { headSha: o.headSha } : {}),
        ...(o.verificationId !== undefined ? { verificationId: o.verificationId } : {}),
      };
    }
    let gate = leg.gate;
    // "Wait" on a coverage card: when the wait is over the stored gate is dropped, so the cells run again (a check may be fixed by now).
    if (gate && leg.state === "checking" && leg.role === "contract" && evaluateGate(leg.role, gate).state === "coverage" && coverageWaitOver(cs, leg)) {
      ledger.patchLeg(leg.id, leg.state, { gate: null as never }, d.now());
      ledger.deleteMeta(laterKey(cs, leg, legDecisionRef(cs.id, leg.key, "coverage"))); // the wait is used up; a gap that stays asks again
      gate = undefined;
    }
    if (gate) f.gate = evaluateGate(leg.role, gate);
    else if (gates.has(leg.id)) f.gate = { state: "pending" };
    if (HAS_LIVE.has(leg.state) && !leg.noChange) f.live = await computeLive(cs, leg, all);
    const ch = ["ready", "checking", "live"].includes(leg.state) && !leg.noChange ? await changedPaths(leg) : undefined;
    if (ch) f.changed = ch;
    f.decision = openDecisionOf(cs, leg);
    return f;
  }
  async function computeLive(cs: ChangesetRow, leg: LegRow, all: readonly LegRow[]): Promise<LiveFact[]> {
    const head = leg.headSha;
    const deps = liveDeps(all);
    const facts: LiveFact[] = [];
    for (const e of cs.envs) {
      if (!head) { facts.push({ env: e, source: "confirm", state: "unknown" }); continue; }
      const source = await sourceFor(env, leg.project, leg.folder, e);
      const base = source === "remote" ? await baseBranchOf(d.git, leg.folder, d.registry.target(leg.project, e)?.fromBranch) : undefined;
      const seen = await legLive({ legId: leg.id, project: leg.project, folder: leg.folder, head, ...(leg.orderId ? { orderId: leg.orderId } : {}), env: e, source, ...(base ? { base } : {}) }, deps);
      // The operator's confirmation counts for any source: a probe or a remote read that shows nothing yet does not undo it.
      const said = leg.live?.find((x) => x.env === e && x.source === "confirm" && x.state === "live" && x.by);
      facts.push(said && seen.state !== "live" && seen.state !== "not_applicable" ? said : seen);
    }
    if (JSON.stringify(facts) !== JSON.stringify(leg.live ?? [])) ledger.patchLeg(leg.id, leg.state, { live: facts }, d.now());
    return facts;
  }
  function openDecisionOf(cs: ChangesetRow, leg: LegRow): LegDecisionWhy | undefined {
    const open = (why: LegDecisionWhy, e?: Environment): boolean => !!openEngineDecision(ledger, "changeset-leg", legDecisionRef(cs.id, leg.key, why, e));
    if (open("failed")) return "failed";
    if (leg.role === "contract" && open("coverage")) return "coverage";
    if (open("split")) return "split";
    for (const e of cs.envs) { if (open("regressed", e)) return "regressed"; if (open("confirm", e)) return "confirm"; }
    return undefined;
  }

  // ---- applying one action ----
  const legPatch = (p: Extract<CsAction, { do: "leg" }>["patch"], to: string, now: number): LegPatch => ({
    ...(p ?? {}),
    ...(to === "ready" ? { readyAt: now } : {}), ...(to === "live" ? { liveAt: now } : {}),
  });
  function moveLeg(cs: ChangesetRow, leg: LegRow, to: LegRow["state"], reason: string, patch: LegPatch = {}): boolean {
    const now = d.now();
    if (!canMoveLeg(leg.state, to)) return false; // a stale tap or a stale row: the table decides (spec §5.5)
    const ok = ledger.transitionLeg(leg.id, [leg.state], to, { reason: cap(reason, 300), ...patch }, now);
    if (!ok) return false;
    event("changeset_leg", { id: cs.id, leg: leg.key, from: leg.state, to, reason: cap(reason, 200) }, cs);
    return true;
  }
  function threadLine(cs: ChangesetRow, legs: readonly LegRow[], leg: LegRow, move: CsMove): void {
    const f = csFacts(cs, legs);
    const lf = f.legs.find((x) => x.key === leg.key);
    if (lf) say(csThreadLine(f, lf, move), cs);
  }

  async function apply(cs: ChangesetRow, legs: LegRow[], a: CsAction, wanted: Set<string>, quiet = false): Promise<void> {
    const leg = "leg" in a ? legs.find((l) => l.key === a.leg) : undefined;
    switch (a.do) {
      case "wait": return;
      case "queue": if (leg) await queueLeg(cs, leg, legs); return;
      case "leg": {
        if (!leg) return;
        const now = d.now();
        const extra: LegPatch = {};
        if (a.to === "running" || a.to === "ready" || a.to === "live") {
          const o = leg.orderId ?? a.patch?.orderId;
          const base = o ? ledger.orderFacts(o).baseSha : undefined;
          if (base && !leg.baseSha) extra.baseSha = base;
        }
        if (a.to === "queued") extra.gate = null as never; // a retried leg's old gate is stale
        if (!moveLeg(cs, leg, a.to, a.reason, { ...legPatch(a.patch, a.to, now), ...extra })) return;
        const regression = (leg.state === "live" && a.to === "ready") || quiet; // the regression card says it; a cancelled set only records
        if (!regression && (a.to === "ready" || a.to === "live" || a.to === "failed" || a.to === "skipped" || a.to === "paused")) {
          threadLine(cs, ledger.legsOf(cs.id), { ...leg, state: a.to }, a.to);
        }
        if (!regression && a.to === "ready") await announceReady(cs, ledger.legsOf(cs.id).find((l) => l.id === leg.id) ?? leg);
        return;
      }
      case "gate": if (leg) startGate(cs, leg); return;
      case "decide": if (leg) await decide(cs, leg, a, legs); return;
      case "propose": if (leg) await proposeLeg(cs, leg, a.env); return;
      case "notice": if (leg) { wanted.add(noticeKey(cs, leg, a.env)); raiseNotice(cs, leg, a.env); } return;
      case "set": await setState(cs, a.to, a.reason); return;
    }
  }

  async function announceReady(cs: ChangesetRow, leg: LegRow): Promise<void> {
    // The thread line already says what is ready and where; the one extra fact is what makes it live.
    const t = cs.envs.map((e) => d.registry.target(leg.project, e)).find((x) => x);
    if (t?.fromBranch) say(`Change-set ${cs.id}, step ${leg.seq} is on branch ${t.fromBranch}. Pushing or merging it is your decision.`, cs);
  }

  async function setState(cs: ChangesetRow, to: ChangesetRow["state"], reason: string): Promise<void> {
    const now = d.now();
    const ok = ledger.transitionChangeset(cs.id, [cs.state], to, to === "running" || to === "needs_operator" ? {} : { outcome: cap(reason, 300) }, now);
    if (!ok) return;
    event("changeset_state", { id: cs.id, from: cs.state, to, reason: cap(reason, 200) }, cs);
    if (!FINAL_CHANGESET_STATES.includes(to)) return;
    const cur = ledger.changesetById(cs.id) ?? cs;
    if (to === "expired") cancelLegs(cur);
    finish(cur, to === "done" ? "changeset_done" : to === "expired" ? "changeset_expired" : "changeset_cancelled");
  }
  /** The change-set ended without finishing: its held, paused, queued and failed legs end `cancelled` (the machine's cancel
   *  rule, spec §5.5), a queued leg's todo is cancelled through the queue. A running leg is never killed. */
  function cancelLegs(cs: ChangesetRow): void {
    const legs = ledger.legsOf(cs.id);
    for (const a of cancelActions(legs)) {
      if (a.do !== "leg") continue;
      const leg = legs.find((l) => l.key === a.leg);
      if (!leg) continue;
      if (leg.state === "queued" && leg.todoId !== undefined) { try { d.queue.cancel(leg.todoId); } catch { /* the todo may be gone */ } }
      moveLeg(cs, leg, "cancelled", "the change-set was cancelled");
    }
  }
  /** The end of a change-set: handoffs gone, notices resolved, open cards closed, one result line. */
  function finish(cs: ChangesetRow, eventKind: string): void {
    const legs = ledger.legsOf(cs.id);
    removeHandoffs(cs, legs);
    resolveNotices(cs, legs, new Set(), true);
    closeCards(cs, legs, `change-set ${cs.id} ${cs.state}`);
    event(eventKind, { id: cs.id }, cs);
    say(csResultLine({ id: cs.id, title: cs.title, state: cs.state, ...(cs.outcome ? { outcome: cs.outcome } : {}) }), cs, "result");
  }
  function closeCards(cs: ChangesetRow, legs: readonly LegRow[], reason: string): void {
    const refs: Array<[string, string]> = [["changeset", approvalRef(cs)]];
    for (const l of legs) {
      for (const why of ["failed", "coverage", "split"] as const) refs.push(["changeset-leg", legDecisionRef(cs.id, l.key, why)]);
      for (const e of cs.envs) for (const why of ["confirm", "regressed"] as const) refs.push(["changeset-leg", legDecisionRef(cs.id, l.key, why, e)]);
    }
    for (const [kind, ref] of refs) {
      try { const open = openEngineDecision(ledger, kind, ref); if (open) closeEngineDecision(ledger, open.id, reason); } catch { /* best effort */ }
    }
  }
  function removeHandoffs(cs: ChangesetRow, legs: readonly LegRow[]): void {
    for (const l of legs) {
      if (!l.handoffPath) continue;
      try {
        if (removeHandoff(l.folder, l.handoffPath, d.handoff)) event("handoff_removed", { id: cs.id, leg: l.key }, cs);
      } catch { /* best effort */ }
    }
  }

  /** "Keep both forms" on a contract leg whose removal commit exists: the commit stays on the branch (Neo reverts nothing). One
   *  needs-you item names it; the reply says to revert it before any push (W6 review). */
  function raiseRemovalKept(cs: ChangesetRow, leg: LegRow): string {
    const sha = leg.headSha!.slice(0, 7);
    const branch = d.registry.target(leg.project, cs.envs[0]!)?.fromBranch ?? "its branch";
    try {
      raise(ledger, {
        project: leg.project, folder: leg.folder, source: "changeset", kind: "changeset_removal_kept", key: `cs${cs.id}:${leg.key}`, severity: "high",
        title: `cs-${cs.id} step ${leg.seq} (${leg.project}): the removal commit ${sha} is still on the branch`,
        facts: { ref: `cs-${cs.id} step ${leg.seq}`, project: leg.project, sha, branch },
      }, d.now());
    } catch (e) { faults.report("changeset.removalKept", e, { changeset: cs.id }); }
    event("changeset_removal_kept", { id: cs.id, leg: leg.key, sha }, cs);
    return engineText(EN_CATALOGUE, "cs.reply.keptWithCommit", { sha, project: leg.project });
  }

  /** Record that the operator confirmed a leg live in an environment, and close that environment's confirm card. One path for
   *  the card's "It is live" and the `/changeset confirm` command. */
  function recordConfirm(cs: ChangesetRow, leg: LegRow, e: Environment, by: string, ref: string): void {
    const now = d.now();
    const prior = (leg.live ?? []).filter((f) => f.env !== e);
    const fact: LiveFact = { env: e, source: "confirm", state: "live", by, ref, at: now };
    ledger.patchLeg(leg.id, leg.state, { live: [...prior, fact] }, now);
    event("changeset_live_confirmed", { id: cs.id, leg: leg.key, env: e, by, ref }, cs);
    try { const open = openEngineDecision(ledger, "changeset-leg", legDecisionRef(cs.id, leg.key, "confirm", e)); if (open) closeEngineDecision(ledger, open.id, `confirmed live in ${e}`); } catch { /* best effort */ }
  }

  // ---- notices (housekeeping items) ----
  const noticeKey = (cs: ChangesetRow, leg: LegRow, e: Environment): string => `cs${cs.id}:${leg.key}:${e}`;
  function raiseNotice(cs: ChangesetRow, leg: LegRow, e: Environment): void {
    try {
      const hours = Math.max(0, Math.floor((d.now() - (leg.readyAt ?? d.now())) / HOUR_MS));
      raise(ledger, {
        project: leg.project, folder: leg.folder, source: "changeset", kind: "changeset_not_live", key: noticeKey(cs, leg, e), severity: "low",
        title: `cs-${cs.id} step ${leg.seq} (${leg.project}) is not live in ${e}`,
        facts: {
          ref: `cs-${cs.id} step ${leg.seq}`, project: leg.project, env: e, hours,
          branch: (leg.live?.find((x) => x.env === e)?.ref) ?? "unknown", base: d.registry.target(leg.project, e)?.fromBranch ?? "unknown",
        },
      }, d.now());
    } catch (e2) { faults.report("changeset.notice", e2, { changeset: cs.id }); }
  }
  function resolveNotices(cs: ChangesetRow, legs: readonly LegRow[], keep: ReadonlySet<string>, all: boolean): void {
    try {
      for (const project of new Set(legs.map((l) => l.project))) {
        for (const r of ledger.attentionRows(project, "changeset")) {
          if (r.kind !== "changeset_not_live" || r.resolvedAt !== undefined || !r.key.startsWith(`cs${cs.id}:`)) continue;
          if (all || !keep.has(r.key)) ledger.updateAttention(r.id, { resolvedAt: d.now() });
        }
      }
    } catch { /* best effort */ }
  }

  // ---- queueing a leg (spec §5.8) ----
  async function queueLeg(cs: ChangesetRow, leg: LegRow, legs: readonly LegRow[]): Promise<void> {
    const pl = cs.plan.legs.find((l) => l.key === leg.key);
    if (!pl) { event("changeset_fault", { id: cs.id, leg: leg.key, error: "the leg is not in the plan" }, cs); return; }
    let todo = ledger.openTodoForLeg(leg.id);
    let handoffMeta: { path?: string; text?: string } = {};
    if (!todo) {
      let brief = pl.task;
      if (leg.after.length > 0) {
        handoffMeta = await buildHandoff(cs, leg, pl, legs);
        if (handoffMeta.text && !handoffMeta.path) brief = `${pl.task}\n\n${cap(handoffMeta.text, d.cfg().legBriefMaxChars)}`;
      }
      // The handoff reads git, which takes time: a cancel may have landed meanwhile. Read both rows again; nothing is submitted for a leg that moved on.
      const curCs = ledger.changesetById(cs.id);
      const curLeg = ledger.legsOf(cs.id).find((l) => l.id === leg.id);
      if (!curCs || curCs.state !== "running" || !curLeg || curLeg.state !== leg.state) {
        if (handoffMeta.path) { try { removeHandoff(leg.folder, handoffMeta.path, d.handoff); } catch { /* best effort */ } }
        return;
      }
      await d.queue.submit({
        project: leg.project, brief, workClass: d.cfg().legWorkClass, ...(causeOf(cs) ? { cause: causeOf(cs)! } : {}),
        engineSize: pl.size, workKind: pl.workKind, acceptance: pl.acceptance, changesetLegId: leg.id,
      });
      todo = ledger.openTodoForLeg(leg.id);
    } else if (leg.after.length > 0 && !leg.handoffPath && !leg.handoff) {
      // A crash after the submit lost the handoff record. The text is built from the rows, so building it again gives the same file.
      handoffMeta = await buildHandoff(cs, leg, pl, legs);
    }
    if (!todo) { event("changeset_submit_missed", { id: cs.id, leg: leg.key }, cs); return; } // not recorded: the next tick tries again
    const fresh = ledger.legsOf(cs.id).find((l) => l.id === leg.id);
    if (!fresh || fresh.state !== leg.state || ledger.changesetById(cs.id)?.state !== "running") {
      // The leg moved (a cancel) between the submit and this write: the todo has no leg to run for.
      try { d.queue.cancel(todo.id); } catch { /* the todo may be gone */ }
      if (handoffMeta.path) { try { removeHandoff(leg.folder, handoffMeta.path, d.handoff); } catch { /* best effort */ } }
      return;
    }
    const ok = moveLeg(cs, leg, "queued", `step ${leg.seq} started (todo #${todo.id})`, {
      todoId: todo.id, startedAt: d.now(), ...(handoffMeta.path ? { handoffPath: handoffMeta.path } : {}), ...(handoffMeta.text ? { handoff: handoffMeta.text } : {}),
    });
    if (ok) say(`Change-set ${cs.id}: step ${leg.seq} started in ${leg.project} (todo #${todo.id}).`, cs);
  }

  async function buildHandoff(cs: ChangesetRow, leg: LegRow, pl: PlannedLeg, legs: readonly LegRow[]): Promise<{ path?: string; text?: string }> {
    const cfg = d.cfg();
    const graph = d.registry.graph();
    const ups = legs.filter((l) => l.seq < leg.seq);
    const first = ups.find((l) => l.role === "provider" || l.role === "expand");
    const contractDiff: HandoffInput["contractDiff"] = [];
    for (const api of cs.apis) {
      const prov = graph.providerOf(api);
      const to = ups.find((l) => (l.role === "provider" || l.role === "expand"))?.headSha;
      if (!prov || !to || !SHA_RE.test(to)) continue;
      const from = first?.baseSha && SHA_RE.test(first.baseSha) ? first.baseSha : undefined;
      let diff = "";
      let cut = false;
      if (from) {
        const r = await d.git.git(graph.entry(prov.project)?.folder ?? leg.folder, ["diff", from, to, "--", prov.api.contract]);
        if (r.ok) {
          const lines = r.out.split("\n");
          cut = lines.length > cfg.handoff.contractDiffLines;
          diff = lines.slice(0, cfg.handoff.contractDiffLines).join("\n");
        }
      }
      contractDiff.push({ api, path: prov.api.contract, ...(from ? { from } : {}), to, diff, cut });
    }
    const sideProves = leg.role === "consumer"
      ? [`your consumer-side contract checks against the contract live in ${cs.envs.join(", ")}`]
      : [`your provider-side contract checks against the contract live in ${cs.envs.join(", ")}`];
    const input: HandoffInput = {
      changeset: { id: cs.id, title: cs.title, kind: cs.kind, apis: cs.apis, envs: cs.envs },
      leg: { ...pl, index: legs.filter((l) => l.seq <= leg.seq).length, total: legs.length },
      upstream: ups.map((u) => ({
        key: u.key, project: u.project, role: u.role, head: u.headSha ?? "",
        ...((u.orderId ? ledger.orderFacts(u.orderId).claim : undefined) ? { claim: ledger.orderFacts(u.orderId!).claim! } : {}),
        live: u.live ?? [],
      })),
      contractDiff, proves: [...sideProves, "your project's own checks"], askTo: cs.provider,
    };
    const text = handoffText(input, cfg.handoff);
    const rel = handoffRel(cs.id, leg.key, cfg.handoff);
    const w = writeHandoff(leg.folder, rel, text, d.handoff);
    if ("error" in w) {
      event("handoff_failed", { id: cs.id, leg: leg.key, error: cap(w.error, 200) }, cs);
      return { text };
    }
    event("handoff_written", { id: cs.id, leg: leg.key, path: rel, chars: text.length }, cs);
    return { path: rel, text };
  }

  // ---- decisions (spec §5.11, §5.12, §8) ----
  async function decide(cs: ChangesetRow, leg: LegRow, a: Extract<CsAction, { do: "decide" }>, legs: readonly LegRow[]): Promise<void> {
    const ref = legDecisionRef(cs.id, leg.key, a.why, a.env);
    if (openEngineDecision(ledger, "changeset-leg", ref)) return;
    if (suppressed(cs, leg, ref)) return;
    const waiting = legs.filter((l) => l.after.includes(leg.key) && l.state !== "live" && l.state !== "skipped").map((l) => l.project);
    let hard = false;
    if (a.why === "coverage" && leg.gate) hard = gateGaps(leg.gate).some((g) => g.result === "unchecked" || d.registry.graph().entry(g.consumer)?.entry.type === "app");
    const splitSafe = a.why === "split" ? await splitSafeToContinue(cs, legs, leg) : false;
    const card = legCard(cs, leg, a.why, a.env, a.detail, waiting, hard, splitSafe);
    const plain: EngineCard = { ...card, facts: { ...card.facts, title: `#${cs.id}`, detail: "" } };
    await raiseSafe(card, plain, causeOf(cs), cs);
  }
  async function splitSafeToContinue(cs: ChangesetRow, legs: readonly LegRow[], leg: LegRow): Promise<boolean> {
    // Safe when each leg was verified at a commit that already holds the other's change.
    const others = legs.filter((o) => o.id !== leg.id && o.headSha && leg.headSha && o.role === "consumer" && unordered(o.key, leg.key, cs.plan));
    if (others.length === 0 || !leg.headSha) return false;
    for (const o of others) {
      const a = d.live.git.isAncestor(o.folder, leg.headSha, o.headSha!);
      const b = d.live.git.isAncestor(leg.folder, o.headSha!, leg.headSha);
      if (a !== true || b !== true) return false;
    }
    return true;
  }

  // ---- the leg gate (spec §5.10, §7.6, §7.7) ----
  function startGate(cs: ChangesetRow, leg: LegRow): void {
    if (gates.has(leg.id)) return;
    const p = (async () => {
      let rec: GateRecord;
      try {
        rec = await computeGate(cs, leg);
      } catch (e) {
        // The gate could not run: it is left unset and the next tick starts it again. A stand-in record would pass an expand or provider leg.
        faults.report("changeset.gate", e, { changeset: cs.id });
        return;
      }
      try { ledger.patchLeg(leg.id, "checking", { gate: rec }, d.now()); } catch (e) { faults.report("changeset.gate.save", e, { changeset: cs.id }); }
    })().finally(() => { gates.delete(leg.id); });
    gates.set(leg.id, p);
  }
  async function computeGate(cs: ChangesetRow, leg: LegRow): Promise<GateRecord> {
    const graph = d.registry.graph();
    const contracts = d.contracts();
    let budget = contracts.matrix.maxCellsPerRun;
    const cells: GateRecord["cells"] = [];
    const prev = leg.gate?.confirmed ?? [];
    if (!contracts.matrix.enabled) return { cells, confirmed: [...prev] }; // `verify.contracts.matrix.enabled: false`: no cell runs
    for (const api of cs.apis) {
      const prov = graph.providerOf(api);
      const text = prov && leg.headSha ? await contractAt(d.git, leg.folder, leg.headSha, prov.api.contract, contracts.maxFileBytes) : undefined;
      const ct = prov && leg.headSha && text !== undefined ? contractText(api, prov.api.type, prov.project, leg.headSha, prov.api.contract, text) : undefined;
      for (const consumer of graph.consumersOf(api)) {
        const entry = graph.entry(consumer);
        if (!entry || consumer === leg.project) continue;
        for (const e of cs.envs) {
          const live = await liveShaOf(env, consumer, entry.folder, e);
          const sha = live === "na" || live === "unknown" ? undefined : live.sha;
          if (live === "na") { cells.push({ consumer, env: e, result: "not_applicable" }); continue; }
          if (!sha) { cells.push({ consumer, env: e, result: "unchecked", reason: "its live version is unknown" }); continue; }
          if (!ct) { cells.push({ consumer, env: e, sha, result: "unavailable", reason: "the contract file could not be read" }); continue; }
          if (budget <= 0) { cells.push({ consumer, env: e, sha, result: "unavailable", reason: "matrix limit reached" }); continue; }
          budget--;
          const r = await d.hub.verifyCell({ consumer, folder: entry.folder, sha, api, env: e, contract: ct });
          cells.push({ consumer, env: e, sha, result: r.result, reason: cap(r.reason, 200) });
        }
      }
    }
    return { cells, confirmed: [...prev] };
  }

  // ---- ready-leg deploy proposals (spec §5.9) ----
  async function proposeLeg(cs: ChangesetRow, leg: LegRow, e: Environment): Promise<void> {
    const cfg = d.cfg();
    if (!d.deploy || !cfg.proposeDeploys || !leg.headSha) return;
    const target = d.registry.target(leg.project, e);
    if (!target || target.owner !== "neo") return;
    const now = d.now();
    const rec = leg.proposals?.[e];
    if (rec) {
      const row = rec.deployId !== undefined ? ledger.deployById(rec.deployId) : undefined;
      if (row && (OPEN_STATES.includes(row.state) || ACTIVE_STATES.includes(row.state) || row.state === "live")) return;
      if (now - rec.at < cfg.proposeRetryMs) return;
    }
    for (const row of [ledger.openDeploy(leg.project, e), ledger.activeDeploy(leg.project, e)]) {
      if (row && d.live.git.isAncestor(leg.folder, leg.headSha, row.sha) === true) return; // a deploy already holds the commit
    }
    const branch = target.fromBranch;
    if (!branch) return;
    const tip = (await d.git.git(leg.folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])).out.trim();
    if (!SHA_RE.test(tip) || d.live.git.isAncestor(leg.folder, leg.headSha, tip) !== true) return;
    let entry: { deployId?: number; refusal?: string; at: number };
    try {
      const r = await d.deploy.propose({
        project: leg.project, env: e, ref: "ready", reason: `change-set ${cs.id} step ${leg.seq} (${leg.project})`,
        cause: { ...(leg.todoId !== undefined ? { todoId: leg.todoId } : {}), ...(cs.threadId !== undefined ? { thread: String(cs.threadId) } : {}) },
      }, { kind: "engine", by: `changeset:${cs.id}` });
      entry = r.ok ? { deployId: r.id, at: now } : { refusal: cap(r.text, 200), at: now };
    } catch (err) {
      entry = { refusal: cap(err instanceof Error ? err.message : "error", 200), at: now };
    }
    ledger.patchLeg(leg.id, leg.state, { proposals: { ...(leg.proposals ?? {}), [e]: entry } }, now);
    event("changeset_proposal", { id: cs.id, leg: leg.key, env: e, ...(entry.deployId !== undefined ? { deployId: entry.deployId } : {}), ...(entry.refusal ? { refusal: entry.refusal } : {}) }, cs);
  }

  // ---- the tick ----
  /** What a tick's facts depend on in a leg row: a change here means the facts read earlier are stale. */
  const legSig = (l: LegRow): string => `${l.state}|${l.attempts}|${l.todoId ?? ""}|${l.orderId ?? ""}|${l.headSha ?? ""}`;
  /** A cancelled change-set only records what its running and checking legs finish with (no new work, no cards). */
  async function tickCancelled(id: number): Promise<void> {
    const cs = ledger.changesetById(id);
    if (!cs || cs.state !== "cancelled") return;
    const all = ledger.legsOf(id);
    const open = all.filter((l) => l.state === "running" || l.state === "checking");
    const facts = new Map<string, LegFacts>();
    for (const l of open) facts.set(l.key, await legFacts(cs, l, all));
    const fresh = ledger.legsOf(id);
    const readAs = new Map(open.map((l) => [l.key, legSig(l)]));
    const moved = new Set(fresh.filter((l) => readAs.has(l.key) && readAs.get(l.key) !== legSig(l)).map((l) => l.key));
    for (const a of recordActions(cs, fresh, facts, d.cfg(), d.now())) {
      if ("leg" in a && a.leg !== undefined && moved.has(a.leg)) continue;
      try { await apply(cs, fresh, a, new Set(), true); } catch (e) { faults.report("changeset.apply", e, { changeset: id, action: a.do }); }
    }
  }

  async function tickOne(id: number): Promise<void> {
    let cs = ledger.changesetById(id);
    if (!cs || FINAL_CHANGESET_STATES.includes(cs.state)) return;
    let legs = ledger.legsOf(id);
    const cfg = d.cfg();
    if (cs.state === "proposed") {
      for (const a of nextActions(cs, legs, new Map(), cfg, d.now())) await apply(cs, legs, a, new Set());
      cs = ledger.changesetById(id)!;
      if (cs.state === "proposed") await ensureApprovalCard(cs, legs);
      return;
    }
    const facts = new Map<string, LegFacts>();
    const readAs = new Map(legs.map((l) => [l.key, legSig(l)]));
    for (const l of legs) facts.set(l.key, await legFacts(cs, l, legs));
    legs = ledger.legsOf(id);
    // A leg whose row moved while the facts were read (a Retry, a cancel, a tap) gets no action from the old facts.
    const moved = new Set(legs.filter((l) => readAs.get(l.key) !== legSig(l)).map((l) => l.key));
    legs = await splitWatch(cs, legs, facts);
    // A leg paused by an unanswered split stays paused: the machine would unpause it (no failed leg is upstream).
    const splitHeld = new Set(legs.filter((l) => l.state === "paused" && l.reason?.startsWith("split:") && !splitAcknowledged(cs!, l)).map((l) => l.key));
    const wanted = new Set<string>();
    const actions = nextActions(cs, legs, facts, cfg, d.now())
      .filter((a) => !(a.do === "leg" && a.to === "held" && splitHeld.has(a.leg)))
      .filter((a) => !("leg" in a && a.leg !== undefined && moved.has(a.leg)));
    for (const a of actions) {
      try { await apply(cs, legs, a, wanted); } catch (e) { faults.report("changeset.apply", e, { changeset: id, action: a.do }); }
    }
    cs = ledger.changesetById(id)!;
    if (!FINAL_CHANGESET_STATES.includes(cs.state)) resolveNotices(cs, legs, wanted, false);
  }

  function splitAcknowledged(cs: ChangesetRow, leg: LegRow): boolean {
    const pair = leg.reason?.slice("split:".length);
    return !!pair && ledger.getMeta(`${SPLIT_OK_PREFIX}${cs.id}:${pair}`) !== undefined;
  }
  /** Spec §8.3: two unordered legs whose commits changed one real file pause the legs that depend on either; one decision. */
  async function splitWatch(cs: ChangesetRow, legs: LegRow[], facts: Map<string, LegFacts>): Promise<LegRow[]> {
    const live = legs.filter((l) => facts.get(l.key)?.changed?.length);
    let changed = false;
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i]!; const b = live[j]!;
        if (!unordered(a.key, b.key, cs.plan)) continue;
        const pa = new Set(facts.get(a.key)!.changed!);
        if (!facts.get(b.key)!.changed!.some((p) => pa.has(p))) continue;
        const [x, y] = a.key < b.key ? [a, b] : [b, a];
        const pair = `${x.key}|${y.key}`;
        if (ledger.getMeta(`${SPLIT_OK_PREFIX}${cs.id}:${pair}`)) continue;
        const dependents = downstreamOf(legs, new Set([x.key, y.key]));
        for (const l of legs) if (dependents.has(l.key) && l.state === "held") { if (moveLeg(cs, l, "paused", `split:${pair}`)) changed = true; }
        // The decision rides on the later leg, so the machine sees it open and the change-set waits for the operator.
        await decide(cs, y, { do: "decide", leg: y.key, why: "split", detail: `${x.project} and ${y.project} changed the same file` }, legs);
        const fresh = openDecisionOf(cs, y);
        if (fresh) facts.set(y.key, { ...(facts.get(y.key) as LegFacts), decision: fresh });
      }
    }
    return changed ? ledger.legsOf(cs.id) : legs;
  }

  // ---- create ----
  async function create(raw: unknown, c: CsCaller): Promise<{ ok: true; id: number; text: string } | { ok: false; text: string }> {
    const by = c.kind === "operator" ? `operator:${c.by}` : "company";
    const refuse = (reason: string): { ok: false; text: string } => {
      event("changeset_refused", { reason: cap(reason, 300), by });
      return { ok: false, text: reason };
    };
    try {
      const cfg = d.cfg();
      if (!cfg.enabled) return refuse("change-sets are switched off");
      if (c.kind === "company" && c.customerDriven) return refuse("a customer-driven session cannot create a change-set");
      const parsed = REQUEST.safeParse(raw);
      if (!parsed.success) return refuse(parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
      const req = parsed.data as CreateRequest;
      if (req.legs.length > cfg.maxLegs) return refuse(`a change-set has at most ${cfg.maxLegs} legs`);
      const r = planChangeset(req, planCtx());
      if (!r.ok) return refuse(r.problems.join(" | "));
      if (r.existing !== undefined) return { ok: true, id: r.existing, text: `already proposed as cs-${r.existing}` };
      const comp = c.kind === "company" ? c : undefined;
      const ins = ledger.insertChangeset({
        title: r.plan.title, kind: r.plan.kind, provider: r.plan.provider, apis: r.plan.apis, envs: r.plan.envs, plan: r.plan, planHash: r.hash,
        proposedBy: by, ...(comp?.orderId ? { orderId: comp.orderId } : {}), ...(comp?.sessionId ? { sessionId: comp.sessionId } : {}),
        ...(comp?.cause ? { threadId: comp.cause.threadId, causeMsgId: comp.cause.msgId } : {}),
      }, r.plan.legs.map((l) => ({ key: l.key, seq: l.seq, project: l.project, folder: l.folder, role: l.role, after: l.after })), d.now());
      if ("existing" in ins) return { ok: true, id: ins.existing, text: `already proposed as cs-${ins.existing}` };
      for (const old of ins.supersededIds) {
        const row = ledger.changesetById(old);
        if (row) { cancelLegs(row); closeCards(row, ledger.legsOf(old), `replaced by change-set ${ins.id}`); event("changeset_superseded", { id: old, by: ins.id }, row); }
      }
      const cs = ledger.changesetById(ins.id)!;
      event("changeset_proposed", { id: cs.id, kind: cs.kind, provider: cs.provider, apis: cs.apis, legs: r.plan.legs.length }, cs);
      await ensureApprovalCard(cs, ledger.legsOf(cs.id));
      const steps = new Set(r.plan.legs.map((l) => l.seq)).size;
      return { ok: true, id: cs.id, text: `Proposed cs-${cs.id} (${cs.kind}, ${cs.apis.join(", ")}): ${r.plan.legs.length} legs in ${steps} steps. The operator approves it on its card; nothing starts before that.` };
    } catch (e) {
      faults.report("changeset.create", e);
      return refuse("the change-set could not be created (an internal error was recorded)");
    }
  }
  function planCtx(excludeId?: number): PlanCtx {
    const extra = d.plan();
    return {
      graph: d.registry.graph(), registry: d.registry, cfg: d.cfg(), ...extra,
      openOn: (apis) => ledger.openChangesetsOn(apis).filter((r) => r.id !== excludeId)
        .map((r) => ({ id: r.id, kind: r.kind, state: r.state, planHash: r.planHash, provider: r.provider })),
    };
  }
  function requestOf(plan: ChangesetPlan): CreateRequest {
    return {
      title: plan.title, kind: plan.kind, apis: plan.apis, envs: plan.envs,
      legs: plan.legs.map((l) => ({ project: l.project, role: l.role, task: l.task, size: l.size, workKind: l.workKind, touches: l.touches, acceptance: l.acceptance })),
    };
  }

  // ---- handlers ----
  async function approvalHandler(ref: string, answer: EngineAnswer): Promise<string> {
    const m = /^(\d{1,15}):([0-9a-f]{12})$/.exec(ref);
    if (!m) return "That card is not valid any more.";
    if ("typed" in answer) return "Tap Approve or Reject on the card.";
    const cs = ledger.changesetById(Number(m[1]));
    if (!cs) return "That change-set is gone.";
    if (cs.planHash.slice(0, HASH) !== m[2]) return `Change-set ${cs.id} changed since this card. Use the newer card.`;
    if (cs.state !== "proposed") return `Change-set ${cs.id} is already ${cs.state}.`;
    const now = d.now();
    if (answer.optionId === "reject") {
      if (!ledger.transitionChangeset(cs.id, ["proposed"], "rejected", { outcome: "rejected by the operator" }, now)) return `Change-set ${cs.id} is already ${ledger.changesetById(cs.id)?.state}.`;
      cancelLegs(cs);
      event("changeset_rejected", { id: cs.id }, cs);
      return csResultLine({ id: cs.id, title: cs.title, state: "rejected" });
    }
    if (answer.optionId !== "approve") return "Tap Approve or Reject on the card.";
    // Re-check against today's graph and policies; the same plan hash or nothing starts.
    let why: string | undefined;
    try {
      const r = planChangeset(requestOf(cs.plan), planCtx(cs.id));
      if (!r.ok) why = r.problems.join(" | ");
      else if (r.hash !== cs.planHash) why = "the catalogue or the checks changed since this card; propose again";
    } catch (e) {
      why = `the plan could not be checked again (${e instanceof Error ? e.message : "error"})`;
    }
    if (why !== undefined) {
      if (ledger.transitionChangeset(cs.id, ["proposed"], "superseded", { outcome: cap(why, 300) }, now)) {
        cancelLegs(cs);
        event("changeset_superseded", { id: cs.id, reason: cap(why, 200) }, cs);
        say(`Change-set ${cs.id} was not started: ${cap(why, 300)}.`, cs);
      }
      return `Change-set ${cs.id} was not started: ${cap(why, 300)}.`;
    }
    if (!ledger.transitionChangeset(cs.id, ["proposed"], "running", { approvedBy: "operator", approvedRef: ref, approvedAt: now }, now)) {
      return `Change-set ${cs.id} is already ${ledger.changesetById(cs.id)?.state}.`;
    }
    event("changeset_approved", { id: cs.id, by: "operator", ref }, cs);
    void api.tick();
    return `Change-set ${cs.id} approved: step 1 starts now.`;
  }

  async function legHandler(ref: string, answer: EngineAnswer, ctx: { decisionId: string }): Promise<string> {
    const p = parseLegRef(ref);
    if (!p) return "That card is not valid any more.";
    if ("typed" in answer) return "Tap one of the buttons on the card.";
    const cs = ledger.changesetById(p.id);
    if (!cs) return "That change-set is gone.";
    if (FINAL_CHANGESET_STATES.includes(cs.state)) return `Change-set ${cs.id} is already ${cs.state}.`;
    const legs = ledger.legsOf(cs.id);
    const leg = legs.find((l) => l.key === p.key);
    if (!leg) return "That step is gone.";
    const id = answer.optionId as OptionId;
    const now = d.now();
    const record = (): void => event("changeset_decision", { id: cs.id, leg: leg.key, why: p.why, answer: id, by: "operator", ref: ctx.decisionId }, cs);
    switch (id) {
      case "retry": { record(); return (await api.retryLeg(cs.id, leg.key, "operator")).text; }
      case "cancel": { record(); return api.cancel(cs.id, "operator").text; }
      case "keep": {
        record();
        ledger.setMeta(laterKey(cs, leg, ref), { at: now }, now);
        return "Kept waiting. Neo asks again later.";
      }
      case "skip": {
        if (!(cs.kind === "additive" && leg.role === "consumer") || leg.state !== "failed") return "That step cannot be skipped.";
        if (!moveLeg(cs, leg, "skipped", "finished without it by the operator")) return "That step already changed.";
        record(); threadLine(cs, ledger.legsOf(cs.id), { ...leg, state: "skipped" }, "skipped");
        return "Finished without that step. It keeps the old behaviour.";
      }
      case "keepBoth": {
        if (leg.role !== "contract") return "Only the last step can keep both forms.";
        if (leg.state === "checking" && !moveLeg(cs, leg, "failed", "the old form is kept")) return "That step already changed.";
        const cur = ledger.legsOf(cs.id).find((l) => l.id === leg.id)!;
        if (!moveLeg(cs, cur, "skipped", "both forms are kept by the operator")) return "That step already changed.";
        record(); threadLine(cs, ledger.legsOf(cs.id), { ...leg, state: "skipped" }, "skipped");
        // A removal commit exists (a coverage card, or a leg whose gate failed): it stays on the branch. Say so, and keep one item open.
        if (leg.headSha && SHA_RE.test(leg.headSha) && !leg.noChange) return raiseRemovalKept(cs, leg);
        return "Both forms are kept. The change ends with nothing removed.";
      }
      case "live": {
        if (p.why !== "confirm" || !p.env) return "Nothing to confirm.";
        const e = p.env;
        recordConfirm(cs, leg, e, "operator", ctx.decisionId);
        record();
        return `Recorded: step ${leg.seq} is live in ${e}.`;
      }
      case "confirmAll": {
        if (p.why !== "coverage" || !leg.gate) return "Nothing to confirm.";
        const gaps = gateGaps(leg.gate);
        const confirmed = [...leg.gate.confirmed, ...gaps.map((g) => ({ consumer: g.consumer, env: g.env, by: "operator", ref: ctx.decisionId, at: now }))];
        ledger.patchLeg(leg.id, leg.state, { gate: { ...leg.gate, confirmed } }, now);
        for (const g of gaps) event("changeset_live_confirmed", { id: cs.id, leg: leg.key, env: g.env, consumer: g.consumer, by: "operator", ref: ctx.decisionId }, cs);
        record();
        return `Recorded ${gaps.length} confirmations.`;
      }
      case "continue": {
        if (p.why !== "split") return "Nothing to continue.";
        const paused = legs.filter((l) => l.state === "paused" && l.reason?.startsWith("split:"));
        const pairs = new Set(paused.map((l) => l.reason!.slice("split:".length)));
        // An additive split pauses nothing: the card's own leg and each unordered leg with a commit make the pair (same key order as splitWatch).
        for (const o of legs) {
          if (o.id === leg.id || !o.headSha || !leg.headSha || !unordered(o.key, leg.key, cs.plan)) continue;
          pairs.add(o.key < leg.key ? `${o.key}|${leg.key}` : `${leg.key}|${o.key}`);
        }
        for (const pair of pairs) ledger.setMeta(`${SPLIT_OK_PREFIX}${cs.id}:${pair}`, { at: now, by: "operator" }, now);
        record();
        void api.tick();
        return "Going on. The paused steps start when their turn comes.";
      }
      default: return "Tap one of the buttons on the card.";
    }
  }

  // ---- public ----
  const api: ChangesetRunnerWithIdle = {
    create,
    async tick() {
      if (ticking) return;
      ticking = true;
      running = (async () => {
        try {
          if (!d.cfg().enabled) return;
          for (const cs of ledger.changesetsInStates(["proposed", "running", "needs_operator"])) {
            try { await tickOne(cs.id); } catch (e) { faults.report("changeset.tick", e, { changeset: cs.id }); }
          }
          for (const cs of ledger.cancelledWithLegsIn(["running", "checking"])) {
            try { await tickCancelled(cs.id); } catch (e) { faults.report("changeset.tick", e, { changeset: cs.id }); }
          }
        } catch (e) {
          faults.report("changeset.tick", e);
        } finally {
          ticking = false;
        }
      })();
      await running;
    },
    status(id) {
      const open = ledger.changesetsInStates(["proposed", "running", "needs_operator"]);
      const rows = id === undefined ? open : [ledger.changesetById(id)].filter((r): r is ChangesetRow => !!r);
      const list = rows.map((r) => csFacts(r, ledger.legsOf(r.id)));
      if (id === undefined) return { list };
      const one = rows[0];
      return one ? { list, sheet: csFacts(one, ledger.legsOf(one.id), true), legs: ledger.legsOf(one.id) } : { list };
    },
    cancel(id, by) {
      const cs = ledger.changesetById(id);
      if (!cs) return { ok: false, text: `There is no change-set ${id}.` };
      if (FINAL_CHANGESET_STATES.includes(cs.state)) return { ok: false, text: `Change-set ${id} is already ${cs.state}.` };
      const now = d.now();
      if (!ledger.transitionChangeset(id, ["proposed", "running", "needs_operator"], "cancelled", { outcome: `cancelled by ${by}` }, now)) {
        return { ok: false, text: `Change-set ${id} already changed.` };
      }
      cancelLegs(cs);
      const cur = ledger.changesetById(id) ?? cs;
      finish(cur, "changeset_cancelled");
      event("changeset_cancelled", { id, by }, cs);
      return { ok: true, text: csResultLine({ id, title: cs.title, state: "cancelled", outcome: "Steps already live stay as they are; every running version keeps working." }) };
    },
    confirmLeg(id, key, envName, by) {
      const cs = ledger.changesetById(id);
      if (!cs || FINAL_CHANGESET_STATES.includes(cs.state)) return { ok: false, text: cs ? `Change-set ${id} is already ${cs.state}.` : `There is no change-set ${id}.` };
      const leg = ledger.legsOf(id).find((l) => l.key === key);
      if (!leg) return { ok: false, text: `Change-set ${id} has no step ${key}.` };
      if (!isEnv(envName) || !cs.envs.includes(envName)) return { ok: false, text: `Change-set ${id} does not target "${envName.slice(0, 40)}".` };
      if (leg.state !== "ready") return { ok: false, text: `Step ${key} is ${leg.state}, not ready: only a ready step can be confirmed live.` };
      recordConfirm(cs, leg, envName, by, `command:${by}`);
      void api.tick();
      return { ok: true, text: `Recorded: step ${leg.seq} is live in ${envName}.` };
    },
    async retryLeg(id, key, by) {
      const cs = ledger.changesetById(id);
      if (!cs || FINAL_CHANGESET_STATES.includes(cs.state)) return { ok: false, text: cs ? `Change-set ${id} is already ${cs.state}.` : `There is no change-set ${id}.` };
      const leg = ledger.legsOf(id).find((l) => l.key === key);
      if (!leg) return { ok: false, text: `Change-set ${id} has no step ${key}.` };
      if (leg.state !== "failed") return { ok: false, text: `Step ${key} is ${leg.state}, not failed.` };
      const pl = cs.plan.legs.find((l) => l.key === key);
      if (!pl) return { ok: false, text: "That step is not in the plan." };
      const old = leg.todoId !== undefined ? ledger.todoById(leg.todoId) : undefined;
      let todoId: number;
      try {
        if (old && old.status === "failed") {
          d.queue.retry(old.id);
          todoId = old.id;
        } else {
          // A cancelled todo, or a todo that ended while its gate failed, gets one new todo.
          await d.queue.submit({
            project: leg.project, brief: pl.task, workClass: d.cfg().legWorkClass, ...(causeOf(cs) ? { cause: causeOf(cs)! } : {}),
            engineSize: pl.size, workKind: pl.workKind, acceptance: pl.acceptance, changesetLegId: leg.id,
          });
          const fresh = ledger.openTodoForLeg(leg.id);
          if (!fresh) return { ok: false, text: "The step could not be queued again. Try again later." };
          todoId = fresh.id;
        }
      } catch (e) {
        faults.report("changeset.retry", e, { changeset: id });
        return { ok: false, text: "The step could not be queued again. Try again later." };
      }
      if (!ledger.transitionLeg(leg.id, ["failed"], "queued", { reason: `retried by ${by}`, attempts: leg.attempts + 1, gate: null as never, todoId }, d.now())) {
        return { ok: false, text: "That step already changed." };
      }
      event("changeset_leg", { id, leg: key, from: "failed", to: "queued", reason: `retried by ${by}` }, cs);
      // The leg is not failed any more: its card is stale, and a late tap on it must not act on the new run.
      try { const open = openEngineDecision(ledger, "changeset-leg", legDecisionRef(id, key, "failed")); if (open) closeEngineDecision(ledger, open.id, `step ${leg.seq} was retried`); } catch { /* best effort */ }
      return { ok: true, text: `Retrying step ${leg.seq} (${leg.project}).` };
    },
    idle: async () => {
      for (;;) {
        const pending = [...gates.values(), ...(ticking && running ? [running] : [])];
        if (pending.length === 0) return;
        await Promise.allSettled(pending);
      }
    },
  };

  registerEngineHandler("changeset", (ref, answer) => approvalHandler(ref, answer));
  registerEngineHandler("changeset-leg", (ref, answer, ctx) => legHandler(ref, answer, ctx));
  return api;
}
