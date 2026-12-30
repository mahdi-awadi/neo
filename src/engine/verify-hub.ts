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
import type { WorkspaceVerificationBundle, WorkspaceVerificationRef } from "./workspace-verification";
import { readSecuritySignals, UNAVAILABLE_SECURITY_SIGNALS } from "./security-signals";
import { ltrIsolate } from "./bidi";
import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileKind } from "./file-kind";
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
import { buildContractCtx, type ContractCtx, type ContractCtxDeps, type ContractMode } from "./contracts";
import type { LegRole } from "./changeset-types";
import type { Environment } from "./deploy-types";
import { createVerifySlots, realVerifyGit, verify, type CellInput, type VerifyDeps, type VerifyInput, type VerifyOutcome } from "./verify";
import { DEFAULT_VERIFY_CFG, acceptanceFor, bugFor as cfgBugFor, testerFor, verifyModeFor, type VerifyCfg, type VerifyMode } from "./verify-cfg";
import { freezePolicy, freezeResolvedPolicy, realPolicyGit, resolvePolicy, type Frozen, type PolicyStore, type ResolvedPolicy } from "./verify-policy";
import { makeProducers, type EvidenceStore, type HeldOutSuite } from "./verify-producers";
import { createReviewReuse } from "./review-reuse";
import type { StartAppOpts, StartedApp } from "./app-under-test";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "./order-size";
import { acceptanceDigest, doneContractFacts, governorAllows } from "./acceptance";
import { oldSideRanges, resolveOpen } from "./review-findings";
import { testerGate, type runTester, type TesterInput, type TesterResult } from "./tester";
import { fetchLink, pdfTextOf } from "./link-check";
import type { JudgeInput, JudgeResult, runResearchJudge } from "./research-check";
import { detectRenderer, type LookInput, type LookResult, type runRenderLook } from "./render-check";
import { DEFAULT_KINDS_CFG } from "./work-kinds";
import type { ScorecardReader } from "./verify-scorecard";
import type { AppSpec } from "./verify-policy";
import { git as gitRead } from "./git-read";

/** What `hub.verify` takes: a verification input plus the dispatch's work class (a background one is held by the reserve). */
export type HubVerifyInput = VerifyInput & {
  /** Engine-owned source reference. Private callbacks are selected only by the hub resolver. */
  workspaceSource?: WorkspaceVerificationRef;
  workClass?: WorkClass;
  /** W6 §7.3: the environments the contract context covers (order: the primary environment, else dev; revision: the deploy's). */
  envs?: Environment[];
  /** W6 §7.3: the change-set leg (for the `leg` context and a `contract` leg's skipped provider-side checks). */
  legInfo?: { changesetId: number; role: LegRole };
};

/** W6 §7.6: the answer for one compatibility cell. `unchecked` writes no row. */
export interface CellResult { result: "pass" | "fail" | "unavailable" | "unchecked"; reason: string; cached: boolean; verificationId?: number }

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
  verifyRevision(i: { deployId: number; project: string; folder: string; sha: string; baseSha: string; env?: Environment }): Promise<VerifyOutcome>;
  /** W6 §7.6: the policy read at `sha`, frozen only if that exact hash was accepted at some time. No reconcile, no `policy_changed` item. */
  freezeAt(folder: string, sha: string): Frozen;
  /** W6 §7.6: one compatibility cell: the cache first, else one `compat` verification in its own slot under `freezeAt`. */
  verifyCell(i: CellInput): Promise<CellResult>;
  /** §7.4: verify an ended order's claim again at its folder's current HEAD (T24). */
  reverify(orderId: string, by: "operator" | "company"):
    Promise<{ ok: true; end: TodoVerdictEnd; text: string } | { ok: false; text: string }>;
  acceptancePrograms(projectFolder: string): string[] | undefined;
  heldOutRoots(): string[];
  /** ADR-0115: the ledger as the scorecard's reader (no model call). */
  scorecardReader(): ScorecardReader;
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
  return reconcileFrozen(d, projectFolder, project, frozen);
}

