/**
 * The adapter on `DispatchDeps.verify` (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.10, ADR-0085).
 *
 * It binds the pure pieces to the real world: the ledger (policies, verifications, claims, orders), the shared
 * command runner, the reviewer, the evidence store, the held-out suites and the security kit. Everything it
 * reads from config is read live at the call, so a config edit takes effect on the next verification.
 *
 * Fail closed: a missing producer, a git error or a spawn error never produces `pass` (verify.ts and
 * verify-producers.ts enforce that; this file only supplies the dependencies).
 */
import { ltrIsolate } from "./bidi";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { liveDrafts, reconcile } from "./attention";
import type { CauseRow } from "./cause";
import type { AttentionDraft, CauseRef, Ledger, NewCause } from "./ledger";
import type { NeoConfig } from "../config";
import { VERIFICATION_PRUNE_INTERVAL } from "./ledger";
import { heldByReserve, DEFAULT_WORK_CLASS, type Meter, type WorkClass } from "./budget";
import type { reviewChange, ReviewInput, ReviewResult, SecuritySignals } from "./review";
import type { runCommand } from "./run-command";
import type { runOrder } from "./session-runner";
import { assignVerdict, verdictLine, type Claim, type TodoVerdictEnd, type Verification } from "./verdict";
import { dispatchWorkKind } from "./todo-queue";
import { createVerifySlots, realVerifyGit, verify, type VerifyDeps, type VerifyInput, type VerifyOutcome } from "./verify";
import { DEFAULT_VERIFY_CFG, bugFor as cfgBugFor, verifyModeFor, type VerifyCfg, type VerifyMode } from "./verify-cfg";
import { freezePolicy, realPolicyGit, resolvePolicy, type Frozen, type PolicyStore, type ResolvedPolicy } from "./verify-policy";
import { makeProducers, type EvidenceStore, type HeldOutSuite } from "./verify-producers";

/** What `hub.verify` takes: a verification input plus the dispatch's work class (a background one is held by the reserve). */
export type HubVerifyInput = VerifyInput & { workClass?: WorkClass };

export interface VerifyHub {
  cfg(): VerifyCfg; // live
  modeFor(project: string): VerifyMode;
  freeze(projectFolder: string, sha: string, project: string): Frozen; // + reconciles policy_changed
  /** A replay (W4 T19): the policy body recorded under `hash`, with no read of the repository and no reconcile. */
  freezeHash(projectFolder: string, hash: string, project: string): Frozen;
  recordClaim(orderId: string, folder: string, claim: Claim, at: number): void; // event claim_recorded
  latestClaim(orderId: string): Claim | undefined;
  /** W2: the find-the-bug flow is on for the project (`verify.bug`, live). */
  bugFor(project: string): boolean;
  /** W2: record a cause (a new revision) and the event `cause_recorded`. */
  recordCause(c: NewCause): CauseRow;
  latestCause(ref: CauseRef): CauseRow | undefined;
  /** A suspected or supported cause exists for the brief (a lone no-defect row does not count). */
  causeOpen(ref: CauseRef): boolean;
  verify(i: HubVerifyInput): Promise<VerifyOutcome>;
  /** W5 §3.10: the revision check of a deploy: the project's checks (and migration / contract) on a clean detached
   *  checkout of `sha`, under the policy frozen at `sha`. No claim, no reviewer. The row's order id is `deploy:<id>`. */
  verifyRevision(i: { deployId: number; project: string; folder: string; sha: string; baseSha: string }): Promise<VerifyOutcome>;
  /** §7.4: verify an ended order's claim again at its folder's current HEAD (T24). */
  reverify(orderId: string, by: "operator" | "company"):
    Promise<{ ok: true; end: TodoVerdictEnd; text: string } | { ok: false; text: string }>;
  acceptancePrograms(projectFolder: string): string[] | undefined;
  heldOutRoots(): string[];
}

// ---------------------------------------------------------------------------------------------------------
// Policy store and the policy_changed item

/** The Ledger's policy rows as the `PolicyStore` the freeze reads and writes. */
export function ledgerPolicyStore(ledger: Ledger): PolicyStore {
  return {
    save: (folder, hash, policy, at) => ledger.savePolicy(folder, hash, policy, at),
    accepted(folder) {
      const r = ledger.acceptedPolicy(folder);
      return r ? { hash: r.hash, policy: r.body as ResolvedPolicy } : undefined;
    },
    byHash(folder, hash) {
      const r = ledger.policyByHash(folder, hash);
      return r ? (r.body as ResolvedPolicy) : undefined;
    },
    accept(folder, hash, by, at) {
      if (!ledger.policyByHash(folder, hash)) return false;
      ledger.acceptPolicy(folder, hash, by, at);
      return true;
    },
  };
}

