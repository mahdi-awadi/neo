/**
 * Deploy proposals, the card and the approval (W5 T20, spec §3.11, §8.2, §8.3, §8.9, ADR-0096).
 *
 * `propose` checks in the order of spec §8.2 and the first failure is one plain sentence, a `deploy_refused` event
 * and no row. A proposal needs a verified image identity (digests from the registry, the revision label equal to
 * the sha) and deploy evidence (or a passing revision check) before a card exists. `answer` is the only place a
 * row becomes `approved`: the admin, the current hash, the `proposed` state, no active deploy, and for break-glass a
 * second tap within `breakGlassConfirmMs`. Fail closed: a missing fact, a thrown error or a timeout is a refusal.
 *
 * The steps after `approved` (preflight, pull, up, windows, rollback, boot reconcile) belong to the stepper
 * (deploy-stepper.ts, T21); `tick` runs one pass of it and arms the runner's own timer while a deploy is active.
 */
import type { DeployCfg } from "./deploy-cfg";
import { autoRollbackAllowed, compatFor, migrationFiles, type CompatClaim } from "./deploy-compat";
import { findEvidence } from "./deploy-evidence";
import { manifestHash, proposalKey } from "./deploy-manifest";
import { IMAGE_RE } from "./deploy-protocol";
import { revisionMatches } from "./deploy-machine";
import { HOST_ATTENTION_PROJECT, versionBelow } from "./host-heartbeat";
import { ACTIVE_STATES, type CompatCellResult, type CompatEntry, type DeployKind, type DeployManifest, type DeployState, type DeployTarget, type Environment, type MigrationCompat } from "./deploy-types";
import type { HostTransport } from "./host-transport";
import type { AttentionDraft, CompatCellKey, DeployRow, Ledger, NewDeploy } from "./ledger";
import { OPERATOR_ACTIONS, operatorAnswer, reconcileAtBoot, stepAll } from "./deploy-stepper";
import type { ResolvedImage } from "./oci-client";
import type { ProjectRegistry } from "./project-registry";
import type { VerifyHub } from "./verify-hub";
import { translator } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";

const t = translator(EN);

export interface ProposeInput {
  project: string; env: Environment; ref?: string; services?: string[]; kind?: DeployKind; reason: string;
  cause?: { incidentId?: number; todoId?: number; thread?: string }; breakGlass?: { reason: string };
}
export type Caller =
  | { kind: "operator"; by: string } | { kind: "engine"; by: string } | { kind: "company"; sessionId?: string; orderId?: string }
  | { kind: "worker"; project: string; sessionId?: string; orderId?: string; customerDriven: boolean };
/** One cell a proposal needs (W6 §7.8). `key` is absent when no consumer-side check covers the API: the cell is `unchecked`. */
export interface CompatCellPlan {
  /** The other party: the consumer when this project provides the API, the provider when it consumes it. */
  project: string; api: string; role: "provider" | "consumer"; env: Environment; key?: CompatCellKey;
}
/** The compatibility step's dependency. Present only when `catalog.enabled` and `verify.contracts.matrix.onProposal`. */
export interface DeployCompat {
  enabled(): boolean;
  /** The cells of a deploy; undefined or empty = the project has no graph edges that matter, so the step is inert. */
  plan(i: { project: string; folder: string; env: Environment; sha: string; liveSha?: string }):
    CompatCellPlan[] | undefined | Promise<CompatCellPlan[] | undefined>;
  /** Runs one missing cell (`hub.verifyCell`); it caches its own row. */
  run(cell: CompatCellPlan): Promise<{ result: string; reason?: string }>;
  /** `verify.contracts.matrix.unavailableRetryMs`. */
  retryMs(): number;
}
export type ProposeResult = { ok: true; id: number; state: "checking" | "proposed"; text: string } | { ok: false; text: string };
export type CardAction = "approve" | "confirm" | "reject" | "cancel" | "rollback_app" | "rollback_confirm"
  | "keep_live" | "handled" | "retry_rollback";
export interface CardAnswer { action: CardAction; hash?: string; by: string; surface: "telegram" | "web"; ref: string }
export interface DeployStatusView {
  frozen: boolean;
  targets: Array<{
    project: string; env: Environment; host: string; owner: string; hostFrozen: boolean; hostReachable?: boolean;
    live?: LiveBelief; open?: { id: number; state: DeployState }; active?: { id: number; state: DeployState };
    recent: Array<{ id: number; state: DeployState; sha: string; at: number }>;
  }>;
}
export interface DeployRunner {
  propose(p: ProposeInput, c: Caller): Promise<ProposeResult>;
  answer(id: number, a: CardAnswer): Promise<{ ok: boolean; text: string }>;
  tick(): Promise<void>;
  status(project?: string, env?: Environment): DeployStatusView;
  freeze(on: boolean, by: string): string;
  /** Records the images that run now as the live version. `ok` is true only when it did so; `text` is the plain answer. */
  adopt(project: string, env: Environment, by: string): { ok: boolean; text: string };
}
/** The runner plus `idle()`: resolves when every background revision check has finished (tests, shutdown). */
export type DeployRunnerWithIdle = DeployRunner & { idle(): Promise<void>; reconcileAtBoot(): Promise<void> };