function reconcileFrozen(d: { ledger: Ledger; now: number }, projectFolder: string, project: string, frozen: Frozen): Frozen {
  const store = ledgerPolicyStore(d.ledger);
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

/** Opaque, non-serializable authority issued by the real persisted store only. */
export interface PersistedCaptureReceipt { readonly kind: 'persisted-capture' }
interface CaptureReceiptEntry {
 store: object; folder: string; name: string; orderId: string; sha256: string; byteLength: number;
 mimeType: 'image/png'|'image/jpeg'; identities: readonly {path:string;dev:number;ino:number}[];
 file: {dev:number;ino:number;mtimeMs:number;ctimeMs:number};
}
const captureReceipts=new WeakMap<object,CaptureReceiptEntry>();
export function assertPersistedCaptureReceipt(receipt:PersistedCaptureReceipt) {
 const entry=captureReceipts.get(receipt);if(!entry)throw Error('Unissued persisted capture');
 for(const identity of entry.identities){const st=lstatSync(identity.path);if(!st.isDirectory()||st.dev!==identity.dev||st.ino!==identity.ino)throw Error('Capture directory changed');}
 const st=lstatSync(join(entry.folder,entry.name));
 if(!st.isFile()||st.nlink!==1||st.dev!==entry.file.dev||st.ino!==entry.file.ino||st.size!==entry.byteLength
  ||st.mtimeMs!==entry.file.mtimeMs||st.ctimeMs!==entry.file.ctimeMs)throw Error('Capture file changed');
 return Object.freeze({orderId:entry.orderId,sha256:entry.sha256,byteLength:entry.byteLength,mimeType:entry.mimeType,ref:join(entry.folder,entry.name)});
}
/** Read the exact issued file, never a reference selected by a caller. No descriptor survives this call. */
export function readPersistedCaptureReceipt(receipt:PersistedCaptureReceipt,limit:number):Buffer {
 const entry=captureReceipts.get(receipt);
 if(!entry||!Number.isSafeInteger(limit)||limit<=0||!Number.isSafeInteger(limit+1)||entry.byteLength>limit)throw Error('Capture read unavailable');
 const descriptors:number[]=[];
 try {
  let fd=openSync('/',constants.O_RDONLY|constants.O_DIRECTORY);descriptors.push(fd);
  const current=()=>{for(const identity of entry.identities){const st=lstatSync(identity.path);
   if(!st.isDirectory()||st.dev!==identity.dev||st.ino!==identity.ino)throw Error('Capture directory changed');}};
  current();
  for(const part of entry.folder.split('/').filter(Boolean)){
   fd=openSync(`/proc/self/fd/${fd}/${part}`,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);descriptors.push(fd);
  }
  const name=`/proc/self/fd/${fd}/${entry.name}`;
  const file=openSync(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);descriptors.push(file);
  const check=()=>{current();const st=fstatSync(file),named=lstatSync(name);
   for(const stat of [st,named])if(!stat.isFile()||stat.nlink!==1||stat.dev!==entry.file.dev||stat.ino!==entry.file.ino
    ||stat.size!==entry.byteLength||stat.mtimeMs!==entry.file.mtimeMs||stat.ctimeMs!==entry.file.ctimeMs)throw Error('Capture file changed');
  };
  check();const buffer=Buffer.alloc(entry.byteLength+1);let length=0;
  while(length<buffer.length){const n=readSync(file,buffer,length,buffer.length-length,null);if(n===0)break;length+=n;}
  check();if(length!==entry.byteLength)throw Error('Capture length changed');
  const bytes=buffer.subarray(0,length);
  if(createHash('sha256').update(bytes).digest('hex')!==entry.sha256
   ||fileKind(entry.mimeType==='image/png'?'capture.png':'capture.jpg',bytes).mime!==entry.mimeType)throw Error('Capture content changed');
  return bytes;
 }finally{for(const fd of descriptors.reverse())closeSync(fd);}
}

/** `<evidenceDir>/<orderId>/<file>`, with the sha256 of the content. A name clash with other content gets a sha prefix. */
export function createEvidenceStore(dir: () => string): EvidenceStore {
  type Result = { ref: string; sha256: string; receipt?: PersistedCaptureReceipt } | { error: string };
  const storeIdentity=Object.freeze({});
  const persist = (orderId: string, bytes: Uint8Array, originalName?: string): Result => {
    if (!safeName(orderId)) return { error: `unsafe order id ${JSON.stringify(orderId)}` };
    const descriptors: number[] = [];
    let temporary: string | undefined;
    try {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const root = dir();
      const folder = resolve(root, orderId);
      // Open every directory without following aliases. Keep the descriptors alive through publication,
      // so replacing a parent path cannot redirect reads or writes into another directory.
      let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY);
      descriptors.push(fd);
      for (const part of folder.split("/").filter(Boolean)) {
        const child = `/proc/self/fd/${fd}/${part}`;
        try { mkdirSync(child); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
        fd = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        descriptors.push(fd);
      }
      const anchored = `/proc/self/fd/${fd}`;
      const verifyFolder = (): void => {
        if (realpathSync(anchored) !== folder) throw new Error("evidence directory changed");
        // Also reject aliases introduced in an ancestor after it was opened.
        let current = "";
        for (const part of folder.split("/").filter(Boolean)) {
          current += `/${part}`;
          if (!lstatSync(current).isDirectory()) throw new Error("unsafe evidence directory");
        }
        const named = lstatSync(folder);
        const held = fstatSync(fd);
        if (named.dev !== held.dev || named.ino !== held.ino) throw new Error("evidence directory changed");
      };
      const same = (name: string): boolean | undefined => {
        let existing: number;
        try { existing = openSync(`${anchored}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
        try {
          const st = fstatSync(existing);
          if (!st.isFile() || st.nlink !== 1) throw new Error("unsafe evidence destination");
          const content = readFileSync(existing);
          const named = lstatSync(`${anchored}/${name}`);
          if (!named.isFile() || named.nlink !== 1 || named.dev !== st.dev || named.ino !== st.ino) throw new Error("evidence destination changed");
          return content.equals(Buffer.from(bytes));
        } finally { closeSync(existing); }
      };
      const ext = fileKind("capture.png", bytes).mime === "image/png" ? "png"
        : fileKind("capture.jpg", bytes).mime === "image/jpeg" ? "jpg" : "bin";
      let name = originalName ?? `${sha256}.${ext}`;
      let equal = same(name);
      if (equal === false && originalName) {
        name = `${sha256.slice(0, 8)}-${originalName}`;
        equal = same(name);
      }
      if (equal === false) throw new Error("evidence destination content mismatch");
      if (equal === undefined) {
        temporary = mkdtempSync(`${anchored}/.pending-`);
        const tempFile = `${temporary}/bytes`;
        const output = openSync(tempFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(output, bytes); fsyncSync(output); } finally { closeSync(output); }
        verifyFolder();
        try { linkSync(tempFile, `${anchored}/${name}`); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
        unlinkSync(tempFile);
        rmSync(temporary, { recursive: true });
        temporary = undefined;
        if (same(name) !== true) throw new Error("evidence destination content mismatch");
      }
      verifyFolder();
      const result: Exclude<Result,{error:string}>={ ref: join(root, orderId, name), sha256 };
      if(ext==='png'||ext==='jpg') {
        const identities:CaptureReceiptEntry['identities'][number][]=[];let current='';
        for(const part of folder.split('/').filter(Boolean)){current+=`/${part}`;const st=lstatSync(current);
          if(!st.isDirectory())throw Error('Unsafe evidence directory');identities.push({path:current,dev:st.dev,ino:st.ino});}
        const st=lstatSync(`${anchored}/${name}`);
        if(!st.isFile()||st.nlink!==1||st.size!==bytes.length)throw Error('Unsafe evidence file');
        const receipt=Object.freeze({kind:'persisted-capture' as const});
        captureReceipts.set(receipt,{store:storeIdentity,folder,name,orderId,sha256,byteLength:bytes.length,
          mimeType:ext==='png'?'image/png':'image/jpeg',identities,
          file:{dev:st.dev,ino:st.ino,mtimeMs:st.mtimeMs,ctimeMs:st.ctimeMs}});
        Object.defineProperty(result,'receipt',{value:receipt,enumerable:false});
      }
      return result;
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (temporary) { try { rmSync(temporary, { recursive: true }); } catch { /* best effort */ } }
      for (const fd of descriptors.reverse()) closeSync(fd);
    }
  };
  return {
    put(orderId, file) {
      if (!safeName(orderId)) return { error: `unsafe order id ${JSON.stringify(orderId)}` };
      try { return persist(orderId, readFileSync(file), basename(file)); }
      catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
    },
    putBytes(orderId, bytes) {
      // Copy before any asynchronous boundary or filesystem operation can expose caller mutation.
      return persist(orderId, Uint8Array.from(bytes));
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

/** Established file-layer scan followed by its fresh normalized report. */
async function scanSignals(run: typeof runCommand, cfg: VerifyCfg, neoFolder: string, worktree: string, files: string[], now: number): Promise<SecuritySignals> {
  const sc = cfg.securitySignals;
  const r = await run([absPath(sc.scanPath, neoFolder), "file", worktree, ...files], { cwd: worktree, timeoutMs: sc.timeoutMs });
  if (r.spawnError || r.timedOut) return UNAVAILABLE_SECURITY_SIGNALS;
  return readSecuritySignals(worktree, "write", now);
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

/** The policy at `sha`, frozen only when that hash was accepted at some time (W6 §7.6). Reads and writes nothing else. */
export function freezeAtCommit(d: { ledger: Pick<Ledger, "policyByHash">; cfg: VerifyCfg }, folder: string, sha: string): Frozen {
  const r = resolvePolicy(folder, sha, realPolicyGit, d.cfg);
  if (r.kind === "none") return { kind: "none", why: "no_checks", detail: `no checks file at ${sha.slice(0, 12)}` };
  if (r.kind === "invalid") return { kind: "none", why: "invalid", detail: r.error };
  const row = d.ledger.policyByHash(folder, r.hash);
  if (!row || row.acceptedAt === undefined) {
    return { kind: "none", why: "unaccepted", detail: "the checks at this commit were never accepted", resolvedHash: r.hash };
  }
  return { kind: "frozen", hash: r.hash, policy: row.body as ResolvedPolicy };
}

const hasSided = (f: Frozen): boolean => f.kind === "frozen" && f.policy.groups.contract.some((c) => c.side !== undefined);

/** ADR-0115 1.9a: store a review's findings, then resolve the open findings of the same todo (else the same order, as
 *  a PR review's `pr:<link>`) from an earlier head by a fixed rule over `git diff -U0 <H1> <H2>`. Never a model call.
 *  Contained: a failure here never changes the verification. Shared by the verification hub and the PR review (Q.3). */
export function storeReviewFindings(
  d: { ledger: Pick<Ledger, "recordReviewFindings" | "openFindings" | "resolveFindings">; git: (folder: string, args: string[]) => string | undefined; now: () => number },
  v: Pick<Verification, "reviewFindings" | "evidence" | "headSha" | "orderId">, id: number, meta: { folder: string; todoId?: number },
  knobs: VerifyCfg["reviewFix"],
): void {
  try {
    const rows = v.reviewFindings ?? [];
    if (rows.length > 0) d.ledger.recordReviewFindings(id, rows, d.now());
    // Only a review that ran resolves anything (a review that did not run says nothing about the old findings).
    const reviewed = v.evidence.some((e) => e.kind === "review" && e.reusedFrom === undefined);
    if (!reviewed || !v.headSha) return;
    const h2 = v.headSha;
    const open = d.ledger.openFindings({ ...(meta.todoId !== undefined ? { todoId: meta.todoId } : {}), orderId: v.orderId }).filter((f) => f.headSha !== h2);
    if (open.length === 0) return;
    const next = rows.filter((r) => r.kept);
    const updates: Array<{ id: number; status: "fixed" | "persisted" | "dropped"; by: number; at: number }> = [];
    const byHead = new Map<string, typeof open>();
    for (const f of open) byHead.set(f.headSha, [...(byHead.get(f.headSha) ?? []), f]);
    for (const [h1, list] of byHead) {
      if (!/^[0-9a-f]{7,64}$/.test(h1) || !/^[0-9a-f]{7,64}$/.test(h2)) continue;
      const files = [...new Set(list.map((f) => f.file).filter((x): x is string => x !== undefined))];
      const diff = files.length ? d.git(meta.folder, ["diff", "-U0", "--no-color", "--no-ext-diff", h1, h2, "--", ...files]) : "";
      if (diff === undefined) continue; // git could not say: resolve nothing (fail closed)
      for (const r of resolveOpen(list, next, oldSideRanges(diff), knobs)) updates.push({ ...r, by: id, at: d.now() });
    }
    if (updates.length > 0) d.ledger.resolveFindings(updates);
  } catch { /* the verification stands; findings are data, not a gate */ }
}

export function createVerifyHub(d: {
  ledger: Ledger; cfg: () => NeoConfig; run: typeof runCommand; review: typeof reviewChange; runOrder: typeof runOrder;
  meter?: Meter; neoFolder: string; now: () => number;
  /** W6: what the contract contexts read (accepted catalogue, providers, live commits, `git show`). Absent: sided checks are unavailable. */
  resolveWorkspaceSource?: (ref: WorkspaceVerificationRef) => Promise<WorkspaceVerificationBundle>;
  contracts?: { deps: () => ContractCtxDeps; primaryEnv?: (project: string) => Environment | undefined };
  /** ADR-0115 1.8: the tester runner, the base Playwright launch and the app starter. Absent: no tester producer
   *  (a required tester is blocked "evidence producer missing: tester", never a pass). */
  runTester?: typeof runTester;
  /** ADR-0121: the research kind's judge (a fresh helper with no tools). Absent: a research order is `unavailable`. */
  researchJudge?: typeof runResearchJudge;
  /** ADR-0121: the look at a rendered office file against its `required-tester` items. */
  renderLook?: typeof runRenderLook;
  playwright?: { command: string; args: string[] };
  startApp?: (spec: AppSpec, worktree: string, o: StartAppOpts) => Promise<StartedApp>;
}): VerifyHub {
  const live = (): VerifyCfg => d.cfg().verify ?? DEFAULT_VERIFY_CFG;
  const slot = createVerifySlots(live().maxConcurrent);
  const beginReview = createReviewReuse(d.ledger);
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
      let bundle: WorkspaceVerificationBundle | undefined;
      let sourceFingerprint: string | undefined;
      try {
        const sourceTodoId = authoritativeTodoId(input);
        const owned = sourceTodoId === undefined ? undefined : d.ledger.mainWorkspaceForTodo(sourceTodoId);
        if (owned && !input.workspaceSource) throw new Error("workspace source reference missing");
        if (input.workspaceSource) {
          const ref = structuredClone(input.workspaceSource);
          const before = workspaceFacts(input, ref);
          sourceFingerprint = before;
          if (!d.resolveWorkspaceSource) throw new Error("workspace source resolver missing");
          bundle = await d.resolveWorkspaceSource(ref);
          if (workspaceFacts(input, ref) !== before) throw new Error("workspace source changed during resolution");
          if (!bundle || bundle.canonicalProjectFolder !== input.policyFolder || bundle.folder !== input.folder || bundle.repoFolder !== input.repoFolder)
            throw new Error("workspace bundle identity mismatch");
          const required = [bundle.run, bundle.policyAtHead, bundle.heldOut, bundle.securityScan, bundle.review, bundle.contractContext,
            ...['head','dirtyOwn','diff','isAncestor','show','worktreeAdd','worktreeRemove','apply'].map(k => bundle!.git?.[k as keyof WorkspaceVerificationBundle["git"]]),
            ...['restoreFrozenFiles','writeContract','overlayHeldOut','captureManifest','captureFile','removeJunit','readJunit','removeInbox','existingFiles','captureFingerprint'].map(k => bundle!.files?.[k as keyof WorkspaceVerificationBundle["files"]])];
          if (required.some(f => typeof f !== 'function')) throw new Error("workspace verification bundle incomplete");
          // Consumer reverify freezes confined B against the canonical accepted store. Running dispatch keeps its start freeze.
          {
            const head = input.endHead ?? await bundle.git.head(bundle.folder);
            if (!head || (ref.kind === 'consumer' && head !== d.ledger.workspaceConsumer(ref.token.id)?.revision)) throw new Error("workspace revision mismatch");
            const resolved = await bundle.policyAtHead(bundle.folder, head);
            if (resolved.kind !== 'ok') throw new Error('workspace policy unavailable');
            if (workspaceFacts(input, ref) !== before) throw new Error("workspace source changed during policy resolution");
            if (ref.kind === 'consumer') input = { ...input, endHead: head, frozen: reconcileFrozen({ledger:d.ledger,now:d.now()}, bundle.canonicalProjectFolder, input.project,
              freezeResolvedPolicy(bundle.canonicalProjectFolder, head, resolved, {store:ledgerPolicyStore(d.ledger),now:d.now()})) };
          }
        }
      } catch (e) { return workspaceUnavailable(input, e, cfg); }
      // W2: fill the bug flag and the cause when the caller did not. A project with the flow off reads no cause,
      // so its verification (and its reviewer prompt) is exactly the W1 one.
      const bug = input.bug ?? cfgBugFor(cfg, input.project);
      const cause = bug ? (input.cause ?? hub.latestCause({ ...(input.todoId !== undefined ? { todoId: input.todoId } : {}), orderId: input.orderId })) : undefined;
      // ADR-0115: a project's own tester switch (only when it sets one, so other inputs hash as before).
      const projectTester = cfg.projects[input.project]?.tester?.enabled;
      let i: HubVerifyInput = {
        ...input, ...(input.bug === undefined && bug ? { bug } : {}), ...(cause ? { cause } : {}),
        ...(input.tester === undefined && projectTester !== undefined ? { tester: projectTester } : {}),
      };
      // W6 §7.3: the contract context, built only when the frozen policy declares a sided check (defaults unchanged otherwise).
      if (hasSided(i.frozen) && bundle) {
        try { i = { ...i, contract: await bundle.contractContext(i) }; }
        catch (e) { return workspaceUnavailable(i, e, cfg); }
        if (!i.contract || i.contract.unavailable) return workspaceUnavailable(i, new Error(i.contract?.unavailable ?? "workspace contract context missing"), cfg);
      } else if (i.contract === undefined && hasSided(i.frozen)) i = { ...i, contract: await contractCtxFor(i) };
      if (bundle && i.workspaceSource) {
        try { if (workspaceFacts(i, i.workspaceSource) !== sourceFingerprint) throw new Error("workspace source changed during contract resolution"); } catch (e) { return workspaceUnavailable(i, e, cfg); }
      }
      const workClass = i.workClass ?? DEFAULT_WORK_CLASS;
      const git = bundle?.git ?? realVerifyGit(cfg);
      const held = (): boolean => d.meter !== undefined && heldByReserve(workClass, d.meter, d.now());
      const review = async (ri: ReviewInput, o?: { path?: "review" | "review-vote" }): Promise<ReviewResult> => {
        if (held()) {
          return { called: false, deficiencies: [], costUsd: 0, error: "budget reserve" };
        }
        // A sealed workspace has one reviewer surface; a vote pass there runs as a plain review.
        if (bundle) return bundle.review(ri);
        return d.review(ri, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, ...(i.signal ? { signal: i.signal } : {}), ...(o?.path && o.path !== "review" ? { path: o.path } : {}) });
      };
      // ADR-0115 1.8: the tester (held by the reserve like the review; gated by provider and the sealed workspace).
      const runT = d.runTester;
      const tester = runT && d.playwright
        ? async (ti: TesterInput): Promise<TesterResult> => {
            if (held()) return { called: false, items: [], requests: [], costUsd: 0, error: "budget reserve" };
            return runT(ti, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, playwright: d.playwright!, ...(i.signal ? { signal: i.signal } : {}) });
          }
        : undefined;
      const sizes = d.cfg().sizes ?? DEFAULT_SIZES_CFG;
      const freshEvidence = d.cfg().solo?.enabled === true;
      const reuse = beginReview(i, git, d.cfg);
      const deps: VerifyDeps = {
        cfg, freshEvidence, run: bundle?.run ?? d.run, git, ...(bundle ? {files:bundle.files} : {}),
        policyAtHead: bundle?.policyAtHead ?? ((folder, sha) => resolvePolicy(folder, sha, realPolicyGit, cfg)),
        heldOutAvailable: (project) => (bundle ? bundle.heldOut(project) : readSuite(heldRoot(), project)) !== undefined,
        producers: makeProducers({
          git, evidenceStore: store, ...(bundle ? {files:bundle.files} : {}),
          heldOut: bundle?.heldOut ?? ((project) => readSuite(heldRoot(), project)),
          review,
          ...(freshEvidence && !bundle && cfg.review.reuseInSolo ? { reuseReview: reuse.lookup } : {}),
          securityScan: bundle?.securityScan ?? ((worktree, files) => scanSignals(d.run, cfg, d.neoFolder, worktree, files, d.now())),
          ...(tester && d.startApp ? { tester, startApp: d.startApp } : {}),
          testerGate: (project) => testerGate({ ownWork: d.cfg().providers?.ownWork, tester: testerFor(cfg, project), sealed: bundle !== undefined }),
          sizeRules: (project) => compileSizeRules(sizes, project, []),
          // ADR-0121: the research kind (never in a sealed workspace: its report is read from a real checkout).
          ...(bundle ? {} : { research: {
            cfg: () => (d.cfg().kinds ?? DEFAULT_KINDS_CFG).research,
            fetchLink: (url, o) => fetchLink(url, { timeoutMs: o.timeoutMs, maxBytes: o.maxBytes, pdfText: (b) => pdfTextOf(b, o.timeoutMs) }),
            ...(d.researchJudge ? { judge: async (ji: JudgeInput): Promise<JudgeResult> => {
              if (held()) return { called: false, verdicts: [], costUsd: 0, error: "budget reserve" };
              const kc = (d.cfg().kinds ?? DEFAULT_KINDS_CFG).research;
              return d.researchJudge!(ji, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, ...(i.signal ? { signal: i.signal } : {}) }, { timeoutMs: kc.judgeTimeoutMs });
            } } : {}),
          } }),
          // ADR-0121: the data kind (its script follows the acceptance-command rule: a policy program the governor allows).
          ...(bundle ? {} : { data: {
            cfg: () => (d.cfg().kinds ?? DEFAULT_KINDS_CFG).data, allowed: (folder: string, argv: string[]) => governorAllows(folder)(argv),
            ...(store ? { evidenceStore: store } : {}),
          } }),
          // ADR-0121: the document, slides and sheet kinds (not in a sealed workspace: the file is read from a real checkout).
          ...(bundle ? {} : { render: {
            cfg: () => (d.cfg().kinds ?? DEFAULT_KINDS_CFG).render, detect: detectRenderer, ...(store ? { evidenceStore: store } : {}),
            ...(d.renderLook ? { look: async (li: LookInput): Promise<LookResult> => {
              if (held()) return { called: false, items: [], costUsd: 0, error: "budget reserve" };
              return d.renderLook!(li, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, ...(i.signal ? { signal: i.signal } : {}) }, { timeoutMs: (d.cfg().kinds ?? DEFAULT_KINDS_CFG).render.lookTimeoutMs });
            } } : {}),
          } }),
        }),
        slot, now: d.now,
        record(v, meta) {
          const id = record(v, meta, cfg);
          reuse.recorded(v, id);
          return id;
        },
      };
      return verify(i, deps);
    },

    verifyRevision(i) {
      return hub.verify({
        ...(i.env !== undefined ? { envs: [i.env] } : {}),
        orderId: `deploy:${i.deployId}`, project: i.project, folder: i.folder, repoFolder: i.folder,
        workKind: "chore", size: "standard", brief: "", baseSha: i.baseSha, endHead: i.sha, endClean: true,
        frozen: hub.freeze(i.folder, i.sha, i.project), acceptance: [], trigger: "revision", revision: true,
      });
    },

    freezeAt: (folder, sha) => freezeAtCommit({ ledger: d.ledger, cfg: live() }, folder, sha),

    async verifyCell(c) {
      const cfg = live();
      const at = d.now();
      const frozen = hub.freezeAt(c.folder, c.sha);
      if (frozen.kind === "none") {
        // No checks file at all: the consumer has nothing to check with (unchecked). Never accepted or invalid: not known.
        if (frozen.why === "no_checks") return { result: "unchecked", reason: "the consumer has no contract check for this API", cached: false };
        return { result: "unavailable", reason: frozen.why === "unaccepted" ? "the checks at this commit were never accepted" : `the checks at this commit are invalid: ${frozen.detail}`, cached: false };
      }
      if (!frozen.policy.groups.contract.some((x) => x.side === "consumer" && (x.apis === undefined || x.apis.includes(c.api)))) {
        return { result: "unchecked", reason: "the consumer has no contract check for this API", cached: false };
      }
      const key = { consumer: c.consumer, consumerSha: c.sha, api: c.api, contractHash: c.contract.hash, env: c.env, policyHash: frozen.hash };
      const hit = d.ledger.cellGet(key, at, cfg.contracts.matrix.unavailableRetryMs);
      if (hit) return { result: hit.result, reason: hit.reason ?? "", cached: true, ...(hit.verificationId !== undefined ? { verificationId: hit.verificationId } : {}) };
      const id = createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
      const ctx: ContractCtx = {
        mode: "cell", envs: [c.env], provides: [],
        consumes: [{ api: c.api, type: c.contract.type, contract: { [c.env]: c.contract } }],
      };
      const v = await hub.verify({
        orderId: `compat-${id}`, project: c.consumer, folder: c.folder, repoFolder: c.folder,
        workKind: "chore", size: "standard", brief: "", baseSha: c.sha, endHead: c.sha, endClean: true,
        frozen, acceptance: [], trigger: "compat", cell: c, contract: ctx,
      });
      // A check that timed out proved nothing about the consumer: unavailable (retried after the window), never a fail for good.
      // A real failure beside it still fails; an item skipped or unavailable because of the timeout does not count as one.
      const engineSide = (e: { note?: string }): boolean => e.note?.startsWith("unavailable:") === true || e.note?.startsWith("skipped:") === true;
      const timedOut = v.evidence.some((e) => e.timedOut === true) && !v.evidence.some((e) => !e.ok && e.timedOut !== true && !engineSide(e));
      const result = v.result === "pass" ? "pass" : v.result === "fail" && !timedOut ? "fail" : "unavailable";
      const reason = v.reason;
      d.ledger.cellPut({
        ...key, provider: c.contract.project, providerSha: c.contract.sha, result, reason,
        ...(v.id !== undefined ? { verificationId: v.id } : {}), at: d.now(),
      });
      return { result, reason, cached: false, ...(v.id !== undefined ? { verificationId: v.id } : {}) };
    },

    async reverify(orderId, by) {
      const facts = d.ledger.orderFacts(orderId);
      const todo = facts.todoId !== undefined ? d.ledger.todoById(facts.todoId) : d.ledger.todoByOrder(orderId);
      if (!todo) return { ok: false, text: `order ${orderId} has no todo: nothing to re-verify` };
      if (d.ledger.mainWorkspaceForTodo(todo.id)) return { ok:false, text:"workspace reverify requires a durable consumer acquisition resolver: not re-verified" };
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
        // W6 T22: a change-set leg re-verifies as a leg (its contract context, the change-set's environments, enforce semantics
        // in the claim path), as the order did. A leg whose change-set cannot be read is not guessed at.
        const legRow = todo.changesetLegId !== undefined ? d.ledger.legByTodo(todo.id) : undefined;
        const legCs = legRow ? d.ledger.changesetById(legRow.changesetId) : undefined;
        if (todo.changesetLegId !== undefined && (!legRow || !legCs)) return { ok: false, text: `#${todo.id} is a change-set leg whose change-set cannot be read: not re-verified` };
        const v = await hub.verify({
          bug,
          ...(legRow && legCs ? { leg: true, legInfo: { changesetId: legCs.id, role: legRow.role }, envs: legCs.envs } : {}),
          orderId, todoId: todo.id, project: todo.project, folder: todo.folder, repoFolder: todo.folder,
          workKind: dispatchWorkKind(todo), size: todo.size, ...(todo.laneKind ? { laneKind: todo.laneKind } : {}),
          brief: todo.brief, claim, ...(facts.baseSha ? { baseSha: facts.baseSha } : {}),
          frozen, acceptance: todo.acceptance, trigger: "reverify", workClass: todo.workClass,
          ...(() => { const c = doneContractFacts(acceptanceFor(live(), todo.project), todo.size, todo.acceptance ?? [], true); return c ? { doneContract: c } : {}; })(),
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

    scorecardReader: () => d.ledger,
  };
  return hub;

  function workspaceUnavailable(i: HubVerifyInput, error: unknown, cfg: VerifyCfg): VerifyOutcome {
    const v: VerifyOutcome = {orderId:i.orderId,trigger:i.trigger,workKind:i.workKind,required:[],result:'unavailable',
      reason:`workspace verification unavailable: ${error instanceof Error ? error.message : String(error)}`, evidence:[],findings:[],headSha:i.endHead??'',envId:'',startedAt:d.now(),endedAt:d.now()};
    try {
      const todoId=d.ledger.orderFacts(i.orderId).todoId??d.ledger.todoByOrder(i.orderId)?.id??i.todoId;
      const todo=todoId===undefined?undefined:d.ledger.todoById(todoId);
      const source=todoId===undefined?undefined:d.ledger.mainWorkspaceForTodo(todoId);
      v.id=record(v,{folder:source?.projectFolder??i.policyFolder??i.folder,project:todo?.project??i.project,...(todoId!==undefined?{todoId}:{})},cfg);
    } catch { /* Preserve the unavailable result when persistence itself is unavailable. */ }
    return v;
  }

  /** Caller metadata cannot hide the order's authoritative workspace ownership. */
  function authoritativeTodoId(i: HubVerifyInput): number | undefined {
    const factsId=d.ledger.orderFacts(i.orderId).todoId;
    const linkedId=d.ledger.todoByOrder(i.orderId)?.id;
    if (factsId!==undefined && linkedId!==undefined && factsId!==linkedId) throw new Error('workspace order/todo facts mismatch');
    const authoritative=factsId??linkedId;
    if (authoritative!==undefined && i.todoId!==undefined && authoritative!==i.todoId) throw new Error('workspace supplied todo does not match order');
    return authoritative??i.todoId;
  }

  /** Stable ownership facts; resource operations legitimately advance updatedAt. */
  function sourceIdentity(source: NonNullable<ReturnType<Ledger['mainWorkspaceForTodo']>>): unknown {
    return [source.rootTodoId,source.currentTodoId,source.generation,source.projectFolder,source.path,
      source.branch,source.baseBranch,source.baseSha,source.state,source.orderId,source.ports,source.namespace,
      source.importedSha,source.pendingImportSha,source.nextTodoId];
  }

  /** Independent durable cross-check, before and after awaiting capability acquisition. */
  function workspaceFacts(i: HubVerifyInput, ref: WorkspaceVerificationRef): string {
    if (authoritativeTodoId(i)!==i.todoId) throw new Error('workspace order/todo binding mismatch');
    if (!i.policyFolder || i.todoId === undefined) throw new Error('workspace canonical identity missing');
    const todo=d.ledger.todoById(i.todoId);
    if (!todo || todo.project!==i.project || todo.folder!==i.policyFolder) throw new Error('workspace todo identity mismatch');
    const id=ref.kind==='running'?ref.attempt.workspace.currentTodoId:ref.token.sourceTodoId;
    const source=d.ledger.mainWorkspaceForTodo(id);
    if (!source || source.projectFolder!==i.policyFolder || source.container) throw new Error('workspace durable source missing');
    if (ref.kind==='running') {
      const a=ref.attempt;
      if (a.todoId!==i.todoId || a.orderId!==i.orderId || source.orderId!==i.orderId || todo.orderId!==i.orderId
        || source.rootTodoId!==a.workspace.rootTodoId || source.currentTodoId!==a.workspace.currentTodoId
        || source.generation!==a.workspace.generation || source.path!==i.folder || i.repoFolder!==source.path
        || !['running','finalizing'].includes(source.state)) throw new Error('stale running workspace');
      return JSON.stringify([sourceIdentity(source),todo.id,todo.orderId,todo.folder]);
    }
    const t=ref.token,c=d.ledger.workspaceConsumer(t.id);
    if (!c || (['id','rootTodoId','sourceTodoId','sourceGeneration','requestedTodoId','requestedOrderId'] as const).some(k=>c[k]!==t[k])
      || c.kind!=='reverify' || c.state!=='active' || c.container || !c.revision
      || !isAbsolute(c.storageRoot) || resolve(c.storageRoot)==='/'
      || i.folder!==join(c.storageRoot,'checkout') || i.repoFolder!==i.folder
      || t.requestedTodoId!==i.todoId || t.requestedOrderId!==i.orderId || todo.orderId!==i.orderId
      || source.rootTodoId!==t.rootTodoId || source.currentTodoId!==t.sourceTodoId || source.generation!==t.sourceGeneration
      || source.state!==c.expectedSourceState || source.container || source.orderId || source.pendingImportSha || source.nextTodoId)
      throw new Error('stale workspace consumer');
    return JSON.stringify([sourceIdentity(source),
      c.id,c.rootTodoId,c.sourceTodoId,c.sourceGeneration,c.requestedTodoId,c.requestedOrderId,c.kind,
      c.expectedSourceState,c.storageRoot,c.state,c.revision,c.planId,c.planVersion,c.planSha256,
      todo.id,todo.orderId,todo.folder]);
  }

  /** §7.3: the order, leg or revision context. Missing wiring or a failed read is an `unavailable` context, never a throw. */
  async function contractCtxFor(i: HubVerifyInput): Promise<ContractCtx> {
    const mode: ContractMode = i.revision ? "revision" : i.leg ? "leg" : "order";
    const envs: Environment[] = i.envs && i.envs.length > 0 ? i.envs : [d.contracts?.primaryEnv?.(i.project) ?? "dev"];
    if (!d.contracts) return { mode, envs, provides: [], consumes: [], unavailable: "contract checks are not wired in this build" };
    try {
      const sha = i.endHead ?? realVerifyGit(live()).head(i.folder);
      if (!sha) return { mode, envs, provides: [], consumes: [], unavailable: `cannot read HEAD of ${i.folder}` };
      return await buildContractCtx({
        mode, project: i.project, folder: i.folder, sha, envs,
        ...(i.baseSha ? { baseSha: i.baseSha } : {}), ...(i.legInfo ? { leg: i.legInfo } : {}),
      }, d.contracts.deps());
    } catch (e) {
      return { mode, envs, provides: [], consumes: [], unavailable: `cannot build the contract context: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** ADR-0115 1.9a: store the review's findings and resolve the open ones (`storeReviewFindings`). */
  function recordFindings(v: Verification, id: number, meta: { folder: string; todoId?: number }, cfg: VerifyCfg): void {
    storeReviewFindings({ ledger: d.ledger, git: gitRead, now: d.now }, v, id, meta, cfg.reviewFix);
  }

  /** The ledger row, the engine passes in the todo, the `verification_end` event, and the store prune cadence. */
  function record(v: Verification, meta: { folder: string; project: string; todoId?: number }, cfg: VerifyCfg): number {
    const id = d.ledger.transaction(() => {
      const id = d.ledger.recordVerification({ ...v, ...meta });
      const passIds = (v as VerifyOutcome).acceptancePasses ?? [];
      const todo = meta.todoId !== undefined && passIds.length > 0 ? d.ledger.todoById(meta.todoId) : undefined;
      if (todo && todo.project === meta.project && todo.folder === meta.folder && v.acceptanceDigest === acceptanceDigest(todo.acceptance)) {
        const passes = { ...todo.passes };
        for (const pid of passIds) passes[pid] = { by: "engine", at: d.now(), verificationId: id };
        d.ledger.updateTodo(todo.id, { passes });
      }
      return id;
    });
    // W2 §3.10: a pass whose evidence holds the cause and a passing reproduction supports that cause.
    if (v.result === "pass" && v.evidence.some((e) => e.kind === "reproduction" && e.name === "reproduced" && e.ok)) {
      const ref = v.evidence.find((e) => e.kind === "cause" && e.ok && e.ref !== undefined && /^cause:\d+$/.test(e.ref))?.ref;
      const causeId = ref ? Number(ref.slice("cause:".length)) : undefined;
      if (causeId !== undefined && d.ledger.markCauseSupported(causeId, id, d.now())) {
        d.ledger.recordEvent("cause_supported", { orderId: v.orderId, folder: meta.folder, data: { causeId, verificationId: id, project: meta.project } });
      }
    }
    recordFindings(v, id, meta, cfg);
    d.ledger.recordEvent("verification_end", {
      orderId: v.orderId, folder: meta.folder,
      data: { id, project: meta.project, result: v.result, reason: v.reason, trigger: v.trigger, headSha: v.headSha, ...(meta.todoId !== undefined ? { todo: meta.todoId } : {}) },
    });
    if (++records % VERIFICATION_PRUNE_INTERVAL === 0) pruneStore(absPath(cfg.evidenceDir, d.neoFolder), cfg.excerptKeepDays, d.now());
    return id;
  }
}
