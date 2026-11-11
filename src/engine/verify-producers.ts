/**
 * The evidence producers of a verification (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §6.2 steps 8-12 and
 * §6.6, ADR-0085): acceptance, held-out, captures, migration, contract and review.
 *
 * `makeProducers(deps)` returns the `producers` map `verify()` takes. A producer whose dependency is not given
 * (no evidence store, no held-out reader, no review function) is left out, so `verify()` turns the required kind
 * into `blocked` "evidence producer missing: <kind>": a missing producer never reads as a pass.
 *
 * Engine commands run through `ctx.exec`, the same path as a check (worktree, env, timeout, cap, budget, abort).
 */
import {createCaptureApprovalScope,captureLimits,type CaptureApprovalEntry} from "./review-captures";
import { createHash } from "node:crypto";
import { realVerifyFiles, type VerifyFiles, type CaptureFile } from "./verify-files";
import { join } from "node:path";
import { contractExitResult, contractFilePath, fillArgv, type ContractCtx, type ContractText, type Missing } from "./contracts";
import type { Environment } from "./deploy-types";
import type { ResolvedCommand } from "./verify-policy";
import { reproduce } from "./reproduce";
import { trailerLines } from "./trailers";
import type { ReviewInput, ReviewResult, SecuritySignals } from "./review";
import type { Evidence } from "./verdict";
import type { EvidenceProducer, ProducerCtx, ProducerKind, ProducerOut, VerifyGit } from "./verify";

/** A held-out suite (§9.6): files laid over the checkout and the commands that run it. The reader is the hub's. */
export interface HeldOutSuite { overlayDir?: string; run: string[][]; timeoutMs?: number }

export interface EvidenceStore {
  putBytes?(orderId: string, bytes: Uint8Array): import("./verify").Awaitable<{ ref: string; sha256: string; receipt?: import("./verify-hub").PersistedCaptureReceipt } | { error: string }>;
  put(orderId: string, file: string): { ref: string; sha256: string; receipt?: import("./verify-hub").PersistedCaptureReceipt } | { error: string };
}

export interface ProducerDeps {
  files?: VerifyFiles;
  git: VerifyGit;
  evidenceStore?: EvidenceStore;
  heldOut?: (project: string) => HeldOutSuite | undefined;
  review?: (i: ReviewInput) => Promise<ReviewResult>;
  securityScan?: (worktree: string, files: string[]) => Promise<SecuritySignals>;
}

const MANIFEST = "captures.json";
const DIFF_CUT = "\n[diff cut]";
const HELD_OUT_WORK = ".work";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const blocked = (reason: string, evidence: Evidence[] = []): ProducerOut => ({ evidence, blocked: reason });
const unavailable = (reason: string, evidence: Evidence[] = []): ProducerOut => ({ evidence, unavailable: reason });
const hasMagic = (head: Uint8Array, magic: number[]): boolean => magic.every((b, i) => head[i] === b);

// ---------------------------------------------------------------------------------------------------------
// Acceptance (§6.2 step 8)

const acceptance: EvidenceProducer = async (ctx) => {
  const evidence: Evidence[] = [];
  const passes: string[] = [];
  for (const item of ctx.input.acceptance) {
    if (item.kind !== "required-auto" || !item.check) continue;
    const ev = await ctx.exec("acceptance", item.id, item.check);
    evidence.push(ev);
    if (ev.ok) passes.push(item.id);
  }
  return { evidence, acceptancePasses: passes };
};

// ---------------------------------------------------------------------------------------------------------
// Migration and contract (§6.6)

const group = (name: "migration" | "contract"): EvidenceProducer => async (ctx) => {
  const commands = ctx.policy?.groups[name] ?? [];
  const evidence: Evidence[] = [];
  const problems: string[] = [];
  if (name === "migration" && ctx.input.revision !== true) {
    const compat = ctx.input.claim?.migration;
    if (compat) {
      evidence.push({ kind: "migration", name: "compat", source: "worker", ok: true, note: `${compat.compat}: ${compat.reason}` });
    } else {
      problems.push("missing evidence: migration compat (claim.migration.compat)");
    }
  }
  if (commands.length === 0) {
    problems.unshift(`${name} checks not declared`);
  } else {
    for (const c of commands) evidence.push(await ctx.exec(name, c.name, c.argv, c.timeoutMs));
  }
  return problems.length ? blocked(problems.join("; "), evidence) : { evidence };
};

