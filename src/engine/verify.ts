/**
 * One verification at one revision (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.7 and §6.2, ADR-0085).
 *
 * `verify` checks out the run's HEAD in a detached worktree, writes the FROZEN policy files over it, runs the
 * frozen setup and check commands through `runCommand`, and returns a `Verification`. It never throws: an
 * engine-side failure (git, worktree, spawn) is the result `unavailable`, never `pass`. It always removes the
 * worktree it made and always releases its slot.
 *
 * Seams for T15: the evidence producers for acceptance, held-out, captures, migration, contract and review are
 * passed as `deps.producers`. A required kind with no producer is `blocked` "evidence producer missing: <kind>"
 * (fail closed). A producer runs engine commands through `ctx.exec`, which applies the same cwd, env, timeout,
 * output cap, time budget and abort signal as a check.
 */
import { realVerifyFiles, type VerifyFiles } from "./verify-files";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { acceptanceDigest, type AcceptanceItem } from "./acceptance";
import type { CauseRow } from "./cause";
import { git, isAncestor, uncommittedFrom } from "./git-read";
import { createDetachedWorktree, gitWrite, removeWorktree } from "./lane-worktree";
import type { LaneKind } from "./lanes";
import type { OrderSize } from "./order-size";
import { runCommandBaseEnv, type runCommand } from "./run-command";
import type { Claim, Evidence, EvidenceKind, LintFinding, RequiredKind, ReviewFindingOut, Verification, VerificationResult, VerificationTrigger, WorkKind } from "./verdict";
import type { TrailerSet } from "./trailers";
import { lintDiff, parseDiff } from "./diff-lint";
import type { ContractCtx, ContractText } from "./contracts";
import type { Environment } from "./deploy-types";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { policyDiff, realPolicyGit, type Frozen, type PolicyRead, type ResolvedCommand, type ResolvedPolicy } from "./verify-policy";
import { matchesAny, requiredEvidence } from "./verify-profile";

export interface VerifyInput {
  orderId: string; todoId?: number; project: string;
  folder: string; // the run's folder (main checkout or a code lane's worktree)
  policyFolder?: string; // canonical accepted-policy, record and slot identity
  repoFolder: string; // the project's main checkout (policy key, worktree add)
  workKind: WorkKind; size: OrderSize; laneKind?: LaneKind; brief: string;
  claim?: Claim; baseSha?: string; frozen: Frozen; acceptance: AcceptanceItem[];
  trigger: VerificationTrigger;
  evidenceInbox?: string; // <folder>/.neo/evidence/<run>
  signal?: AbortSignal;
  /** The run's own changed/new paths since its start (dispatch's fact). Only dirty paths in it block as
   *  "uncommitted changes". Undefined (a re-verify) → dirty paths do not block: the committed HEAD is verified
   *  in a clean worktree. Paths are repo-relative or relative to `folder`. */
  ownPaths?: string[];
  /** Observe: the HEAD read at the run's end. When given, THIS head is verified; the live folder's HEAD is never re-read. */
  endHead?: string;
  /** Observe: was the tree free of own uncommitted changes at the run's end? When given, dirty files are never re-read. */
  endClean?: boolean;
  /** W2: the find-the-bug flow is on for the project (`verify.bug`); a declared `bug` order then needs `reproduction`. */
  bug?: boolean;
  /** W2: the latest cause record of the brief; the reproduction and the reviewer read it. */
  cause?: CauseRow;
  /** W7 §8.5: the trailer mode is `require`; the set the run's commits must carry (frozen at dispatch start). Its presence
   *  makes `trailers` required evidence. */
  trailers?: TrailerSet;
  /** W7 §8.5: the run's trailer check, fed by dispatch (the same `checkTrailers` run as the trailer finish).
   *  Absent while `trailers` is set means git could not say: the producer is `unavailable`, never a pass. */
  trailerCheck?: TrailerCheck;
  /** W5 §3.10: a deploy's revision check: only checks, migration and contract; the migration group needs no claim. */
  revision?: true;
  /** W6 §7.3: the contract context the hub built (placeholders, baselines, consumer contracts). Absent: sided checks are unavailable. */
  contract?: ContractCtx;
  /** W6 §7.7: a change-set leg's order: `contract` evidence is required on top of the work kind's. */
  leg?: true;
  /** ADR-0115 1.7 the done contract: `required` = the rule is on for this order (size at or above `acceptance.minSize`);
   *  `agreed` = required items agreed before the first code edit (`agreedRequired`, late ones only with `lateCounts`). */
  doneContract?: { required: boolean; agreed: number; noTodo?: true };
  /** ADR-0115 1.8: the project's resolved tester switch; absent = `verify.tester.enabled`. */
  tester?: boolean;
  /** W6 §7.6: a compatibility cell: only `contract` is required, only consumer-side checks for the cell's API run, after the frozen setup. */
  cell?: CellInput;
}

/** One compatibility cell: the consumer at a commit, against one contract of one API in one environment. */
export interface CellInput { consumer: string; folder: string; sha: string; api: string; env: Environment; contract: ContractText }

/** The result of `checkTrailers` over the run's own, unpushed, non-merge commits. */
export interface TrailerCheck { ok: string[]; carried: string[]; missing: string[] }

export type Awaitable<T> = T | Promise<T>;