const POLICY_KIND = "policy_changed";
/** Attention facts hold strings and numbers only: the policy diff lines join with this. */
const LINE_SEP = " · ";

/** The `policy_changed` draft a freeze result calls for (§3.3 table), or undefined for none. */
function policyDraft(f: Frozen, project: string, folder: string, accepted: string | undefined): AttentionDraft | undefined {
  const base = { project, folder, source: "verify" as const, kind: POLICY_KIND, key: folder, severity: "normal" as const };
  if (f.kind === "none") {
    if (f.why === "unaccepted") {
      return { ...base, title: "A verification policy waits for your accept", detail: f.detail, facts: { hash: f.resolvedHash ?? "", from: accepted ?? "", lines: "" } };
    }
    if (f.why === "invalid") {
      return { ...base, title: "The verification policy is invalid", detail: f.detail, facts: { hash: "", from: accepted ?? "", lines: "", error: f.detail } };
    }
    return undefined; // no_checks: nothing to accept
  }
  if (f.invalid !== undefined) {
    return { ...base, title: "The verification policy is invalid", detail: f.invalid, facts: { hash: "", from: f.hash, lines: "", error: f.invalid } };
  }
  if (f.drift) {
    return { ...base, title: "The verification policy changed", detail: f.drift.lines.join(LINE_SEP), facts: { hash: f.drift.hash, from: f.hash, lines: f.drift.lines.join(LINE_SEP) } };
  }
  return undefined; // frozen == resolved: the item resolves
}

/**
 * The freeze plus the `policy_changed` reconcile (one item per project folder, key = the folder). The
 * reconcile carries every other live `verify` item of the project (the per-todo items belong to the todo queue)
 * so it can never resolve them. Shared by the hub and `/verify policy`.
 */
export function freezeAndReconcile(
  d: { ledger: Ledger; cfg: VerifyCfg; now: number },
  projectFolder: string, sha: string, project: string,
): Frozen {
  const store = ledgerPolicyStore(d.ledger);
  const frozen = freezePolicy(projectFolder, sha, { git: realPolicyGit, store, cfg: d.cfg, now: d.now });
  const draft = policyDraft(frozen, project, projectFolder, store.accepted(projectFolder)?.hash);
  const kinds = new Set(d.ledger.attentionRows(project, "verify").map((r) => r.kind));
  const keep = liveDrafts(d.ledger, "verify", kinds, project).filter((x) => !(x.kind === POLICY_KIND && x.key === projectFolder));
  reconcile(d.ledger, "verify", project, [...keep, ...(draft ? [draft] : [])], d.now);
  return frozen;
}

/**
 * The freeze of a replay (W4 T19): the policy the recorded run was frozen with, read by its hash from
 * `verify_policies`. No git read, no accept check and no `policy_changed` item: the replay must run under the policy
 * of the recorded run, never a newer one. A missing body is `none` (fail closed: no verdict on a guess).
 */
export function freezeHash(d: { ledger: Pick<Ledger, "policyByHash"> }, projectFolder: string, hash: string): Frozen {
  const row = hash === "" ? undefined : d.ledger.policyByHash(projectFolder, hash);
  return row ? { kind: "frozen", hash: row.hash, policy: row.body as ResolvedPolicy } : { kind: "none", why: "invalid", detail: "recorded policy missing" };
}

// ---------------------------------------------------------------------------------------------------------
// Paths, evidence store, held-out suites, security signals

/** `~` expands to the home folder; a relative path resolves against Neo's folder. */
const absPath = (p: string, neoFolder: string): string => {
  const e = p.replace(/^~(?=\/|$)/, homedir());
  return isAbsolute(e) ? e : resolve(neoFolder, e);
};
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const safeName = (s: string): boolean => SAFE_NAME.test(s) && !s.includes("..");