// W6 sided contract checks (spec §7.2-§7.5): per (API, environment), exit codes only, a missing tool is unavailable.

const isMissing = (v: unknown): v is Missing => !!v && typeof v === "object" && "unavailable" in v;
const contractEv = (name: string, ok: boolean, note: string): Evidence => ({ kind: "contract", name, source: "engine", ok, note });

/** Exit codes only (§7.5): 0 passes, an unavailable exit or a spawn error is `unavailable`, anything else fails. */
function classifyContract(ev: Evidence, unavailableExits: readonly number[]): Evidence {
  // The engine's own notes (no worktree, aborted, spawn error, budget) already say "could not run".
  if (ev.note?.startsWith("unavailable:") || ev.note?.startsWith("skipped:")) return ev;
  const r = contractExitResult({ exit: ev.exit ?? null, ...(ev.timedOut ? { timedOut: true } : {}) }, unavailableExits);
  if (r.result === "unavailable") return { ...ev, ok: false, note: `unavailable: ${r.reason}` };
  return { ...ev, ok: r.result === "pass" };
}

/** Does the check run for this API? An absent `apis` means every API of its side. */
const covers = (c: Pick<ResolvedCommand, "apis">, api: string): boolean => c.apis === undefined || c.apis.includes(api);

const contractProducer = (d: ProducerDeps): EvidenceProducer => async (ctx) => {
  const commands = ctx.policy?.groups.contract ?? [];
  const cell = ctx.input.cell;
  // No sided check and no cell: exactly the W1 group.
  if (!cell && !commands.some((c) => c.side !== undefined)) return group("contract")(ctx);
  if (commands.length === 0) return blocked("contract checks not declared");
  const cc: ContractCtx | undefined = ctx.input.contract;
  const exits = ctx.cfg.contracts.unavailableExits;
  const evidence: Evidence[] = [];
  const seen = new Set<string>();

  const run = async (c: ResolvedCommand, label: string, api: string, env: Environment, kind: "base" | "contract", text: ContractText, headPath?: string): Promise<void> => {
    const name = `${c.name} (${api}, ${env})`;
    if (!ctx.worktree) { evidence.push(contractEv(name, false, "unavailable: no worktree")); return; }
    const rel = contractFilePath(api, env, kind, text.path);
    if (isMissing(rel)) { evidence.push(contractEv(name, false, `unavailable: ${rel.unavailable}`)); return; }
    const argv = fillArgv(c.argv, { env, api, sha: ctx.head, ...(kind === "base" ? { base: rel } : { contract: rel }), ...(headPath !== undefined ? { head: headPath } : {}) });
    if (isMissing(argv)) { evidence.push(contractEv(name, false, `unavailable: ${argv.unavailable}`)); return; }
    // Two environments with the same contract and the same command run the check once.
    const key = [label, api, text.hash, ...argv].join("\0");
    if (seen.has(key)) return;
    seen.add(key);
    try { await (d.files ?? realVerifyFiles).writeContract(ctx.worktree, rel, text.text); } catch (e) { evidence.push(contractEv(name, false, `unavailable: cannot write the contract file: ${msg(e)}`)); return; }
    evidence.push(classifyContract(await ctx.exec("contract", name, argv, c.timeoutMs), exits));
  };

  for (const c of commands) {
    if (c.side === undefined) {
      if (!cell) evidence.push(await ctx.exec("contract", c.name, c.argv, c.timeoutMs)); // a W1 check runs once, never in a cell
      continue;
    }
    if (cell && c.side !== "consumer") continue; // provider-side checks do not run in a cell
    if (!cc) { evidence.push(contractEv(c.name, false, "unavailable: no contract context")); continue; }
    if (cc.unavailable) { evidence.push(contractEv(c.name, false, `unavailable: ${cc.unavailable}`)); continue; }
    if (c.side === "provider") {
      if (cc.skipProvider) { evidence.push(contractEv(c.name, true, `not applicable: ${cc.skipProvider}`)); continue; }
      for (const p of cc.provides) {
        if (!covers(c, p.api)) continue;
        for (const env of cc.envs) {
          const base = p.base[env];
          if (!base || isMissing(base)) { evidence.push(contractEv(`${c.name} (${p.api}, ${env})`, false, `unavailable: ${base ? base.unavailable : "no contract baseline"}`)); continue; }
          await run(c, c.name, p.api, env, "base", base, p.path);
        }
      }
    } else {
      for (const q of cc.consumes) {
        if (!covers(c, q.api) || (cell && q.api !== cell.api)) continue;
        for (const env of cc.envs) {
          const t = q.contract[env];
          if (!t || isMissing(t)) { evidence.push(contractEv(`${c.name} (${q.api}, ${env})`, false, `unavailable: ${t ? t.unavailable : "no contract to check against"}`)); continue; }
          await run(c, c.name, q.api, env, "contract", t);
        }
      }
    }
  }
  if (evidence.length === 0) evidence.push(contractEv("contract", true, "no API to check"));
  return { evidence };
};