export type VerificationTreeMetadata = { readonly purpose: 'verification-public'; readonly reviewedOrderId: string } | { readonly purpose: 'reproduction' | 'held-out' };
export interface VerifyGit {
  head(folder: string): Awaitable<string | undefined>;
  /** Uncommitted paths minus `verify.scratchGlobs`; undefined when git cannot say. */
  dirtyOwn(folder: string): Awaitable<string[] | undefined>;
  /** `base...head` at `-U0` (lint); with `full` a `base head` diff with full context, for `git apply`. */
  diff(folder: string, base: string, head: string, pathspec?: string[], full?: boolean): Awaitable<string | undefined>;
  isAncestor(folder: string, a: string, b: string): Awaitable<boolean>;
  /** `git show <sha>:<path>`; undefined when absent. */
  show(folder: string, sha: string, path: string): Awaitable<string | undefined>;
  /** A detached worktree of `repoFolder` at `sha` under `root`, named from `key`. */
  worktreeAdd(repoFolder: string, sha: string, root: string, key: string, metadata?: VerificationTreeMetadata): Awaitable<{ path: string } | { error: string }>;
  /** `--force` removal; true when it is gone. */
  worktreeRemove(repoFolder: string, path: string): Awaitable<boolean>;
  /** `git apply --binary` of `patch` in `worktree`. */
  apply(worktree: string, patch: string): Awaitable<boolean>;
}

/** What an evidence producer sees. `exec` runs one engine command in the worktree like a check. */
export interface ProducerCtx {
  input: VerifyInput; cfg: VerifyCfg;
  head: string; baseSha: string; worktree?: string;
  policy?: ResolvedPolicy; touched: string[]; diff: string; findings: LintFinding[];
  /** Everything collected so far (the reviewer reads it). */
  evidence: readonly Evidence[];
  /** In-memory digest of complete probe and command results. Only supplied to the final review. */
  reviewFacts?: string;
  /** `cwd` defaults to the verification worktree (a held-out run passes its own). */
  exec(kind: EvidenceKind, name: string, argv: string[], timeoutMs?: number, cwd?: string): Promise<Evidence>;
  /** `exec` returning the kept output (stdout + stderr) too. */
  execOut(kind: EvidenceKind, name: string, argv: string[], timeoutMs?: number, cwd?: string): Promise<{ ev: Evidence; output: string }>;
  /** A detached worktree at `sha` with the frozen policy files written over it and the frozen setup run there.
   *  `verify` removes it at the end if the producer did not (`release`). */
  prepare(sha: string, key: string): Promise<{ ok: true; path: string; evidence: Evidence[] } | { ok: false; reason: string; evidence: Evidence[] }>;
  /** Register producer-created scratch immediately after creation, before the next await. */
  registerWorktree(path: string): void;
  /** Force-remove a registered scratch tree; only positive removal unregisters it. */
  release(path: string): Awaitable<void>;
}
export interface ProducerOut {
  evidence: Evidence[];
  /** Missing evidence: the result is `blocked` with this reason. */
  blocked?: string;
  /** An engine-side failure: the result is `unavailable` with this reason. */
  unavailable?: string;
  tokens?: Verification["tokens"];
  /** Acceptance item ids whose auto check passed (the caller writes the engine passes). */
  acceptancePasses?: string[];
  /** Run by verify() only after an OVERALL pass (e.g. delete the capture inbox). */
  cleanup?: () => Awaitable<void>;
  /** ADR-0115 1.9a: the review's structured findings (carried to the result; the hub stores them). */
  reviewFindings?: ReviewFindingOut[];
}
export type EvidenceProducer = (ctx: ProducerCtx) => Promise<ProducerOut>;
export type ProducerKind = Exclude<RequiredKind, "checks">;

export interface VerifyDeps {
  files?: VerifyFiles;
  cfg: VerifyCfg;
  /** Solo replays deterministic and held-out checks, even when a whole verdict was cached. */
  freshEvidence?: boolean;
  run: typeof runCommand;
  git: VerifyGit;
  policyAtHead: (folder: string, sha: string) => Awaitable<PolicyRead>; // for drift lint
  /** A held-out suite exists for the project (profile step 4). */
  heldOutAvailable?: (project: string) => boolean;
  producers?: Partial<Record<ProducerKind, EvidenceProducer>>;
  record: (v: Verification, meta: { folder: string; project: string; todoId?: number }) => number;
  /** The host-wide and per-repository semaphore (`createVerifySlots`). */
  slot: (repoFolder: string) => Promise<() => void>;
  now: () => number;
  onStep?: (label: string) => void; // "verifying: test (2/3)"
}

// ---------------------------------------------------------------------------------------------------------
// Slots

class Gate {
  private free: number;
  private readonly waiters: Array<() => void> = [];
  constructor(max: number) { this.free = Math.max(1, Math.floor(max)); }
  async take(): Promise<() => void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.waiters.push(r));
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    };
  }
}

/** The host semaphore (`max` verifications at once) plus one slot per repository key. FIFO; a release is idempotent. */
export function createVerifySlots(max: number): (repoFolder: string) => Promise<() => void> {
  const host = new Gate(max);
  const repos = new Map<string, Gate>();
  return async (repoFolder) => {
    const key = resolve(repoFolder);
    let g = repos.get(key);
    if (!g) { g = new Gate(1); repos.set(key, g); }
    const releaseRepo = await g.take();
    let releaseHost: () => void;
    try { releaseHost = await host.take(); } catch (e) { releaseRepo(); throw e; }
    return () => { releaseHost(); releaseRepo(); };
  };
}

// ---------------------------------------------------------------------------------------------------------
// Real git