export interface LiveBelief { sha: string; digests: Record<string, string>; deployId?: number; at: number }
export interface CardContextLite { armed?: boolean }
export interface DeployCards {
  post(row: DeployRow): Promise<{ chatId: number; messageId: number } | undefined>;
  edit(row: DeployRow, ctx?: CardContextLite): Promise<void>;
  /** One line in the deploy's thread (a failed revision check). */
  note?(row: DeployRow, text: string): Promise<void>;
}
export interface DeployRunnerDeps {
  ledger: Ledger;
  registry: ProjectRegistry;
  transport: HostTransport;
  resolveImage: (repo: string, tag: string, platform: string) => Promise<ResolvedImage | { error: string }>;
  hub: Pick<VerifyHub, "verifyRevision" | "freeze">;
  git: {
    revParse(folder: string, ref: string): string | undefined;
    isAncestor(folder: string, a: string, b: string): boolean;
    changedFiles(folder: string, a: string, b: string): string[] | undefined;
    /** Newest-first commits of a branch (for "ready"); undefined when unreadable. */
    recent(folder: string, branch: string, limit: number): string[] | undefined;
  };
  cards: DeployCards;
  /** The W6 compatibility step on proposals. Absent = proposals behave as before. */
  compat?: DeployCompat;
  cfg: () => DeployCfg;
  policyHash: (folder: string) => string | undefined;
  claimsFor: (folder: string, from: string, to: string) => CompatClaim[];
  /** The accepted policy's `paths.migration`, else the engine's `whatChanged.migrationGlobs`. */
  migrationGlobs: (folder: string) => string[];
  /** True when this tap comes from the admin (Telegram `admin.isAdmin`, the console admin session). */
  isAdmin: (a: CardAnswer) => boolean;
  /** The id of the verification row `findEvidence` found (the ledger fact has only its time). */
  evidenceId?: (folder: string, sha: string, policyHash: string) => number | undefined;
  /** The projects with deploy targets (status without a project). */
  projects?: () => string[];
  now: () => number;
  trace?: (event: string, data: Record<string, unknown>) => void;
  /** Raises a deploy item (deploy_stuck, deploy_slow_step, version_unconfirmed, deploy_rollback_failed). */
  raise?: (draft: AttentionDraft) => void;
  /** One GET of the environment's public health URL, from the engine (spec §8.5). */
  probePublic?: (url: string) => Promise<{ ok: boolean; status?: number }>;
  /** The sha the environment's version URL shows now; undefined = unreadable. */
  fetchVersion?: (target: DeployTarget) => Promise<string | undefined>;
  /** The runner's own timer while a deploy is active. Off when absent (the daemon wires it). Returns a cancel. */
  timer?: (fn: () => void, ms: number) => () => void;
}

/** Named facts (not tunables): how far "ready" looks back, the meta keys, the event kinds. */
export const READY_SCAN_COMMITS = 200;
export const FREEZE_META = "deploy-freeze";
export const liveMetaKey = (project: string, env: Environment): string => `deploy-live:${project}:${env}`;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HASH_MIN = 12;

interface StatusService { name: string; repo: string; image?: string }
interface StatusProject { services: StatusService[]; backup: boolean }
interface StatusData { host?: string; env?: string; projects: Record<string, StatusProject> }

const cellEntry = (c: CompatCellPlan, result: CompatCellResult): CompatEntry =>
  ({ project: c.project, api: c.api, role: c.role, env: c.env, result });
/** Fail closed: anything that is not exactly a known result reads as `unavailable`, never as a pass. */
const asCellResult = (v: unknown): CompatCellResult =>
  v === "pass" || v === "fail" || v === "unchecked" ? v : "unavailable";

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The one reader of the global deploy freeze flag (the runner and the stepper both ask it). */
export function readFreeze(ledger: Pick<Ledger, "getMeta">): boolean {
  const v = ledger.getMeta(FREEZE_META)?.value;
  return isRec(v) ? v.on === true : v === true;
}

/** The one reader of the engine's live-image record for a target; undefined when none or malformed. */
export function readLive(ledger: Pick<Ledger, "getMeta">, project: string, env: Environment): LiveBelief | undefined {
  const v = ledger.getMeta(liveMetaKey(project, env))?.value;
  if (!isRec(v) || typeof v.sha !== "string" || !isRec(v.digests)) return undefined;
  const digests: Record<string, string> = {};
  for (const [k, x] of Object.entries(v.digests)) if (typeof x === "string") digests[k] = x;
  return {
    sha: v.sha, digests, ...(typeof v.deployId === "number" ? { deployId: v.deployId } : {}),
    at: typeof v.at === "number" ? v.at : 0,
  };
}

/** The parts of a shim `status` answer the runner reads. Anything else is dropped; undefined when not an object. */
export function parseStatus(raw: unknown): StatusData | undefined {
  if (!isRec(raw)) return undefined;
  const projects: Record<string, StatusProject> = {};
  if (isRec(raw.projects)) {
    for (const [name, p] of Object.entries(raw.projects)) {
      if (!isRec(p)) continue;
      const services: StatusService[] = [];
      if (Array.isArray(p.services)) {
        for (const s of p.services) {
          if (isRec(s) && typeof s.name === "string" && typeof s.repo === "string") {
            services.push({ name: s.name, repo: s.repo, ...(typeof s.image === "string" ? { image: s.image } : {}) });
          }
        }
      }
      projects[name] = { services, backup: p.backup !== undefined && p.backup !== null && p.backup !== false };
    }
  }
  return {
    ...(typeof raw.host === "string" ? { host: raw.host } : {}),
    ...(typeof raw.env === "string" ? { env: raw.env } : {}),
    projects,
  };
}