// ---------------------------------------------------------------------------------------------------------
// Held-out (§6.2 step 9, §9.6)

let heldSeq = 0;

function heldOutProducer(d: ProducerDeps & { heldOut: NonNullable<ProducerDeps["heldOut"]> }): EvidenceProducer {
  return async (ctx) => {
    const suite = d.heldOut(ctx.input.project);
    if (!suite) return { evidence: [] }; // no suite: the profile would not have asked for it; nothing to prove
    const root = join(ctx.cfg.heldOut.root, HELD_OUT_WORK);
    const key = `ho-${ctx.input.orderId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 24) || "x"}-${Date.now().toString(36)}${(++heldSeq).toString(36)}`;
    const made = await d.git.worktreeAdd(ctx.input.repoFolder, ctx.baseSha, root, key, {purpose: 'held-out'});
    if ("error" in made) return unavailable(`held-out: cannot make the worktree: ${made.error}`);
    ctx.registerWorktree(made.path);
    try {
      const excludes = (ctx.policy?.paths.tests ?? []).map((g) => `:(exclude,glob)${g}`);
      // Full context: `git apply` needs it to place a hunk in a MODIFIED file.
      const patch = await d.git.diff(ctx.input.folder, ctx.baseSha, ctx.head, [".", ...excludes], true);
      if (patch === undefined) return unavailable("held-out: cannot read the code-only patch");
      if (patch !== "" && !await d.git.apply(made.path, patch)) return unavailable("held-out: the code-only patch does not apply at the base commit");
      if (suite.overlayDir) {
        try {
          await (d.files ?? realVerifyFiles).overlayHeldOut(suite.overlayDir, made.path);
        } catch (e) {
          return unavailable(`held-out: cannot copy the suite overlay: ${msg(e)}`);
        }
      }
      const evidence: Evidence[] = [];
      let n = 0;
      for (const argv of suite.run) {
        n += 1;
        const ev = await ctx.exec("heldout", `heldout-${n}`, argv, suite.timeoutMs, made.path);
        evidence.push({ ...ev, private: true });
      }
      return { evidence };
    } finally {
      await ctx.release(made.path);
    }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Trailers (W7 §8.5)

const TRAILER_SHAS_SHOWN = 10;
const SHA_SHORT = 7;

/** The run's commits against Neo's trailers. The check itself is dispatch's (`checkTrailers`, fed in `input.trailerCheck`). */
const trailers: EvidenceProducer = async (ctx) => {
  const set = ctx.input.trailers;
  if (!set) return blocked("trailers: no expected trailer set");
  const check = ctx.input.trailerCheck;
  if (!check) return unavailable("trailers: cannot read the run's commits");
  if (check.missing.length === 0) return { evidence: [{ kind: "trailers", name: "trailers", source: "engine", ok: true }] };
  const shown = check.missing.slice(0, TRAILER_SHAS_SHOWN).map((m) => m.slice(0, SHA_SHORT)).join(", ");
  const more = check.missing.length - TRAILER_SHAS_SHOWN;
  const note = `commits without Neo trailers: ${shown}${more > 0 ? ` +${more}` : ""}`;
  return { evidence: [{ kind: "trailers", name: "trailers", source: "engine", ok: false, note, excerpt: trailerLines(set).join("\n") }] };
};

// ---------------------------------------------------------------------------------------------------------
// Captures (§6.6)

interface Capture { screen: string; phase: "before" | "after"; locale: string; dir: "rtl" | "ltr"; file: string; consoleErrors: number; failedRequests: number; url?: string; new?: boolean }

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const str = (v: unknown): v is string => typeof v === "string" && v !== "";

function parseManifest(text: string): Capture[] | string {
  let j: unknown;
  try { j = JSON.parse(text); } catch (e) { return `${MANIFEST} is not valid JSON`; }
  const list = (j as { captures?: unknown } | null)?.captures;
  if (!Array.isArray(list) || list.length === 0) return `${MANIFEST} has no captures`;
  const out: Capture[] = [];
  for (const [i, raw] of list.entries()) {
    const c = raw as Record<string, unknown> | null;
    const at = `capture ${i + 1}`;
    if (!c || typeof c !== "object") return `${at} is not an object`;
    if (!str(c.screen) || !str(c.locale) || !str(c.file)) return `${at} needs screen, locale and file`;
    if (c.phase !== "before" && c.phase !== "after") return `${at} phase must be before or after`;
    if (c.dir !== "rtl" && c.dir !== "ltr") return `${at} dir must be rtl or ltr`;
    if (!isCount(c.consoleErrors) || !isCount(c.failedRequests)) return `${at} counts must be whole numbers, 0 or more`;
    if (c.new !== undefined && typeof c.new !== "boolean") return `${at} new must be true or false`;
    out.push({ screen: c.screen, phase: c.phase, locale: c.locale, dir: c.dir, file: c.file, consoleErrors: c.consoleErrors, failedRequests: c.failedRequests, ...(typeof c.url === "string" ? { url: c.url } : {}), ...(c.new === true ? { new: true } : {}) });
  }
  return out;
}

function capturesProducer(d: ProducerDeps & { evidenceStore: EvidenceStore }, approvals:ReturnType<typeof createCaptureApprovalScope>): EvidenceProducer {
  return async (ctx) => {
    approvals.clear(ctx.input);
    const { cfg } = ctx;
    const {maxFiles,maxBytes}=cfg.captures;
    const input=ctx.input,orderId=input.orderId,head=ctx.head,worktree=ctx.worktree;
    try {captureLimits(maxFiles,maxBytes);}catch{return unavailable("capture limits unavailable");}
    const approved:CaptureApprovalEntry[]=[];
    const none = (why: string): ProducerOut => blocked(`missing evidence: captures: ${why}`);
    const inbox = ctx.input.evidenceInbox;
    if (!inbox) return none("no evidence folder");
    const files = d.files ?? realVerifyFiles;
    const manifest = await files.captureManifest(inbox, cfg.gitMaxBytes);
    if ("problem" in manifest) return none(manifest.problem);
    const text = manifest.text;
    if (Buffer.byteLength(text) > cfg.gitMaxBytes) return none(`${MANIFEST} is over the limit of ${cfg.gitMaxBytes} bytes`);
    const caps = parseManifest(text);
    if (typeof caps === "string") return none(caps);
    if (caps.length > maxFiles) return none(`at most ${maxFiles} files, got ${caps.length}`);

    const problems: string[] = [];
    const snapshots = new Map<Capture, Exclude<CaptureFile, { problem: string }>>();
    for (const c of caps) {
      const f = await files.captureFile(inbox, c.file, maxBytes);
      if ("problem" in f) { problems.push(f.problem); continue; }
      const bytes = Uint8Array.from(f.bytes);
      if (bytes.length > maxBytes) { problems.push(`${c.file} is ${bytes.length} bytes, over the limit of ${maxBytes} bytes`); continue; }
      if (!hasMagic(bytes, PNG_MAGIC) && !hasMagic(bytes, JPEG_MAGIC)) { problems.push(`${c.file} is not a PNG or JPEG image`); continue; }
      if (createHash("sha256").update(bytes).digest("hex") !== f.sha256) return unavailable(`capture ${c.file}: snapshot hash mismatch`);
      snapshots.set(c, { ...f, bytes });
    }
    const locales = ctx.policy && ctx.policy.locales.length > 0 ? ctx.policy.locales : cfg.captureLocales;
    const screens = [...new Set(caps.map((c) => c.screen))];
    for (const screen of screens) {
      const of = caps.filter((c) => c.screen === screen);
      const afters = of.filter((c) => c.phase === "after");
      const missingAfter = locales.filter((l) => !afters.some((c) => c.locale === l));
      if (missingAfter.length) problems.push(`${screen}: no after capture for ${missingAfter.join(", ")}`);
      if (!afters.some((c) => c.new) && !of.some((c) => c.phase === "before")) problems.push(`${screen}: no before capture`);
    }
    for (const c of caps) {
      if (cfg.rtlLocales.includes(c.locale) && c.dir !== "rtl") problems.push(`${c.screen} ${c.locale}: ${c.file} must say rtl`);
    }
    if (problems.length) return none(problems.join("; "));

    // Compare after with before: the change must not add console errors or failed requests.
    const evidence: Evidence[] = [];
    for (const c of caps) {
      const snapshot = snapshots.get(c)!;
      if (d.files && !d.evidenceStore.putBytes) return unavailable("cannot store private captures: evidence store putBytes unavailable", evidence);
      const put = d.evidenceStore.putBytes
        ? await d.evidenceStore.putBytes!(ctx.input.orderId, snapshot.bytes)
        : d.evidenceStore.put(ctx.input.orderId, snapshot.canonicalPath!);
      if ("error" in put) return unavailable(`cannot store capture ${c.file}: ${put.error}`, evidence);
      if (d.evidenceStore.putBytes && put.sha256 !== snapshot.sha256) return unavailable(`cannot store capture ${c.file}: stored hash mismatch`, evidence);
      const ev: Evidence = { kind: "capture", name: `${c.screen} ${c.locale} ${c.phase}`, source: "worker", ok: true, ref: put.ref, sha256: put.sha256, note: `console errors ${c.consoleErrors}, failed requests ${c.failedRequests}` };
      if (c.phase === "after") {
        const before = caps.filter((b) => b.screen === c.screen && b.phase === "before");
        if (before.length > 0) {
          const same = before.find((b) => b.locale === c.locale);
          const baseErr = same ? same.consoleErrors : Math.min(...before.map((b) => b.consoleErrors));
          const baseReq = same ? same.failedRequests : Math.min(...before.map((b) => b.failedRequests));
          if (c.consoleErrors > baseErr) { ev.ok = false; ev.note = `the change adds ${c.consoleErrors - baseErr} console errors on ${c.screen}`; }
          else if (c.failedRequests > baseReq) { ev.ok = false; ev.note = `the change adds ${c.failedRequests - baseReq} failed requests on ${c.screen}`; }
        }
      }
      evidence.push(ev);
      if(put.receipt)approved.push({receipt:put.receipt,ref:put.ref,sha256:put.sha256,name:ev.name,locale:c.locale,phase:c.phase,direction:c.dir});
    }
    if(approved.length===caps.length&&evidence.every(e=>e.ok)) {
      try {if(ctx.input!==input||input.orderId!==orderId||ctx.head!==head||ctx.worktree!==worktree)throw Error("capture source changed");
        approvals.approve(input,{orderId,head,worktree:worktree!,maxFiles,maxBytes},approved);}
      catch{return unavailable("capture approval unavailable",evidence);}
    }
    // The inbox is deleted by verify() only after an OVERALL pass: a failed run keeps it for the retry.
    return { evidence, cleanup: () => files.removeInbox(inbox) };
  };
}

// ---------------------------------------------------------------------------------------------------------
// Security signals and review (§6.2 step 12, §6.6)

const NO_SIGNALS: SecuritySignals = { available: false, incomplete: false, findings: [] };

async function signalsOf(d: ProducerDeps, ctx: ProducerCtx, worktree: string): Promise<{ signals?: SecuritySignals; evidence?: Evidence }> {
  if (!ctx.cfg.securitySignals.enabled) return {};
  let signals = NO_SIGNALS;
  if (d.securityScan) {
    try {
      const files = await (d.files ?? realVerifyFiles).existingFiles(worktree, ctx.touched);
      signals = await d.securityScan(worktree, files);
    } catch {
      signals = NO_SIGNALS;
    }
  }
  const note = !signals.available
    ? "signals unavailable"
    : `${signals.findings.length} findings${signals.incomplete ? " (scan incomplete)" : ""}`;
  // Signals inform the reviewer; they never fail a verification (the kit blocks at commit time, ADR-0024).
  return { signals, evidence: { kind: "signals", name: "security", source: "engine", ok: true, note } };
}

function reviewProducer(d: ProducerDeps & { review: NonNullable<ProducerDeps["review"]> }, approvals:ReturnType<typeof createCaptureApprovalScope>): EvidenceProducer {
  return async (ctx) => {
    if (!ctx.worktree) return unavailable("review: no worktree");
    const out: Evidence[] = [];
    const sig = await signalsOf(d, ctx, ctx.worktree);
    if (sig.evidence) out.push(sig.evidence);
    const max = ctx.cfg.review.diffMaxChars;
    const input: ReviewInput = {
      orderId: ctx.input.orderId,
      worktree: ctx.worktree, project: ctx.input.project, brief: ctx.input.brief, workKind: ctx.input.workKind,
      ...(ctx.input.claim ? { claim: ctx.input.claim } : {}),
      noChangeClaim: ctx.input.claim?.status === "no_change_needed",
      diff: ctx.diff.length > max ? ctx.diff.slice(0, max) + DIFF_CUT : ctx.diff,
      evidence: ctx.evidence.filter((e) => !e.private),
      findings: ctx.findings,
      ...(sig.signals ? { signals: sig.signals } : {}),
      ...(approvals.get(ctx.input)?{approvedCaptures:approvals.get(ctx.input)}:{}),
      captures: ctx.evidence.filter((e) => !e.private && e.kind === "capture" && e.ref).map((e) => e.ref as string),
      acceptance: ctx.input.acceptance,
      ...(ctx.input.cause ? { cause: ctx.input.cause } : {}),
    };
    let res: ReviewResult;
    try {
      res = await d.review(input);
    } catch (e) {
      return unavailable(`review: ${msg(e)}`, out);
    } finally {approvals.clear(ctx.input);}
    const tokens = res.tokens ? { tokens: res.tokens } : {};
    if (!res.called) {
      // The reviewer did not run: an engine-side failure, never a task for the worker.
      return { ...unavailable(`review: ${res.error ?? "the reviewer did not run"}`, out), ...tokens };
    }
    if (res.deficiencies.length > 0) {
      const lines = res.deficiencies.map((x) => `- [${x.severity}] ${x.file ? `${x.file}${x.line ? `:${x.line}` : ""}: ` : ""}${x.text}`);
      out.push({ kind: "review", name: "review", source: "engine", ok: false, note: `review: ${res.deficiencies.length} deficiencies`, excerpt: lines.join("\n") });
    } else {
      out.push({ kind: "review", name: "review", source: "engine", ok: true, note: "no deficiencies" });
    }
    return { evidence: out, ...tokens };
  };
}

// ---------------------------------------------------------------------------------------------------------
// Reproduction (W2 §3.9, §3.10)

function reproductionProducer(d: ProducerDeps): EvidenceProducer {
  return async (ctx) => {
    if (!ctx.worktree) return unavailable("reproduction: no worktree");
    if (!ctx.policy) return blocked("reproduction command not declared (.neo/checks.json `reproduce`) — the operator adds and accepts it");
    const testGlobs = ctx.policy.paths.tests.length > 0 ? ctx.policy.paths.tests : ctx.cfg.bug.testGlobs;
    return reproduce({
      input: ctx.input, cfg: ctx.cfg, head: ctx.head, baseSha: ctx.baseSha, worktree: ctx.worktree, policy: ctx.policy,
      testGlobs, git: d.git, files: d.files,
      execOut: (name, argv, timeoutMs, cwd) => ctx.execOut("reproduction", name, argv, timeoutMs, cwd),
      prepare: ctx.prepare, release: ctx.release,
    });
  };
}

// ---------------------------------------------------------------------------------------------------------

/** The producers `verify()` takes as `deps.producers`. A producer is present only when its dependencies are. */
export function makeProducers(d: ProducerDeps): Partial<Record<ProducerKind, EvidenceProducer>> {
  const approvals=createCaptureApprovalScope();
  const out: Partial<Record<ProducerKind, EvidenceProducer>> = {
    acceptance, trailers, migration: group("migration"), contract: contractProducer(d), reproduction: reproductionProducer(d),
  };
  if (d.heldOut) out.heldout = heldOutProducer({ ...d, heldOut: d.heldOut });
  if (d.evidenceStore) out.captures = capturesProducer({ ...d, evidenceStore: d.evidenceStore },approvals);
  if (d.review) out.review = reviewProducer({ ...d, review: d.review },approvals);
  return out;
}