const REV_RE = /^[0-9a-f]{7,64}$/;
/** A bounded git read (limits from `verify.gitTimeoutMs` / `verify.gitMaxBytes`). */
function gitBig(cfg: Pick<VerifyCfg, "gitTimeoutMs" | "gitMaxBytes">, folder: string, args: string[], input?: string): string | undefined {
  try {
    const r = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", timeout: cfg.gitTimeoutMs, maxBuffer: cfg.gitMaxBytes, input, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
    return r.status === 0 ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}

export function realVerifyGit(cfg: VerifyCfg) {
  return {
    head: (folder) => git(folder, ["rev-parse", "HEAD"])?.trim() || undefined,
    dirtyOwn(folder) {
      const status = git(folder, ["status", "--porcelain", "--untracked-files=all"]);
      const prefix = git(folder, ["rev-parse", "--show-prefix"]);
      if (status === undefined || prefix === undefined) return undefined;
      const p = prefix.trim();
      return uncommittedFrom(status, p).filter((path) => !matchesAny(path.slice(p.length), cfg.scratchGlobs));
    },
    diff(folder, base, head, pathspec, full) {
      if (!REV_RE.test(base) || !REV_RE.test(head)) return undefined;
      const range = full ? [base, head] : [`${base}...${head}`];
      return gitBig(cfg, folder, ["diff", "--no-color", ...(full ? [] : ["-U0"]), "--binary", ...range, ...(pathspec?.length ? ["--", ...pathspec] : [])]);
    },
    isAncestor: (folder, a, b) => isAncestor(folder, a, b),
    show: (folder, sha, path) => realPolicyGit.show(folder, sha, path),
    worktreeAdd: (repo, sha, root, key) => createDetachedWorktree(repo, sha, root, key, gitWrite),
    worktreeRemove: (repo, path) => removeWorktree(repo, path, { force: true }, gitWrite),
    apply: (worktree, patch) => gitBig(cfg, worktree, ["apply", "--binary", "-"], patch) !== undefined,
  } satisfies VerifyGit;
}

// ---------------------------------------------------------------------------------------------------------
// Small helpers

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const MARK = "[…]";

/** `stdout + stderr` within `max` chars: head 1/4 + tail 3/4 of the kept output. */
export function excerptOf(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= MARK.length + 1) return text.slice(-Math.max(0, max));
  const head = Math.floor((max - MARK.length) / 4);
  const tail = max - MARK.length - head;
  return `${text.slice(0, head)}${MARK}${text.slice(text.length - tail)}`;
}

let seq = 0;
/** A path-safe worktree key from an order id (order ids may hold characters unsafe in a path), unique per call. */
function worktreeKey(orderId: string): string {
  const safe = orderId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40) || "x";
  seq += 1;
  return `${safe}-${Date.now().toString(36)}${seq.toString(36)}`;
}

function listPaths(paths: string[], max = 5): string {
  return paths.length > max ? `${paths.slice(0, max).join(", ")} (+${paths.length - max})` : paths.join(", ");
}