/** `<evidenceDir>/<orderId>/<file>`, with the sha256 of the content. A name clash with other content gets a sha prefix. */
export function createEvidenceStore(dir: () => string): EvidenceStore {
  return {
    put(orderId, file) {
      if (!safeName(orderId)) return { error: `unsafe order id ${JSON.stringify(orderId)}` };
      try {
        const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
        const folder = join(dir(), orderId);
        mkdirSync(folder, { recursive: true });
        let to = join(folder, basename(file));
        if (existsSync(to) && createHash("sha256").update(readFileSync(to)).digest("hex") !== sha256) to = join(folder, `${sha256.slice(0, 8)}-${basename(file)}`);
        copyFileSync(file, to);
        return { ref: to, sha256 };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

/** The suite for a project: `<root>/<project>/run.json` `{ run: string[][], timeoutMs? }` and an optional `overlay/`. */
function readSuite(root: string, project: string): HeldOutSuite | undefined {
  if (!safeName(project)) return undefined;
  const file = join(root, project, "run.json");
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { run?: unknown; timeoutMs?: unknown } | null;
    const run = j?.run;
    if (!Array.isArray(run) || run.length === 0 || !run.every((a) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === "string" && x !== ""))) return undefined;
    const overlay = join(root, project, "overlay");
    return {
      run: run as string[][],
      ...(typeof j?.timeoutMs === "number" && j.timeoutMs > 0 ? { timeoutMs: j.timeoutMs } : {}),
      ...(existsSync(overlay) ? { overlayDir: overlay } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A sha stays left-to-right inside RTL text. */
const ltr = (s: string): string => ltrIsolate(s); // the one shared LTR isolate (bidi.ts)

const UNAVAILABLE: SecuritySignals = { available: false, incomplete: false, findings: [] };

/** `scanPath file <worktree> <files>` through `runCommand`, then the newest `write-*.json` report it left (§6.6). */
async function scanSignals(run: typeof runCommand, cfg: VerifyCfg, neoFolder: string, worktree: string, files: string[], now: number): Promise<SecuritySignals> {
  const sc = cfg.securitySignals;
  const r = await run([absPath(sc.scanPath, neoFolder), "file", worktree, ...files], { cwd: worktree, timeoutMs: sc.timeoutMs });
  // The kit exits non-zero on a blocking finding but still writes the report; only a run that never finished is unavailable.
  if (r.spawnError || r.timedOut) return UNAVAILABLE;
  const dir = join(worktree, ".security", "reports");
  let names: string[];
  try { names = readdirSync(dir).filter((n) => /^write-.*\.json$/.test(n)).sort().reverse(); } catch { return UNAVAILABLE; }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (statSync(p).mtimeMs < now - 1000) continue; // not from this scan
      const j = JSON.parse(readFileSync(p, "utf8")) as { incomplete?: unknown; findings?: unknown } | null;
      if (!j || !Array.isArray(j.findings)) return UNAVAILABLE;
      const findings = (j.findings as Array<Record<string, unknown>>).map((f) => ({
        severity: String(f.severity ?? "unknown"),
        ...(typeof f.file === "string" ? { file: f.file } : {}),
        ...(typeof f.line === "number" ? { line: f.line } : {}),
        text: String(f.message ?? f.rule ?? ""),
      }));
      const incomplete = j.incomplete === true || (Array.isArray(j.incomplete) && j.incomplete.length > 0);
      return { available: true, incomplete, findings };
    } catch {
      return UNAVAILABLE;
    }
  }
  return UNAVAILABLE;
}

/** Remove evidence-store folders not touched for `keepDays`. Best effort: a failure keeps the folder. */
function pruneStore(dir: string, keepDays: number, now: number): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  const cutoff = now - keepDays * 86_400_000;
  for (const n of names) {
    const p = join(dir, n);
    try { if (statSync(p).isDirectory() && statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true }); } catch { /* keep it */ }
  }
}

// ---------------------------------------------------------------------------------------------------------

export function createVerifyHub(d: {
  ledger: Ledger; cfg: () => NeoConfig; run: typeof runCommand; review: typeof reviewChange; runOrder: typeof runOrder;
  meter?: Meter; neoFolder: string; now: () => number;
}): VerifyHub {
  const live = (): VerifyCfg => d.cfg().verify ?? DEFAULT_VERIFY_CFG;
  const slot = createVerifySlots(live().maxConcurrent);
  const store = createEvidenceStore(() => absPath(live().evidenceDir, d.neoFolder));
  const heldRoot = (): string => absPath(live().heldOut.root, d.neoFolder);
  let records = 0;

  const hub: VerifyHub = {
    cfg: live,
    modeFor: (project) => verifyModeFor(live(), project),

    freeze: (folder, sha, project) => freezeAndReconcile({ ledger: d.ledger, cfg: live(), now: d.now() }, folder, sha, project),
    freezeHash: (folder, hash) => freezeHash({ ledger: d.ledger }, folder, hash),

    recordClaim(orderId, folder, claim, at) {
      d.ledger.recordEvent("claim_recorded", { orderId, folder, data: claim as unknown as Record<string, unknown>, at });
    },
    latestClaim: (orderId) => d.ledger.latestClaim(orderId),

    bugFor: (project) => cfgBugFor(live(), project),
    recordCause(c) {
      const row = d.ledger.recordCause(c, d.now());
      d.ledger.recordEvent("cause_recorded", {
        orderId: c.orderId, folder: c.folder,
        data: { causeId: row.id, revision: row.revision, kind: row.kind, project: c.project, ...(c.todoId !== undefined ? { todo: c.todoId } : {}) },
      });
      return row;
    },
    latestCause: (ref) => d.ledger.latestCause(ref),
    causeOpen: (ref) => d.ledger.hasSuspectedCause(ref),

    async verify(input) {
      const cfg = live();
      // W2: fill the bug flag and the cause when the caller did not. A project with the flow off reads no cause,
      // so its verification (and its reviewer prompt) is exactly the W1 one.
      const bug = input.bug ?? cfgBugFor(cfg, input.project);
      const cause = bug ? (input.cause ?? hub.latestCause({ ...(input.todoId !== undefined ? { todoId: input.todoId } : {}), orderId: input.orderId })) : undefined;
      const i: HubVerifyInput = { ...input, ...(input.bug === undefined && bug ? { bug } : {}), ...(cause ? { cause } : {}) };
      const workClass = i.workClass ?? DEFAULT_WORK_CLASS;
      const git = realVerifyGit(cfg);
      const review = async (ri: ReviewInput): Promise<ReviewResult> => {
        if (d.meter && heldByReserve(workClass, d.meter, d.now())) {
          return { called: false, deficiencies: [], costUsd: 0, error: "budget reserve" };
        }
        return d.review(ri, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, ...(i.signal ? { signal: i.signal } : {}) });
      };
      const deps: VerifyDeps = {
        cfg, run: d.run, git,
        policyAtHead: (folder, sha) => resolvePolicy(folder, sha, realPolicyGit, cfg),
        heldOutAvailable: (project) => readSuite(heldRoot(), project) !== undefined,
        producers: makeProducers({
          git, evidenceStore: store,
          heldOut: (project) => readSuite(heldRoot(), project),
          review,
          securityScan: (worktree, files) => scanSignals(d.run, cfg, d.neoFolder, worktree, files, d.now()),
        }),
        slot, now: d.now,
        record: (v, meta) => record(v, meta, cfg),
      };
      return verify(i, deps);
    },

    verifyRevision(i) {
      return hub.verify({
        orderId: `deploy:${i.deployId}`, project: i.project, folder: i.folder, repoFolder: i.folder,
        workKind: "chore", size: "standard", brief: "", baseSha: i.baseSha, endHead: i.sha, endClean: true,
        frozen: hub.freeze(i.folder, i.sha, i.project), acceptance: [], trigger: "revision", revision: true,
      });
    },

    async reverify(orderId, by) {
      const facts = d.ledger.orderFacts(orderId);
      const todo = facts.todoId !== undefined ? d.ledger.todoById(facts.todoId) : d.ledger.todoByOrder(orderId);
      if (!todo) return { ok: false, text: `order ${orderId} has no todo: nothing to re-verify` };
      // A code side lane's work lives on its own branch, not in the main checkout: HEAD here would verify
      // something else and could pass an unverified branch into its held merge. Refused, never guessed.
      if (todo.lane === "side" && todo.laneKind === "code") {
        return { ok: false, text: `#${todo.id} is a code side lane: its branch cannot be re-verified from the main checkout. Check the branch yourself, then accept or reject it.` };
      }
      // The outcome keeps the claim for good; the events table is pruned, so it is only the fallback.
      const claim = facts.claim ?? d.ledger.latestClaim(orderId);
      if (!claim || (claim.status !== "ready" && claim.status !== "no_change_needed")) {
        return { ok: false, text: `order ${orderId} has no success claim: nothing to verify` };
      }
      try {
        const cfg = live();
        const head = realVerifyGit(cfg).head(todo.folder);
        if (!head) return { ok: false, text: `cannot read HEAD of ${todo.folder}: not re-verified` };
        // The project's CURRENTLY accepted policy, resolved at the current HEAD (§7.4); the run's own freeze is not reused.
        const frozen = freezeAndReconcile({ ledger: d.ledger, cfg, now: d.now() }, todo.folder, head, todo.project);
        // W2: the order's own bug flag, frozen at its start as a `bug_flow` event; an order without one (it started
        // before the flow, or the event was pruned) re-verifies as W1 did. The live flag is never read here.
        const bug = d.ledger.listEvents({ kind: "bug_flow", orderId, limit: 1 }).length > 0;
        const v = await hub.verify({
          bug,
          orderId, todoId: todo.id, project: todo.project, folder: todo.folder, repoFolder: todo.folder,
          workKind: dispatchWorkKind(todo), size: todo.size, ...(todo.laneKind ? { laneKind: todo.laneKind } : {}),
          brief: todo.brief, claim, ...(facts.baseSha ? { baseSha: facts.baseSha } : {}),
          frozen, acceptance: todo.acceptance, trigger: "reverify", workClass: todo.workClass,
        });
        const a = assignVerdict({ end: { kind: "settled" }, claim, last: v, headNow: head });
        if (!a) return { ok: false, text: `no verdict for ${orderId}` };
        const end: TodoVerdictEnd = { verdict: a.verdict, reason: a.reason, claim: claim.status, ...(a.unavailable ? { unavailable: true as const } : {}), ...(v.id !== undefined ? { verificationId: v.id } : {}) };
        d.ledger.setOrderEnd(orderId, { verdict: a.verdict, verdictReason: a.reason, headSha: v.headSha, ...(v.id !== undefined ? { verificationId: v.id } : {}) });
        d.ledger.recordEvent("reverify", { orderId, folder: todo.folder, data: { todo: todo.id, by, verdict: a.verdict, result: v.result } });
        return { ok: true, end, text: `re-verified #${todo.id} at ${ltr(v.headSha.slice(0, 7))}: ${v.result}. ${verdictLine({ verdict: a.verdict, reason: a.reason, claim: claim.status }, "enforce")}` };
      } catch (e) {
        return { ok: false, text: `re-verify failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },

    acceptancePrograms: (folder) => ledgerPolicyStore(d.ledger).accepted(folder)?.policy.programs,

    heldOutRoots: () => [heldRoot(), join(heldRoot(), ".work")],
  };
  return hub;

  /** The ledger row, the engine passes in the todo, the `verification_end` event, and the store prune cadence. */
  function record(v: Verification, meta: { folder: string; project: string; todoId?: number }, cfg: VerifyCfg): number {
    const id = d.ledger.recordVerification({ ...v, folder: meta.folder, project: meta.project, ...(meta.todoId !== undefined ? { todoId: meta.todoId } : {}) });
    const passIds = (v as VerifyOutcome).acceptancePasses ?? [];
    if (meta.todoId !== undefined && passIds.length > 0) {
      const t = d.ledger.todoById(meta.todoId);
      if (t) {
        const passes = { ...t.passes };
        for (const pid of passIds) passes[pid] = { by: "engine", at: d.now(), verificationId: id };
        d.ledger.updateTodo(t.id, { passes });
      }
    }
    // W2 §3.10: a pass whose evidence holds the cause and a passing reproduction supports that cause.
    if (v.result === "pass" && v.evidence.some((e) => e.kind === "reproduction" && e.name === "reproduced" && e.ok)) {
      const ref = v.evidence.find((e) => e.kind === "cause" && e.ok && e.ref !== undefined && /^cause:\d+$/.test(e.ref))?.ref;
      const causeId = ref ? Number(ref.slice("cause:".length)) : undefined;
      if (causeId !== undefined && d.ledger.markCauseSupported(causeId, id, d.now())) {
        d.ledger.recordEvent("cause_supported", { orderId: v.orderId, folder: meta.folder, data: { causeId, verificationId: id, project: meta.project } });
      }
    }
    d.ledger.recordEvent("verification_end", {
      orderId: v.orderId, folder: meta.folder,
      data: { id, project: meta.project, result: v.result, reason: v.reason, trigger: v.trigger, headSha: v.headSha, ...(meta.todoId !== undefined ? { todo: meta.todoId } : {}) },
    });
    if (++records % VERIFICATION_PRUNE_INTERVAL === 0) pruneStore(absPath(cfg.evidenceDir, d.neoFolder), cfg.excerptKeepDays, d.now());
    return id;
  }
}