/** `{sha}` and `{sha7}` in the target's image tag template. */
export function imageTagFor(template: string, sha: string): string {
  return template.replaceAll("{sha7}", sha.slice(0, 7)).replaceAll("{sha}", sha);
}

function causeText(c: ProposeInput["cause"]): string | undefined {
  if (!c) return undefined;
  const parts: string[] = [];
  if (c.incidentId !== undefined) parts.push(`incident:${c.incidentId}`);
  if (c.todoId !== undefined) parts.push(`todo:${c.todoId}`);
  if (c.thread) parts.push(`thread:${c.thread}`);
  return parts.length ? parts.join(",") : undefined;
}

class Refuse extends Error {}
const refuse = (text: string): never => { throw new Refuse(text); };

export function createDeployRunner(d: DeployRunnerDeps): DeployRunnerWithIdle {
  const { ledger } = d;
  const background = new Set<Promise<void>>();
  const armed = new Map<number, { at: number; by: string }>();
  let opCounter = 0;

  const event = (kind: string, data: Record<string, unknown>): void => {
    try { ledger.recordEvent(kind, { data }); } catch { /* the trail is best effort; the CAS is the fact */ }
    try { d.trace?.(kind, data); } catch { /* ignore */ }
  };
  const stateEvent = (row: DeployRow, from: DeployState, to: DeployState, extra: Record<string, unknown> = {}): void =>
    event("deploy_state", { id: row.id, project: row.project, env: row.env, from, to, ...extra });
  const editCard = async (id: number, ctx?: CardContextLite): Promise<void> => {
    try {
      const r = ledger.deployById(id);
      if (r) await d.cards.edit(r, ctx);
    } catch { /* a failed edit leaves old buttons; the row's state and hash refuse a stale tap */ }
  };
  const nextOpId = (): string => `st.${d.now().toString(36)}.${(opCounter++).toString(36)}`;
  const liveOf = (project: string, env: Environment): LiveBelief | undefined => readLive(ledger, project, env);
  const frozen = (): boolean => readFreeze(ledger);

  /** Spec §8.2 step 2: the host's status, from the last good heartbeat when fresh, else one read-only call. */
  async function statusOf(host: NonNullable<ReturnType<ProjectRegistry["host"]>>, project: string): Promise<StatusData> {
    const cfg = d.cfg();
    const hrow = ledger.hostRow(host.name);
    if (!hrow) return refuse(`Host ${host.name} has no check yet. Run the first host check, then propose again.`);
    if (hrow.frozen) return refuse(`Host ${host.name} is frozen${hrow.frozenReason ? ` (${hrow.frozenReason})` : ""}. Clear it first.`);
    if (hrow.shimVersion === undefined || versionBelow(hrow.shimVersion, cfg.minShimVersion)) {
      return refuse(`The deploy shim on ${host.name} is older than ${cfg.minShimVersion}. Update it first.`);
    }
    // The heartbeat raises an open host_mismatch item (it does not freeze the host): refuse while one is open.
    const mismatch = ledger.attentionRows(HOST_ATTENTION_PROJECT, "deploy")
      .some((r) => r.kind === "host_mismatch" && r.key === host.name && r.resolvedAt === undefined);
    if (mismatch) return refuse(`Host ${host.name} reports another identity than the registry (host_mismatch is open). Fix that first.`);
    let data: StatusData | undefined;
    if (hrow.status !== undefined && hrow.lastOkAt !== undefined && d.now() - hrow.lastOkAt <= cfg.statusFreshMs) {
      data = parseStatus(hrow.status);
    } else {
      const r = await d.transport.call(host, "status", { opId: nextOpId(), project });
      if (!r.ok) return refuse(`Host ${host.name} did not answer a status call (${r.error.kind}). Nothing was proposed.`);
      if (!r.res.ok) return refuse(`Host ${host.name} refused the status call. Nothing was proposed.`);
      if (r.res.truncated) return refuse(`Host ${host.name} sent a cut status answer. Nothing was proposed.`);
      data = parseStatus(r.res.data);
      if (data) {
        try { ledger.upsertHostStatus(host.name, { status: r.res.data }, d.now()); } catch { /* the answer is still used once */ }
      }
    }
    if (!data) return refuse(`Host ${host.name} sent a status answer that cannot be read. Nothing was proposed.`);
    if (data.host !== host.name || data.env !== host.env) {
      return refuse(`Host ${host.name} reports itself as ${data.host ?? "?"}/${data.env ?? "?"}: it does not match the registry. Fix that first.`);
    }
    return data;
  }

  async function doPropose(p: ProposeInput, c: Caller): Promise<ProposeResult> {
    const cfg = d.cfg();
    const now = d.now();
    const kind: DeployKind = p.kind ?? "deploy";
    // 1. switches and caller
    if (!cfg.enabled) refuse("Deploys are off (deploy.enabled is false).");
    if (frozen()) refuse("Deploys are frozen. The operator lifts it with /deploy resume.");
    if (c.kind === "worker" && c.customerDriven) refuse("A customer-driven session cannot propose a deploy.");
    if (typeof p.reason !== "string" || p.reason.trim() === "") refuse("Give a reason for the deploy.");
    if (c.kind === "engine" && (typeof c.by !== "string" || c.by.trim() === "")) refuse("An engine proposal names who proposed it.");
    const bg = p.breakGlass !== undefined;
    if (bg) {
      if (c.kind === "worker" && !cfg.workerBreakGlass) refuse("A worker cannot propose a break-glass deploy.");
      if (c.kind === "engine") refuse("The engine cannot propose a break-glass deploy.");
      if (p.breakGlass!.reason.trim().length < cfg.breakGlassMinReason) {
        refuse(`A break-glass reason needs at least ${cfg.breakGlassMinReason} characters.`);
      }
      if (c.kind !== "operator" && causeText(p.cause) === undefined) refuse("A break-glass deploy needs a cause: an incident, a todo or a thread.");
    }
    // 3. who may name which project
    if (c.kind === "worker" && c.project !== p.project) refuse(`A worker can propose only for its own project (${c.project}).`);
    // 2. the target and its host
    const target = d.registry.target(p.project, p.env);
    if (!target) return refuse(`${p.project} has no ${p.env} deploy target.`);
    if (target.owner !== "neo") return refuse(`${p.project}/${p.env} is not owned by Neo, so Neo does not deploy it.`);
    const host = d.registry.host(target.host);
    if (!host) return refuse(`Host ${target.host} is not in the registry.`);
    const status = await statusOf(host, target.project);
    const sp = status.projects[target.project];
    if (!sp) return refuse(`Host ${host.name} does not list ${target.project}.`);
    const live = liveOf(target.project, target.env);
    const skips: string[] = [];

    // 4. the commit
    let sha: string;
    let prevDigests: Record<string, string> | undefined;
    let prevSha: string | undefined;
    let rollbackDigests: Record<string, string> | undefined;
    if (kind === "rollback") {
      const lrow = live?.deployId !== undefined ? ledger.deployById(live.deployId) : undefined;
      if (!live || !lrow || !lrow.prevSha || !lrow.prevDigests || Object.keys(lrow.prevDigests).length === 0) {
        return refuse(`${target.project}/${target.env} has no previous version recorded to roll back to.`);
      }
      sha = lrow.prevSha;
      rollbackDigests = lrow.prevDigests;
      prevSha = live.sha;
      prevDigests = live.digests;
    } else {
      const ref = (p.ref ?? "ready").trim();
      if (ref === "ready") {
        const policyHash = d.policyHash(target.folder);
        const branch = target.fromBranch;
        if (!branch) return refuse("This target names no branch, so \"ready\" has no meaning. Give a commit sha.");
        const commits = d.git.recent(target.folder, branch, READY_SCAN_COMMITS);
        if (!commits) return refuse(`Could not read the commits of ${branch}. Give a commit sha.`);
        const found = policyHash === undefined ? undefined
          : commits.find((s) => findEvidence(ledger, target.folder, s, policyHash) !== undefined);
        if (!found) return refuse(`No recent commit on ${branch} has passing checks under the accepted policy. Give a commit sha.`);
        sha = found;
      } else {
        const lower = ref.toLowerCase();
        // Never a branch, a tag or HEAD~1: only hex, and the resolved commit must start with it.
        if (!SHA_RE.test(lower)) return refuse("Give a commit sha or ready. A branch name, a tag or HEAD~1 is not accepted.");
        const full = d.git.revParse(target.folder, lower);
        if (!full || !/^[0-9a-f]{40}$/.test(full) || !full.startsWith(lower)) {
          return refuse(`The commit ${lower} is not in the repository of ${target.project} (no fetch is done).`);
        }
        sha = full;
      }
      if (target.fromBranch && !d.git.isAncestor(target.folder, sha, target.fromBranch)) {
        if (!bg) return refuse(`${sha.slice(0, 7)} is not on ${target.fromBranch}.`);
        skips.push(`the ${target.fromBranch} branch rule`);
      }
      prevSha = live?.sha;
      prevDigests = live?.digests;
    }

    // 5. services
    const known = new Map(sp.services.map((s) => [s.name, s]));
    const wanted = p.services && p.services.length > 0 ? [...new Set(p.services)] : sp.services.map((s) => s.name);
    if (wanted.length === 0) return refuse(`Host ${host.name} lists no services for ${target.project}.`);
    for (const w of wanted) if (!known.has(w)) return refuse(`Service ${w} is not configured on ${host.name} for ${target.project}.`);

    // 6. identity
    const images: Record<string, string> = {};
    if (kind === "rollback") {
      for (const s of wanted) {
        const img = rollbackDigests![s];
        if (!img || !IMAGE_RE.test(img)) return refuse(`No recorded image for service ${s} to roll back to.`);
        images[s] = img;
      }
    } else {
      const tag = imageTagFor(target.imageTag, sha);
      for (const s of wanted) {
        const svc = known.get(s)!;
        const r = await d.resolveImage(svc.repo, tag, host.platform);
        if ("error" in r) return refuse(`Image ${svc.repo}:${tag} cannot be verified: ${r.error}.`);
        if (!DIGEST_RE.test(r.digest)) return refuse(`The registry gave no valid digest for ${svc.repo}:${tag}.`);
        if (r.revision !== undefined) {
          if (!revisionMatches(r.revision, sha)) return refuse(`The image of ${s} was built from ${r.revision.slice(0, 12)}, not from ${sha.slice(0, 7)}. Break-glass cannot skip this.`);
        } else if (target.identity === "label") {
          return refuse(`The image of ${s} has no revision label, so it cannot be tied to ${sha.slice(0, 7)}.`);
        }
        images[s] = `${svc.repo}@${r.digest}`;
      }
    }

    // 7. migrations
    let migrations: string[] = [];
    let compat: MigrationCompat = "none";
    let changed: string[] | undefined;
    const base = kind === "rollback" ? sha : (live?.sha || d.ledger.deployHistory(target.project, 1, target.env)[0]?.to);
    if (kind === "rollback") {
      // What a rollback would leave behind: the migrations between the older and the live version.
      const files = live ? d.git.changedFiles(target.folder, sha, live.sha) : undefined;
      const mig = files ? migrationFiles(files, d.migrationGlobs(target.folder)) : [];
      compat = files === undefined || !live ? "unknown"
        : compatFor({ migrations: mig, claims: d.claimsFor(target.folder, sha, live.sha), liveKnown: true });
      if (compat === "forward_only" || compat === "unknown") {
        if (!bg) return refuse(`Rolling back across ${compat === "unknown" ? "a migration that may be forward-only" : "a forward-only migration"} needs break-glass.`);
        skips.push("the forward-only rollback rule");
      }
    } else {
      if (base) changed = d.git.changedFiles(target.folder, base, sha);
      if (base && changed) {
        migrations = migrationFiles(changed, d.migrationGlobs(target.folder));
        compat = compatFor({ migrations, claims: d.claimsFor(target.folder, base, sha), liveKnown: true });
      } else {
        compat = "unknown";
      }
      if ((migrations.length > 0 || compat === "unknown") && !sp.backup) {
        return refuse("This deploy has migrations (or the live version is unknown) and the host has no backup: configure a backup command first.");
      }
    }
    const prodConfigChanged = changed ? migrationFiles(changed, target.prodConfigGlobs) : [];

    // 8. evidence
    const policyHash = d.policyHash(target.folder);
    const found = policyHash === undefined ? undefined : findEvidence(ledger, target.folder, sha, policyHash);
    let evidence: DeployManifest["evidence"];
    let state: "checking" | "proposed";
    if (found && policyHash !== undefined) {
      evidence = { verificationId: d.evidenceId?.(target.folder, sha, policyHash) ?? 0, policyHash };
      state = "proposed";
    } else if (kind === "rollback" || bg) {
      evidence = { pending: "revision_check" };
      state = "proposed";
      if (bg) skips.push("deploy evidence");
    } else {
      if (policyHash === undefined) return refuse("No accepted verification policy is readable for this project, so there is no way to check the commit.");
      evidence = { pending: "revision_check" };
      state = "checking";
    }

    // 8b. the compatibility step (W6 §7.8): after evidence, before the open proposal
    let compatibility: CompatEntry[] | undefined;
    let pendingCells: CompatCellPlan[] = [];
    let compatFail: string | undefined;
    if (kind === "deploy" && d.compat) {
      let cells: CompatCellPlan[] | undefined;
      try {
        if (d.compat.enabled()) cells = await d.compat.plan({ project: target.project, folder: target.folder, env: target.env, sha, ...(live?.sha ? { liveSha: live.sha } : {}) });
      } catch (e) {
        if (!bg) return refuse(`The compatibility check could not be planned (${e instanceof Error ? e.message : "error"}). Nothing was proposed.`);
        skips.push("the compatibility check");
      }
      if (cells && cells.length > 0) {
        const known = cells.map((c) => ({ c, r: cachedCell(c) }));
        const failed = known.find((k) => k.r === "fail");
        const missing = known.some((k) => k.r === undefined);
        const have = known.flatMap((k) => (k.r === undefined ? [] : [cellEntry(k.c, k.r)]));
        if (bg) {
          // Break-glass never runs the cells; what is cached is shown, and a failing or missing cell is a recorded skip.
          if (failed || missing) skips.push("the compatibility check");
          if (have.length > 0) compatibility = have;
        } else if (failed) {
          compatibility = have;
          compatFail = cellFailText(failed.c);
          state = "checking"; // the row is written, then ends failed with one thread line and no card
        } else if (missing) {
          pendingCells = cells;
          state = "checking";
        } else {
          compatibility = have;
        }
      }
    }

    const manifest: DeployManifest = {
      v: 1, kind, project: target.project, env: target.env, host: host.name, services: wanted, images, sha,
      ...(prevSha ? { prevSha } : {}), ...(target.fromBranch ? { fromBranch: target.fromBranch } : {}),
      migrations: kind === "rollback" ? [] : migrations, compat,
      backup: kind === "rollback" ? false : migrations.length > 0 || compat === "unknown",
      autoRollback: kind === "rollback" ? false : autoRollbackAllowed(compat),
      evidence,
      verify: { windows: cfg.verify.windows, windowMs: cfg.verify.windowMs, sampleMs: cfg.verify.sampleMs },
      prodConfigChanged, firstNeoDeploy: kind === "deploy" && live === undefined,
      ...(bg ? { breakGlass: { reason: p.breakGlass!.reason.trim(), skips } } : {}),
      ...(compatibility ? { compatibility } : {}),
      reason: p.reason.trim(), ...(p.cause ? { cause: p.cause } : {}),
    };
    const cause = causeText(p.cause);
    const proposedBy = c.kind === "operator" ? `operator:${c.by}` : c.kind === "engine" ? `engine:${c.by.trim()}` : c.kind === "company" ? "company" : `worker:${c.project}`;
    const nd: NewDeploy = {
      project: target.project, folder: target.folder, env: target.env, host: host.name, kind, state,
      manifest, manifestHash: manifestHash(manifest), proposalKey: proposalKey(manifest), sha, digests: images,
      ...(prevSha ? { prevSha } : {}), ...(prevDigests ? { prevDigests } : {}),
      ...("verificationId" in evidence && evidence.verificationId > 0 ? { evidenceId: evidence.verificationId } : {}),
      ...("policyHash" in evidence ? { policyHash: evidence.policyHash } : {}),
      migrationCompat: compat, breakGlass: bg, reason: manifest.reason, ...(cause ? { cause } : {}), proposedBy,
      ...("orderId" in c && c.orderId ? { orderId: c.orderId } : {}),
      ...("sessionId" in c && c.sessionId ? { sessionId: c.sessionId } : {}),
    };

    // 9. the open proposal
    const ins = ledger.insertProposal(nd, now);
    if ("existing" in ins) {
      const e = ins.existing;
      return { ok: true, id: e.id, state: e.state === "checking" ? "checking" : "proposed", text: `Deploy #${e.id} for this commit is already ${e.state}.` };
    }
    const row = ins.row;
    for (const sid of ins.supersededIds) {
      event("deploy_state", { id: sid, project: row.project, env: row.env, from: "open", to: "superseded", by: row.id });
      await editCard(sid);
    }
    event("deploy_proposed", { id: row.id, project: row.project, env: row.env, kind, sha, state, proposedBy, breakGlass: bg });
    if (bg) {
      event("break_glass", { id: row.id, project: row.project, env: row.env, reason: manifest.breakGlass!.reason, skips, proposedBy });
      try {
        ledger.openDecision({
          kind: "alert", project: row.project, folder: row.folder,
          question: `Break-glass deploy #${row.id} for ${row.project}/${row.env}: ${manifest.breakGlass!.reason}. Skips: ${skips.join(", ") || "none"}.`,
        }, now);
      } catch { /* the event stands */ }
    }
    if (compatFail !== undefined) {
      await failCheck(row, compatFail);
      return { ok: false, text: `Deploy #${row.id} stopped: ${compatFail}.` };
    }
    if (state === "proposed") await postCard(row);
    else track(runChecks(row, base ?? sha, pendingCells));
    const text = state === "proposed"
      ? `Deploy #${row.id} proposed: ${row.project} to ${row.env} at ${sha.slice(0, 7)}. The card is waiting for the admin.`
      : `Deploy #${row.id} is checking ${sha.slice(0, 7)} first. The card comes when the checks pass.`;
    return { ok: true, id: row.id, state, text };
  }

  async function postCard(row: DeployRow): Promise<void> {
    try {
      const at = await d.cards.post(row);
      if (at) ledger.patchDeploy(row.id, "proposed", { cardChatId: at.chatId, cardMessageId: at.messageId }, d.now());
    } catch { /* no card: the row is still in the console's needs-you list */ }
  }

  let cancelTimer: (() => void) | undefined;
  /** The runner's own timer: set only while a deploy is active, so an idle engine holds none (spec §8.8). */
  function arm(): void {
    if (!d.timer || cancelTimer) return;
    let active = false;
    try { active = d.ledger.deploysInStates(ACTIVE_STATES).length > 0; } catch { active = false; }
    if (!active) return;
    const cfg = d.cfg();
    cancelTimer = d.timer(() => {
      cancelTimer = undefined;
      void stepAll(d).catch(() => {}).finally(arm);
    }, Math.max(1, Math.min(cfg.verify.sampleMs, cfg.jobPollMs)));
  }

  function track(p: Promise<void>): void {
    const t = p.catch(() => {}).finally(() => { background.delete(t); });
    background.add(t);
  }

  /** A checking row ends `failed` with one thread line and no card (revision check or compatibility step). */
  async function failCheck(row: DeployRow, text: string): Promise<void> {
    const patch = { outcome: text, endedAt: d.now() };
    if (ledger.transitionDeploy(row.id, ["checking"], "failed", patch, d.now())) {
      stateEvent(row, "checking", "failed", { reason: text });
      const r = ledger.deployById(row.id);
      if (r) { try { await d.cards.note?.(r, `Deploy #${row.id} stopped: ${text}`); } catch { /* ignore */ } }
    }
  }

  /** The cached result of a cell: `unchecked` without a key; undefined = must run. Only an exact `pass` is a pass. */
  function cachedCell(c: CompatCellPlan): CompatCellResult | undefined {
    if (!c.key) return "unchecked";
    try {
      const r = d.ledger.cellGet(c.key, d.now(), d.compat?.retryMs() ?? 0);
      return r ? asCellResult(r.result) : undefined;
    } catch { return undefined; }
  }
  const cellFailText = (c: CompatCellPlan): string =>
    `the compatibility check failed: ${c.project} (${c.role === "provider" ? "consumer" : "provider"}) does not work with ${c.api} in ${c.env}`;

  /** The background checks of a `checking` row: its missing compatibility cells, then the revision check or the card. */
  async function runChecks(row: DeployRow, baseSha: string, cells: CompatCellPlan[]): Promise<void> {
    let cur = row;
    if (cells.length > 0) {
      try {
        const entries: CompatEntry[] = [];
        for (const c of cells) {
          let r = cachedCell(c);
          if (r === undefined) {
            try { r = asCellResult((await d.compat!.run(c)).result); } catch { r = "unavailable"; }
          }
          if (r === "fail") return await failCheck(row, cellFailText(c));
          entries.push(cellEntry(c, r));
        }
        const manifest: DeployManifest = { ...row.manifest, compatibility: entries };
        const hash = manifestHash(manifest);
        if (!ledger.patchDeploy(row.id, "checking", { manifest, manifestHash: hash }, d.now())) return; // superseded or cancelled
        cur = { ...row, manifest, manifestHash: hash };
      } catch (e) {
        return await failCheck(row, `the compatibility check failed (${e instanceof Error ? e.message : "error"})`);
      }
    }
    if ("pending" in cur.manifest.evidence) return runRevisionCheck(cur, baseSha);
    if (!ledger.transitionDeploy(row.id, ["checking"], "proposed", {}, d.now())) return;
    stateEvent(row, "checking", "proposed");
    const fresh = ledger.deployById(row.id);
    if (fresh) await postCard(fresh);
  }

  async function runRevisionCheck(row: DeployRow, baseSha: string): Promise<void> {
    const fail = (text: string): Promise<void> => failCheck(row, text);
    try {
      const out = await d.hub.verifyRevision({ deployId: row.id, project: row.project, folder: row.folder, sha: row.sha, baseSha, env: row.env });
      const accepted = d.policyHash(row.folder);
      if (out.result !== "pass") return await fail(out.reason || `the checks did not pass (${out.result})`);
      if (out.headSha !== row.sha) return await fail("the checks ran on another commit");
      if (!out.policyHash || out.policyHash !== accepted) return await fail("the checks ran under a policy that is not the accepted one");
      const manifest: DeployManifest = { ...row.manifest, evidence: { verificationId: out.id ?? 0, policyHash: out.policyHash } };
      const ok = ledger.transitionDeploy(row.id, ["checking"], "proposed", {
        manifest, manifestHash: manifestHash(manifest), policyHash: out.policyHash, ...(out.id !== undefined ? { evidenceId: out.id } : {}),
      }, d.now());
      if (!ok) return; // superseded or cancelled meanwhile
      stateEvent(row, "checking", "proposed");
      const fresh = ledger.deployById(row.id);
      if (fresh) await postCard(fresh);
    } catch (e) {
      await fail(`the revision check failed (${e instanceof Error ? e.message : "error"})`);
    }
  }

  async function doAnswer(id: number, a: CardAnswer): Promise<{ ok: boolean; text: string }> {
    const no = (text: string) => ({ ok: false, text });
    const row = ledger.deployById(id);
    if (!row) return no(`There is no deploy #${id}.`);
    const resolution = (OPERATOR_ACTIONS as readonly string[]).includes(a.action);
    if (!resolution && !["approve", "confirm", "reject", "cancel"].includes(a.action)) return no("That action is not a deploy card action.");
    if (!d.isAdmin(a)) return no("Only the admin can answer a deploy card.");
    const by = `${a.surface}:${a.by}`;
    if (a.action !== "cancel") {
      if (typeof a.hash !== "string" || a.hash.length < HASH_MIN || !/^[0-9a-f]+$/.test(a.hash) || !row.manifestHash.startsWith(a.hash)) {
        return no(`This card for deploy #${id} is out of date. Use the newest card.`);
      }
    }
    if (resolution) return operatorAnswer(d, row, a, armed);
    const now = d.now();
    if (a.action === "cancel") {
      const from = (["checking", "proposed", "approved"] as const).filter((s) => s === row.state);
      if (from.length === 0 || !ledger.transitionDeploy(id, [...from], "cancelled", { endedAt: now, outcome: `cancelled by ${by}` }, now)) {
        return no(`Deploy #${id} is ${row.state}; it cannot be cancelled.`);
      }
      armed.delete(id);
      stateEvent(row, row.state, "cancelled", { by });
      await editCard(id);
      return { ok: true, text: `Deploy #${id} is cancelled.` };
    }
    if (a.action === "reject") {
      if (row.state !== "proposed" && row.state !== "checking") return no(`Deploy #${id} is ${row.state}; nothing to reject.`);
      if (!ledger.transitionDeploy(id, [row.state], "rejected", { endedAt: now, outcome: `rejected by ${by}` }, now)) {
        return no(`Deploy #${id} changed state first.`);
      }
      armed.delete(id);
      stateEvent(row, row.state, "rejected", { by });
      await editCard(id);
      return { ok: true, text: `Deploy #${id} is rejected.` };
    }
    // approve / confirm
    if (row.state !== "proposed") return no(`Deploy #${id} is ${row.state}; nothing to approve.`);
    // No step starts while frozen. Refuse approval and say how to go on.
    if (frozen() || ledger.hostRow(row.host)?.frozen) {
      return no("Deploys are frozen, so nothing can be approved now. Lift it with /deploy resume (or clear the host), then tap again.");
    }
    const active = ledger.activeDeploy(row.project, row.env);
    if (active) return no(`#${active.id} is still running on ${row.project}/${row.env}; tap again when it ends.`);
    if (row.breakGlass) {
      if (a.action === "approve") {
        armed.set(id, { at: now, by });
        await editCard(id, { armed: true });
        return { ok: true, text: `Break-glass armed for deploy #${id}. Tap Confirm within ${Math.round(d.cfg().breakGlassConfirmMs / 60_000)} min.` };
      }
      const arm = armed.get(id);
      if (!arm || arm.by !== by) return no("Tap Approve first, then Confirm.");
      armed.delete(id);
      if (now - arm.at > d.cfg().breakGlassConfirmMs) return no("The Confirm came too late. Tap Approve again.");
    } else if (a.action === "confirm") {
      return no("This deploy is not break-glass; use Approve.");
    }
    const ok = ledger.transitionDeploy(id, ["proposed"], "approved", { approvedBy: by, approvedRef: a.ref, approvedAt: now }, now);
    if (!ok) return no(`Deploy #${id} was already handled.`);
    stateEvent(row, "proposed", "approved", { by, ref: a.ref });
    await editCard(id);
    const startWithinMs = d.cfg().startWithinMs;
    const deadline = startWithinMs === 0 ? t("deploy.card.noStartDeadline")
      : t("deploy.card.approvedStartBy", { minutes: Math.round(startWithinMs / 60_000) });
    return { ok: true, text: `${t("deploy.card.approved", { id })} ${deadline}` };
  }

  return {
    async propose(p, c) {
      try {
        return await doPropose(p, c);
      } catch (e) {
        const text = e instanceof Refuse ? e.message : "The deploy proposal failed inside the engine. Nothing was proposed.";
        event("deploy_refused", { project: p?.project, env: p?.env, reason: text, caller: c?.kind });
        return { ok: false, text };
      }
    },
    async answer(id, a) {
      try {
        const out = await doAnswer(id, a);
        arm();
        return out;
      } catch {
        return { ok: false, text: "The answer failed inside the engine. Nothing changed." };
      }
    },
    async tick() {
      await stepAll(d);
      arm();
    },
    async reconcileAtBoot() {
      await reconcileAtBoot(d);
      arm();
    },
    status(project, env) {
      const targets: DeployStatusView["targets"] = [];
      for (const t of project ? [project] : (d.projects?.() ?? [])) {
        for (const tg of d.registry.targets(t)) {
          if (env && tg.env !== env) continue;
          const h = ledger.hostRow(tg.host);
          const live = liveOf(tg.project, tg.env);
          const open = ledger.openDeploy(tg.project, tg.env);
          const active = ledger.activeDeploy(tg.project, tg.env);
          targets.push({
            project: tg.project, env: tg.env, host: tg.host, owner: tg.owner, hostFrozen: h?.frozen ?? false,
            ...(h?.reachable !== undefined ? { hostReachable: h.reachable } : {}),
            ...(live ? { live } : {}),
            ...(open ? { open: { id: open.id, state: open.state } } : {}),
            ...(active ? { active: { id: active.id, state: active.state } } : {}),
            recent: ledger.deploysFor(tg.project, tg.env, 5).map((r) => ({ id: r.id, state: r.state, sha: r.sha, at: r.createdAt })),
          });
        }
      }
      return { frozen: frozen(), targets };
    },
    freeze(on, by) {
      ledger.setMeta(FREEZE_META, { on, by, at: d.now() }, d.now());
      event("deploy_freeze", { on, by });
      return on ? "Deploys are frozen. No proposal or step starts until /deploy resume." : "Deploys are on again.";
    },
    adopt(project, env, by) {
      const no = (text: string) => ({ ok: false, text });
      const tg = d.registry.target(project, env);
      if (!tg || tg.owner !== "neo") return no(`${project}/${env} is not a Neo deploy target.`);
      const st = parseStatus(ledger.hostRow(tg.host)?.status);
      const sp = st?.projects[tg.project];
      const digests: Record<string, string> = {};
      for (const s of sp?.services ?? []) if (s.image && IMAGE_RE.test(s.image)) digests[s.name] = s.image;
      if (Object.keys(digests).length === 0) return no(`No running image digests are known for ${project}/${env}. Wait for a host check.`);
      if (ledger.activeDeploy(tg.project, tg.env)) return no(`A deploy of ${project}/${env} is running; adopt after it ends.`);
      const prev = liveOf(tg.project, tg.env);
      // The old sha belongs to the old images, so it is not kept: the adopted version has no known commit ("").
      ledger.setMeta(liveMetaKey(tg.project, tg.env), { sha: "", digests, at: d.now() }, d.now());
      event("deploy_adopted", { project, env, by, services: Object.keys(digests), digests, ...(prev?.sha ? { replacedSha: prev.sha } : {}) });
      return { ok: true, text: `The running images of ${project}/${env} are now the live version.` };
    },
    async idle() { while (background.size > 0) await Promise.all([...background]); },
  };

}