function scriptsOf(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  try {
    const j: unknown = JSON.parse(text);
    const s = (j as { scripts?: unknown } | null)?.scripts;
    return s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Policy changes between the frozen policy and the revision (policyDiff lines, plus the package.json scripts a command uses). */
async function policyChangesOf(i: VerifyInput, d: VerifyDeps, frozen: ResolvedPolicy | undefined, base: string, head: string): Promise<string[]> {
  if (!frozen) return [];
  const out: string[] = [];
  const at = await d.policyAtHead(i.folder, head);
  if (at.kind === "ok") out.push(...policyDiff(frozen, at.policy));
  else if (at.kind === "none") out.push("file .neo/checks.json removed");
  else out.push(`file .neo/checks.json invalid: ${at.error}`);
  const aliases = new Set<string>();
  for (const c of [...frozen.setup, ...frozen.checks, ...frozen.groups.migration, ...frozen.groups.contract]) if (c.alias) aliases.add(c.alias);
  if (aliases.size > 0) {
    const before = scriptsOf(await d.git.show(i.folder, base, "package.json"));
    const after = scriptsOf(await d.git.show(i.folder, head, "package.json"));
    for (const a of [...aliases].sort()) if (before[a] !== after[a]) out.push(`package.json scripts.${a}`);
  }
  return out;
}

/** One finding per policy file: three edits of the same file are one thing to look at. */
function collapsePolicyFindings(f: LintFinding[]): LintFinding[] {
  const byFile = new Map<string, LintFinding>();
  const out: LintFinding[] = [];
  for (const x of f) {
    if (x.rule !== "policy_changed") { out.push(x); continue; }
    const prev = byFile.get(x.file);
    if (prev) prev.detail = `${prev.detail}; ${x.detail}`;
    else { const n = { ...x }; byFile.set(x.file, n); out.push(n); }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Cache (§6.2 step 5)

const CACHE_MAX = 200;
let caches = new WeakMap<VerifyDeps["slot"], Map<string, Verification>>();
export function clearVerifyCache(): void { caches = new WeakMap(); }

function verificationCache(i: VerifyInput, d: VerifyDeps, s: State): Map<string, Verification> | undefined {
  // These producers read evidence outside the pinned revision. Always validate their current snapshots,
  // even when an inbox was recreated at the same path or a private suite changed behind the checkout.
  if (d.freshEvidence || i.trigger === "reverify" || i.trigger === "compat" || s.probed ||
      (i.frozen.kind === "frozen" && i.frozen.policy.envProbe.length > 0) ||
      s.required.some(kind => kind === "captures" || kind === "browse" || kind === "tester" || kind === "heldout")) return;
  let cache = caches.get(d.slot);
  if (!cache) { cache = new Map(); caches.set(d.slot, cache); }
  return cache;
}

// ---------------------------------------------------------------------------------------------------------
// verify

type Outcome = { result: VerificationResult; reason: string; cacheable?: true; tokens?: Verification["tokens"]; passes?: string[]; reviewFindings?: ReviewFindingOut[] };

interface State {
  head?: string; required: RequiredKind[]; evidence: Evidence[]; findings: LintFinding[];
  policyHash?: string; envId: string; probed?: true; wt?: string; cached?: Verification;
  /** Extra worktrees made by `prepare`; removed in `verify`'s finally if still there. */
  extraWts: Set<string>;
  /** The claim and order-specific verification settings. */
  inputSig: string; acceptanceDigest?: string; cleanups: Array<() => Awaitable<void>>;
}

// ADR-0121: the kinds beyond code run their own checks after the code ones (each one fails closed when its producer is missing).
const PRODUCER_ORDER: ProducerKind[] = ["acceptance", "heldout", "captures", "migration", "contract", "trailers", "rerun", "browse", "render", "research"];
const NEEDS_POLICY: RequiredKind[] = ["checks", "migration", "contract", "acceptance", "heldout", "reproduction", "tester"];
/** ADR-0115 decision 4: the contract rule's reason (not worker-fixable in the same run: no follow-up). */
export const NO_CONTRACT_REASON = "no acceptance items agreed before the first code edit";
/** ADR-0115 spec §8: the contract rule is on but the order has no todo to hold items. */
export const NO_TODO_REASON = "no todo to hold acceptance items";

/** A verification plus the acceptance items it proved (§6.2 step 8). The ids are on the row's evidence too. */
export type VerifyOutcome = Verification & { acceptancePasses?: string[] };

export async function verify(i: VerifyInput, d: VerifyDeps): Promise<VerifyOutcome> {
  const startedAt = d.now();
  const s: State = { required: [], evidence: [], findings: [], envId: baseEnvId(), inputSig: "", cleanups: [], extraWts: new Set() };
  let out: Outcome = { result: "unavailable", reason: "verification did not complete" };
  let release: (() => void) | undefined;
  try {
    i = { ...i, acceptance: structuredClone(i.acceptance) };
    s.acceptanceDigest = acceptanceDigest(i.acceptance);
    s.inputSig = inputSigOf(i);
    d.onStep?.("verifying: waiting for a slot");
    release = await d.slot(i.policyFolder ?? i.repoFolder);
    out = await core(i, d, s);
  } catch (e) {
    out = { result: "unavailable", reason: `internal error: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    if (s.wt) {
      try { if (!await d.git.worktreeRemove(i.repoFolder, s.wt)) throw new Error("worktree removal refused"); } catch (e) { out = { result: "unavailable", reason: `verification cleanup failed: ${String(e)}` }; s.cached = undefined; }
    }
    for (const w of s.extraWts) {
      try { if (!await d.git.worktreeRemove(i.repoFolder, w)) throw new Error("worktree removal refused"); } catch (e) { out = { result: "unavailable", reason: `verification cleanup failed: ${String(e)}` }; s.cached = undefined; }
    }
    if (out.result === "pass") for (const c of s.cleanups) { try { await c(); } catch (e) { out = { result: "unavailable", reason: `verification cleanup failed: ${String(e)}` }; } }
    release?.();
  }
  if (s.cached) return s.cached;
  const v: VerifyOutcome = {
    orderId: i.orderId, trigger: i.trigger, workKind: i.workKind, required: s.required,
    result: out.result, reason: out.reason, evidence: s.evidence, findings: s.findings,
    headSha: s.head ?? "", ...(i.baseSha ? { baseSha: i.baseSha } : {}),
    ...(s.policyHash ? { policyHash: s.policyHash } : {}), envId: s.envId,
    ...(s.acceptanceDigest ? { acceptanceDigest: s.acceptanceDigest } : {}),
    ...(out.tokens ? { tokens: out.tokens } : {}),
    ...(out.passes?.length ? { acceptancePasses: out.passes } : {}),
    ...(out.reviewFindings?.length ? { reviewFindings: out.reviewFindings } : {}),
    startedAt, endedAt: d.now(),
  };
  try {
    v.id = d.record(v, { folder: i.policyFolder ?? i.folder, project: i.project, ...(i.todoId !== undefined ? { todoId: i.todoId } : {}) });
  } catch { /* the result stands without a row id */ }
  if (v.id !== undefined && out.cacheable && out.result !== "blocked") {
    const cache = verificationCache(i, d, s);
    if (cache) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey(i, s), v);
    }
  }
  return v;
}

/** The env id without probe output: host, platform, arch, Bun version (16 hex). */
function baseEnvId(): string {
  return sha256([hostname(), process.platform, process.arch, Bun.version].join("\0")).slice(0, 16);
}
const cacheKey = (i: VerifyInput, s: State): string =>
  JSON.stringify([i.orderId, i.todoId, i.project, i.folder, i.repoFolder, i.policyFolder ?? i.folder,
    i.baseSha, s.head, i.size, i.workKind, i.laneKind, i.trigger, s.policyHash, s.envId, s.required, s.acceptanceDigest, s.inputSig]);

/** Hash of the claim and order-specific verification settings. */
function inputSigOf(i: VerifyInput): string {
  // W2: the bug flag and the cause (id and revision) join the signature only when set, so W1 inputs hash as before.
  const bug = i.bug === true ? "\0bug" : "";
  const cause = i.cause ? `\0cause:${i.cause.id}:${i.cause.revision}` : "";
  // W7: the trailer check joins the signature only when asked for (the commits can be amended with the head unchanged by a pass).
  const trailers = i.trailers ? `\0trailers:${i.trailerCheck ? i.trailerCheck.missing.join(",") : "?"}` : "";
  // W5: a revision check has a different evidence set, so it never shares a cached verdict with a normal one.
  const revision = i.revision ? "\0revision" : "";
  // W6: a leg needs more evidence; its contract context decides sided checks (env, base and contract hashes).
  const leg = i.leg ? "\0leg" : "";
  const contract = i.contract ? `\0contract:${sha256(JSON.stringify(i.contract))}` : "";
  // ADR-0115: the done contract and the tester switch join only when set (items added late can change the count).
  const done = i.doneContract ? `\0done:${i.doneContract.required ? 1 : 0}:${i.doneContract.agreed}${i.doneContract.noTodo ? ":notodo" : ""}` : "";
  const tester = i.tester !== undefined ? `\0tester:${i.tester ? 1 : 0}` : "";
  return sha256(JSON.stringify(i.claim ?? null) + "\0" + bug + cause + trailers + revision + leg + contract + done + tester).slice(0, 24);
}

async function core(i: VerifyInput, d: VerifyDeps, s: State): Promise<Outcome> {
  const { cfg } = d;
  const unavailable = (reason: string): Outcome => ({ result: "unavailable", reason });
  const blocked = (reason: string): Outcome => ({ result: "blocked", reason });

  // 2. HEAD and the tree.
  // Observe pins the end state (`endHead`, `endClean`): the live folder is not read again.
  const head = i.endHead ?? await d.git.head(i.folder);
  if (!head) return unavailable(`cannot read HEAD of ${i.folder}`);
  s.head = head;
  if (i.endClean === false) return blocked("uncommitted changes at the end of the run");
  if (i.endClean === undefined && i.ownPaths) {
    const dirty = await d.git.dirtyOwn(i.folder);
    if (dirty === undefined) return unavailable("cannot read the working tree state");
    const own = i.ownPaths;
    const mine = dirty.filter((p) => own.some((o) => p === o || p.endsWith(`/${o}`) || o.endsWith(`/${p}`)));
    if (mine.length > 0) return blocked(`uncommitted changes: ${listPaths(mine)}`);
  }

  // 3. Diff, profile, lint.
  const base = i.baseSha;
  if (!base) return unavailable("no base commit to compare with");
  const diff = await d.git.diff(i.folder, base, head);
  if (diff === undefined) return unavailable(`cannot read the diff ${base.slice(0, 7)}...${head.slice(0, 7)}`);
  const historyRewritten = !await d.git.isAncestor(i.folder, base, head);
  const touched = [...new Set(parseDiff(diff).flatMap((f) => [f.newPath, f.oldPath]).filter((p) => p !== "" && p !== "/dev/null"))].sort();
  const policy = i.frozen.kind === "frozen" ? i.frozen.policy : undefined;
  s.policyHash = i.frozen.kind === "frozen" ? i.frozen.hash : undefined;
  s.required = requiredEvidence({
    workKind: i.workKind, size: i.size, claim: i.claim?.status ?? "ready", ...(i.laneKind ? { laneKind: i.laneKind } : {}),
    touched, ...(policy ? { policy } : {}), heldOutAvailable: d.heldOutAvailable?.(i.project) ?? false,
    autoItems: i.acceptance.filter((a) => a.kind === "required-auto").length, cfg,
    ...(i.acceptance.some((a) => a.kind === "required-tester") ? { testerItems: i.acceptance.filter((a) => a.kind === "required-tester").length } : {}),
    ...(i.tester !== undefined ? { tester: i.tester } : {}),
    ...(i.bug !== undefined ? { bug: i.bug } : {}),
    ...(i.trailers ? { trailers: true } : {}),
    ...(i.revision ? { revision: true } : {}),
    ...(i.leg ? { leg: true } : {}),
    ...(i.cell ? { cell: true } : {}),
  });
  s.findings = collapsePolicyFindings(lintDiff({
    diff,
    testGlobs: policy?.paths.tests ?? [],
    docGlobs: policy && policy.paths.docs.length > 0 ? policy.paths.docs : cfg.pathKinds.docs,
    policyChanges: await policyChangesOf(i, d, policy, base, head),
    historyRewritten,
  }));
  if (s.required.length === 0) return { result: "pass", reason: "no change to verify" };
  // ADR-0115 decision 4: a success claim with the contract rule on needs an agreed item. Before any worktree.
  const success = i.claim?.status === "ready" || i.claim?.status === "no_change_needed";
  if (i.doneContract?.required && success && i.doneContract.noTodo) return { result: "blocked", reason: NO_TODO_REASON, cacheable: true };
  if (i.doneContract?.required && success && i.doneContract.agreed <= 0) return { result: "blocked", reason: NO_CONTRACT_REASON, cacheable: true };

  // 4. The policy.
  if (s.required.some((k) => NEEDS_POLICY.includes(k))) {
    if (i.frozen.kind === "none") {
      const f = i.frozen;
      if (f.why === "no_checks") return blocked("no checks declared");
      if (f.why === "unaccepted") return blocked(`policy not accepted: ${f.detail} — accept it from the attention item`);
      return blocked(`policy invalid: ${f.detail}`);
    }
    if (s.required.includes("checks") && i.frozen.policy.checks.length === 0) return blocked("no checks declared");
  }

  // 5. Cache within the verifier owner.
  const hit = verificationCache(i, d, s)?.get(cacheKey(i, s));
  if (hit && hit.result !== "unavailable") { s.cached = hit; return { result: hit.result, reason: hit.reason }; }

  // 6. Worktree, frozen files, env id.
  const needsWt = s.required.some((k) => k !== "captures");
  let wt: string | undefined;
  if (needsWt) {
    const made = await d.git.worktreeAdd(i.repoFolder, head, cfg.worktreeRoot, worktreeKey(i.orderId), {purpose: 'verification-public', reviewedOrderId: i.orderId});
    if ("error" in made) return unavailable(`cannot make the verification worktree: ${made.error}`);
    wt = made.path;
    s.wt = wt;
    if (policy) {
      const restored = await (d.files ?? realVerifyFiles).restoreFrozenFiles(wt, policy, cfg.policyFiles);
      if (typeof restored === "string") return unavailable(restored);
      if (restored.length > 0) s.evidence.push({ kind: "setup", name: "frozen-files", source: "engine", ok: true, note: `frozen policy files written over the worktree: ${restored.join(", ")}` });
    }
  }
  const envIn = (dir: string | undefined) => ({ ...cfg.env, PATH: `${dir ? join(dir, "node_modules", ".bin") : "node_modules/.bin"}:${runCommandBaseEnv().PATH ?? ""}` });
  const env = envIn(wt);
  const t0 = d.now();
  // Hash both streams before excerpting. Never persist these fingerprints or give private results to the reviewer.
  let facts = d.freshEvidence && cfg.review.reuseInSolo && s.required.includes("review") && wt && policy?.envProbe.length
    ? createHash("sha256").update(s.envId) : undefined;

  const execOut: ProducerCtx["execOut"] = async (kind, name, argv, timeoutMs, cwd) => {
    const ev: Evidence = { kind, name, source: "engine", ok: false, cmd: argv };
    const dir = cwd ?? wt;
    if (!dir) return { ev: { ...ev, exit: null, note: "unavailable: no worktree" }, output: "" };
    if (i.signal?.aborted) return { ev: { ...ev, exit: null, note: "unavailable: aborted" }, output: "" };
    if (kind !== "setup" && cfg.totalTimeoutMs > 0 && d.now() - t0 > cfg.totalTimeoutMs) return { ev: { ...ev, exit: null, note: BUDGET_NOTE }, output: "" };
    const r = await d.run(argv, { cwd: dir, timeoutMs: timeoutMs ?? cfg.checkTimeoutMs, maxOutputChars: cfg.maxOutputChars, env: cwd ? envIn(cwd) : env, ...(i.signal ? { signal: i.signal } : {}) });
    if (r.exit !== 0 || r.spawnError || r.timedOut || r.truncated) facts = undefined;
    facts?.update(JSON.stringify([kind, name, argv, r.stdout, r.stderr]));
    const text = r.stdout + (r.stderr ? (r.stdout ? "\n" : "") + r.stderr : "");
    const done: Evidence = {
      ...ev, ok: r.exit === 0 && !r.timedOut && !r.spawnError, exit: r.exit, durationMs: r.durationMs,
      ...(r.timedOut ? { timedOut: true } : {}), ...(r.truncated ? { truncated: true } : {}),
      excerpt: excerptOf(text, cfg.excerptChars),
    };
    if (r.spawnError) done.note = `unavailable: spawn error: ${r.spawnError}`;
    else if (i.signal?.aborted && r.exit === null && !r.timedOut) done.note = "unavailable: aborted";
    return { ev: done, output: text };
  };
  const exec: ProducerCtx["exec"] = async (kind, name, argv, timeoutMs, cwd) => (await execOut(kind, name, argv, timeoutMs, cwd)).ev;

  const registerWorktree: ProducerCtx["registerWorktree"] = (path) => { s.extraWts.add(path); };
  const release: ProducerCtx["release"] = async (path) => {
    if (await d.git.worktreeRemove(i.repoFolder, path)) s.extraWts.delete(path);
  };
  const prepare: ProducerCtx["prepare"] = async (sha, key) => {
    const evidence: Evidence[] = [];
    const made = await d.git.worktreeAdd(i.repoFolder, sha, cfg.worktreeRoot, key, {purpose: 'reproduction'});
    if ("error" in made) return { ok: false, reason: `cannot make the worktree: ${made.error}`, evidence };
    const path = made.path;
    registerWorktree(path);
    const fail = async (reason: string): Promise<{ ok: false; reason: string; evidence: Evidence[] }> => {
      await release(path);
      return { ok: false, reason, evidence };
    };
    if (policy) {
      const restored = await (d.files ?? realVerifyFiles).restoreFrozenFiles(path, policy, cfg.policyFiles);
      if (typeof restored === "string") return fail(restored);
      if (restored.length > 0) evidence.push({ kind: "setup", name: "frozen-files", source: "engine", ok: true, note: `frozen policy files written over the worktree: ${restored.join(", ")}` });
      for (const c of policy.setup) {
        d.onStep?.(`verifying: setup ${c.name}`);
        const { ev } = await execOut("setup", c.name, c.argv, c.timeoutMs, path);
        evidence.push(ev);
        if (!ev.ok) return fail(`setup ${c.name} failed${ev.note ? `: ${ev.note}` : ""}`);
      }
    }
    return { ok: true, path, evidence };
  };

  if (wt && policy && policy.envProbe.length > 0) {
    s.probed = true;
    const parts: string[] = [];
    for (const argv of policy.envProbe) {
      const r = await d.run(argv, { cwd: wt, timeoutMs: cfg.checkTimeoutMs, maxOutputChars: cfg.maxOutputChars, env, ...(i.signal ? { signal: i.signal } : {}) });
      if (facts && (r.exit !== 0 || r.spawnError || r.timedOut || r.truncated || !(r.stdout.trim() || r.stderr.trim()))) facts = undefined;
      facts?.update(JSON.stringify(["probe", argv, r.stdout, r.stderr]));
      parts.push(`${argv.join(" ")}\0${r.exit}\0${r.stdout}${r.spawnError ? `\0${r.spawnError}` : ""}`);
    }
    s.envId = sha256([baseEnvId(), ...parts].join("\u0001")).slice(0, 16);
  }

  // 7. Setup, then checks.
  // W6 §7.6: a compatibility cell runs the frozen setup too, though it has no `checks` evidence.
  if (policy && (s.required.includes("checks") || i.cell)) {
    for (const c of policy.setup) {
      d.onStep?.(`verifying: setup ${c.name}`);
      const ev = await exec("setup", c.name, c.argv, c.timeoutMs);
      s.evidence.push(ev);
      if (!ev.ok) {
        if (isEngineSide(ev)) return unavailable(`setup ${c.name}: ${ev.note}`);
        // A cell whose consumer cannot be set up proves nothing about the contract: unavailable, never a fail of the leg.
        if (i.cell) return unavailable(`setup ${c.name} failed: the consumer could not be prepared`);
        return { result: "fail", reason: `setup failed: ${c.name}`, cacheable: true };
      }
    }
  }
  if (policy && s.required.includes("checks")) {
    const list: ResolvedCommand[] = policy.checks;
    let n = 0;
    for (const c of list) {
      n += 1;
      d.onStep?.(`verifying: ${c.name} (${n}/${list.length})`);
      const ev = await exec("check", c.name, c.argv, c.timeoutMs);
      s.evidence.push(ev);
      if (!ev.ok && cfg.failFast && !isEngineSide(ev)) break;
    }
  }

  // Producers (verify-producers.ts): every required kind but review, then review when all else passed.
  const failedSoFar = (): boolean => s.evidence.some((e) => !e.ok);
  let tokens: Verification["tokens"];
  let missing: string | undefined;
  let producerBlocked: string | undefined;
  const passes: string[] = [];
  const reviewFindings: ReviewFindingOut[] = [];
  const ctx = (): ProducerCtx => ({
    input: i, cfg, head, baseSha: base, ...(wt ? { worktree: wt } : {}), ...(policy ? { policy } : {}),
    touched, diff, findings: s.findings, evidence: s.evidence, exec, execOut, prepare, registerWorktree, release,
  });
  const runProducer = async (kind: ProducerKind): Promise<string | undefined> => {
    const p = d.producers?.[kind];
    if (!p) { missing ??= `evidence producer missing: ${kind}`; return undefined; }
    const context = ctx();
    if (kind === "review" && facts) context.reviewFacts = facts.digest("hex");
    const o = await p(context);
    if (d.freshEvidence && kind === "heldout" && !o.unavailable && !o.evidence.some((ev) => ev.kind === "heldout" && ev.private)) {
      return "held-out suite disappeared during verification";
    }
    s.evidence.push(...o.evidence);
    if (o.tokens) tokens = o.tokens;
    if (o.acceptancePasses) passes.push(...o.acceptancePasses);
    if (o.reviewFindings?.length) reviewFindings.push(...o.reviewFindings);
    if (o.cleanup) s.cleanups.push(o.cleanup);
    if (o.blocked) producerBlocked ??= o.blocked;
    // A producer that ran out of the total time budget is edge 20 (blocked / fail below), never `unavailable`.
    if (o.unavailable?.endsWith(BUDGET_NOTE)) return undefined;
    return o.unavailable;
  };
  for (const kind of PRODUCER_ORDER) {
    if (!s.required.includes(kind)) continue;
    const u = await runProducer(kind);
    if (u) return unavailable(u);
  }
  // W2: the reproduction runs only when nothing failed so far, and before the review.
  if (s.required.includes("reproduction") && !failedSoFar() && !missing && !producerBlocked) {
    const u = await runProducer("reproduction");
    if (u) return unavailable(u);
  }
  // ADR-0115 1.8: the tester checks the running app after the reproduction and before the review, only when nothing failed.
  if (s.required.includes("tester") && !failedSoFar() && !missing && !producerBlocked) {
    const u = await runProducer("tester");
    if (u) return unavailable(u);
  }
  if (s.required.includes("review") && !failedSoFar() && !missing && !producerBlocked) {
    const u = await runProducer("review");
    if (u) return { ...unavailable(u), ...(reviewFindings.length ? { reviewFindings } : {}) };
  }

  // 14. Result.
  const withPasses = <T extends Outcome>(o: T): T => {
    const p = passes.length ? { ...o, passes } : o;
    return reviewFindings.length ? { ...p, reviewFindings } : p;
  };
  const BUDGET = BUDGET_NOTE;
  const engineSide = s.evidence.find((e) => isEngineSide(e) && e.note !== BUDGET);
  if (engineSide) return { ...unavailable(`${engineSide.name}: ${engineSide.note?.replace(/^(unavailable|skipped): /, "") ?? "engine failure"}`), ...(tokens ? { tokens } : {}) };
  // Edge 20: a budget overrun is `fail` when a check that ran failed, else `blocked` "verification budget exceeded".
  if (s.evidence.some((e) => e.note === BUDGET)) {
    const ranBad = s.evidence.find((e) => !e.ok && !isEngineSide(e));
    if (ranBad) return withPasses({ result: "fail", reason: failReason(ranBad), ...(tokens ? { tokens } : {}) });
    return withPasses({ result: "blocked", reason: "verification budget exceeded", ...(tokens ? { tokens } : {}) });
  }
  const blockReason = missing ?? producerBlocked;
  if (blockReason) return withPasses({ result: "blocked", reason: blockReason, cacheable: true, ...(tokens ? { tokens } : {}) });
  // A failed reproduction names itself (the `reproduced` item carries the spec's text), not the run item that failed first.
  const bad = s.evidence.find((e) => e.kind === "reproduction" && e.name === "reproduced" && !e.ok) ?? s.evidence.find((e) => !e.ok);
  if (bad) {
    return withPasses({ result: "fail", reason: failReason(bad), cacheable: true, ...(tokens ? { tokens } : {}) });
  }
  const checks = s.evidence.filter((e) => e.kind === "check" && e.ok).length;
  return withPasses({ result: "pass", reason: `${checks} checks passed`, cacheable: true, ...(tokens ? { tokens } : {}) });
}

/** The note of an item skipped because the verification's total time budget ran out. */
const BUDGET_NOTE = "skipped: total time budget";

/** The reason of a failed item. A worker artifact or review item has no command: its note is the reason. */
function failReason(bad: Evidence): string {
  if (bad.kind === "tester" && bad.note) return `tester ${bad.name}: ${bad.note}`;
  if (bad.kind === "review" && bad.name === "review-vote" && bad.note) return `review vote: ${bad.note}`;
  if (!bad.cmd && bad.note) return bad.note;
  const why = bad.timedOut ? `timed out after ${bad.durationMs ?? 0} ms` : bad.exit == null ? "did not exit" : `failed (exit ${bad.exit})`;
  return `${bad.name} ${why}`;
}

/** An engine-side failure: a spawn error, an abort or a skipped item (the verification could not be completed). */
function isEngineSide(e: Evidence): boolean {
  return !e.ok && (e.note?.startsWith("unavailable:") === true || e.note?.startsWith("skipped:") === true);
}

// ---------------------------------------------------------------------------------------------------------
// failureBrief and failureSignature

const ERROR_LINE = /error|fail|✗|✘|exception|panic|cannot|not found/i;

function firstErrorLine(text: string | undefined): string {
  const lines = (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => ERROR_LINE.test(l)) ?? lines[0] ?? "").slice(0, 300);
}

/** Failed engine items the worker may see (held-out items are `private`). */
const failing = (v: Verification): Evidence[] => v.evidence.filter((e) => !e.ok && !e.private);

/** The follow-up that goes into the same session after a failed verification. */
export function failureBrief(v: Verification, attempt: { n: number; of: number }, cfg?: VerifyCfg): string {
  const tail = cfg?.briefTailChars ?? DEFAULT_VERIFY_CFG.briefTailChars;
  const lines = [`Neo's verification failed (attempt ${attempt.n} of ${attempt.of}): ${v.reason}.`, "Fix the cause in the code, commit it, then report again."];
  for (const e of failing(v)) {
    const dur = e.durationMs !== undefined ? ` after ${(e.durationMs / 1000).toFixed(1)}s` : "";
    const exit = e.timedOut ? "timed out" : `exit ${e.exit ?? "none"}`;
    lines.push("", e.cmd ? `- ${e.name}: ${exit}${dur}` : `- ${e.name}: ${e.note ?? "failed"}`);
    const first = e.cmd ? firstErrorLine(e.excerpt) : "";
    if (first) lines.push(`  first error: ${first}`);
    if (e.excerpt) lines.push(`  output (end):\n${e.excerpt.slice(-tail)}`);
  }
  const priv = v.evidence.filter((e) => !e.ok && e.private).length;
  if (priv > 0) lines.push("", `${priv} private check${priv === 1 ? "" : "s"} failed. Their details are not shown.`);
  const policyFiles = [...new Set(v.findings.filter((f) => f.rule === "policy_changed").map((f) => f.file))];
  if (policyFiles.length > 0) {
    lines.push("", `Your changes to ${policyFiles.join(", ")} were not used: the checks run are the ones fixed before your run. Do not change the check files to make a check pass.`);
  }
  return lines.join("\n");
}

const normalize = (s: string): string => s.replace(/\/[\w.@+-]*(?:\/[\w.@+-]+)+/g, "#").replace(/\b[0-9a-f]{7,}\b/gi, "#").replace(/\d+/g, "#");

/** §6.7: `normalize(command) + "\0" + firstErrorLine(output)` of the first failed engine item; undefined for no failure. */
export function failureSignature(v: Verification): string | undefined {
  if (v.result !== "fail") return undefined;
  const e = failing(v)[0];
  if (!e) return undefined;
  return checkSignature((e.cmd ?? [e.name]).join(" "), e.excerpt);
}

/** The signature shape of one failing command (§6.7): shared by failed verifications and worker Bash failures. */
export function checkSignature(command: string, output: string | undefined): string {
  return `${normalize(command)}\0${normalize(firstErrorLine(output))}`;
}

/** The raw first error line of an output (what the no-progress note quotes). */
export { firstErrorLine };
