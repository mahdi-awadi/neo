/**
 * Verdict domain core (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.1, §4.1, §5, §7.1).
 *
 * Pure leaf module: types, constants and three pure functions. Type-only imports, no I/O.
 * The engine decides the verdict from facts (how the run ended, the worker's claim, the last
 * verification); the mode never changes the verdict, only what the todo does with it.
 */
import type { RunTokens } from "./session-runner";

export const CLAIM_STATUSES = ["ready", "blocked", "failed", "dropped", "no_change_needed", "handback"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export const CLAIM_EVIDENCE_KINDS = ["test", "log", "file", "capture", "doc", "command"] as const;

export interface Claim {
  status: ClaimStatus;
  summary: string; // 1..240 chars
  ran: Array<{ cmd: string; exit: number }>; // <= 30; informational
  changed: string[]; // <= 200 repo-relative paths (informational; git decides)
  ref: { pr?: string; commit?: string } | null;
  risks: string[]; // <= 10 x 200 chars
  assumptions: string[]; // <= 10 x 200 chars
  evidence?: Array<{ kind: (typeof CLAIM_EVIDENCE_KINDS)[number]; ref: string }>; // <= 20; required for no_change_needed
  handback?: { reason: string }; // required for, and only for, handback
  migration?: { compat: "backward" | "forward_only"; reason: string };
}

export const ORDER_VERDICTS = [...CLAIM_STATUSES, "unreported", "stale"] as const;
export type OrderVerdict = (typeof ORDER_VERDICTS)[number];

/** The code kinds (W1.5). The list offered and validated everywhere a kind of CODE work is named. */
export const WORK_KINDS = ["feature", "bug", "chore", "docs", "ui", "migration", "contract", "investigate"] as const;
/** Plan P5 / v2 K (ADR-0121): kinds of work beyond code. Offered only with `kinds.enabled`; each has an engine check. */
export const BEYOND_CODE_KINDS = ["research", "document", "slides", "sheet", "data", "browser"] as const;
export type BeyondCodeKind = (typeof BEYOND_CODE_KINDS)[number];
/** Every kind a stored order may carry (a stored kind beyond code must never read back as `feature`). */
export const ALL_WORK_KINDS = [...WORK_KINDS, ...BEYOND_CODE_KINDS] as const;
export type WorkKind = (typeof WORK_KINDS)[number] | BeyondCodeKind;
export const isBeyondCodeKind = (k: string | undefined): k is BeyondCodeKind => (BEYOND_CODE_KINDS as readonly string[]).includes(k ?? "");
export const isWorkKind = (k: unknown): k is WorkKind => typeof k === "string" && (ALL_WORK_KINDS as readonly string[]).includes(k);

/** What a verification profile can require (§4.2). */
/** ADR-0121: `research` (links + sample judge), `render` (the file opens and renders), `rerun` (the data script gives
 *  the same numbers twice), `browse` (before and after captures of a browser task). */
export type RequiredKind = "checks" | "review" | "captures" | "migration" | "contract" | "heldout" | "acceptance" | "reproduction" | "trailers" | "tester"
  | "research" | "render" | "rerun" | "browse";
export type EvidenceKind = "setup" | "check" | "acceptance" | "heldout" | "capture" | "migration" | "contract" | "review" | "signals" | "cause" | "reproduction" | "trailers" | "tester"
  | "research" | "render" | "rerun" | "browse";

const REQUIRED_KINDS: readonly string[] = ["checks", "review", "captures", "migration", "contract", "heldout", "acceptance", "reproduction", "trailers", "tester", "research", "render", "rerun", "browse"];
const EVIDENCE_KINDS: readonly string[] = ["setup", "check", "acceptance", "heldout", "capture", "migration", "contract", "review", "signals", "cause", "reproduction", "trailers", "tester", "research", "render", "rerun", "browse"];
export const isRequiredKind = (s: string): s is RequiredKind => REQUIRED_KINDS.includes(s);
export const isEvidenceKind = (s: string): s is EvidenceKind => EVIDENCE_KINDS.includes(s);

export interface Binding { headSha: string; baseSha?: string; policyHash?: string; envId: string }

export interface Evidence {
  kind: EvidenceKind;
  name: string; // check name, screen name, "review", "security"
  source: "engine" | "worker"; // engine ran it, or the engine validated an artifact the worker made
  ok: boolean;
  cmd?: string[];
  exit?: number | null; // null: did not exit (timeout, spawn error)
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  excerpt?: string; // <= verify.excerptChars (head 1/4 + tail 3/4 of the kept output)
  ref?: string; // a file in the engine evidence store
  sha256?: string;
  note?: string; // "skipped: total time budget", "unavailable: ..."
  private?: true; // held-out: kept in the ledger, never sent to the worker
  reusedFrom?: number; // review only: original independent verification id, no new model spend
}

export type LintRule = "test_file_deleted" | "assertion_deleted" | "skip_or_only_added" | "no_verify_added"
  | "type_ignore_added" | "policy_changed" | "history_rewritten";
export interface LintFinding { rule: LintRule; file: string; line?: number; detail: string }

/** `pr_review` (plan v2 Q.3): a review of a linked PR's head, stored under the order id `pr:<link id>`. */
export type VerificationTrigger = "settle" | "stop" | "stale" | "observe" | "reverify" | "revision" | "compat" | "pr_review";
export type VerificationResult = "pass" | "fail" | "blocked" | "unavailable";

/** One reviewer deficiency as data (ADR-0115 1.9a); the hub stores it in `review_findings` after the verification. */
export interface ReviewFindingOut {
  profile: "review" | "review-vote" | "review-settle"; pass: number; kept: boolean;
  severity: string; file?: string; line?: number; text: string; norm: string; headSha: string;
}

export interface Verification extends Binding {
  id?: number;
  orderId: string;
  trigger: VerificationTrigger;
  workKind: WorkKind;
  required: RequiredKind[];
  /** Digest of the ordered acceptance items snapshotted for this verification. Legacy rows may lack it. */
  acceptanceDigest?: string;
  result: VerificationResult;
  reason: string; // one line
  evidence: Evidence[];
  findings: LintFinding[];
  tokens?: RunTokens; // the reviewer's
  /** ADR-0115: the review's findings, passed through to the hub (not a `verifications` column). */
  reviewFindings?: ReviewFindingOut[];
  startedAt: number;
  endedAt: number;
}

/** How a dispatch run ended, from dispatch's facts (never from text). */
export type RunEnd =
  | { kind: "settled" } // a settled finish
  | { kind: "cut"; failure?: string } // stall, reload, checkpoint lost, api:*, launch, /kill, error
  | { kind: "no_task_end"; why: "handed_off" | "plan_held" | "decision_open" | "delivered" | "no_report_tool" };

export interface VerdictInput { end: RunEnd; claim?: Claim; last?: Verification; headNow?: string; treeClean?: boolean }

const NON_SUCCESS: readonly ClaimStatus[] = ["blocked", "failed", "dropped", "handback"];

/** First 7 chars of a sha. */
function sha7(sha: string): string {
  return sha.slice(0, 7);
}

/** §4.1. Undefined = no verdict: the order did not end its task here. First matching row wins. */
export function assignVerdict(i: VerdictInput): { verdict: OrderVerdict; reason: string; unavailable?: true } | undefined {
  const { end, claim, last } = i;
  // Row 1
  if (end.kind === "no_task_end") return undefined;
  // Row 2: the engine never upgrades a claim of non-success
  if (claim && NON_SUCCESS.includes(claim.status)) {
    const reason = claim.status === "handback" ? (claim.handback?.reason ?? claim.summary) : claim.summary;
    return { verdict: claim.status, reason };
  }
  if (end.kind === "cut") {
    const failure = end.failure ?? "unknown";
    // Row 3
    if (!claim) return { verdict: "unreported", reason: `the run ended early: ${failure}` };
    // Rows 4-5: claim is ready or no_change_needed here
    if (last?.result === "pass" && i.headNow !== undefined && last.headSha === i.headNow && i.treeClean === true) {
      return { verdict: claim.status, reason: "verified before the run ended" };
    }
    return { verdict: "blocked", reason: `the run ended before verification finished: ${failure}` };
  }
  // settled
  if (!claim) return { verdict: "unreported", reason: "no report" }; // Row 6
  if (!last) return { verdict: "blocked", reason: "not verified" }; // Row 7
  if (last.result === "unavailable") return { verdict: "blocked", reason: last.reason, unavailable: true }; // Row 8
  if (last.result === "blocked") return { verdict: "blocked", reason: last.reason }; // Row 9
  if (last.result === "fail") return { verdict: "failed", reason: last.reason }; // Row 10
  // pass
  if (i.headNow !== undefined && i.headNow !== last.headSha) { // Row 11
    return { verdict: "stale", reason: `HEAD moved after verification: ${last.headSha} → ${i.headNow}` };
  }
  if (claim.status === "no_change_needed") { // Row 12
    return { verdict: "no_change_needed", reason: "the reviewer agrees no change was needed" };
  }
  const n = last.evidence.filter((e) => e.kind === "check" && e.ok).length; // Row 13
  const reproduced = last.evidence.some((e) => e.kind === "reproduction" && e.name === "reproduced" && e.ok);
  const base = `${n} checks passed at ${sha7(last.headSha)}`;
  return {
    verdict: "ready",
    reason: reproduced ? `${base}; the regression test fails on the base commit and passes here` : base,
  };
}

export interface TodoVerdictEnd { verdict: OrderVerdict; reason: string; claim?: ClaimStatus; unavailable?: true; verificationId?: number }

/** §5. Enforce only; the caller handles "no verdict" (row 1) with today's rule. */
export function todoEndFor(
  v: TodoVerdictEnd,
  run: { failure?: string; transient: boolean },
  acceptanceComplete: boolean,
): { ok: true } | { ok: true; awaitingAcceptance: true } | { ok: false; failure: string } {
  if (run.transient) return { ok: false, failure: run.failure ?? "transient" }; // row 2
  if (v.verdict === "ready") return acceptanceComplete ? { ok: true } : { ok: true, awaitingAcceptance: true }; // rows 3-4
  if (v.verdict === "no_change_needed") return { ok: true }; // row 5
  if (v.verdict === "blocked" && v.unavailable) return { ok: false, failure: "verify_unavailable" }; // row 6
  if (v.verdict === "stale") return { ok: false, failure: "verdict:stale" }; // row 7
  return { ok: false, failure: `verdict:${v.verdict}` }; // row 8
}

/**
 * §7.1. The line body without project/todo prefix or emoji (the surface adds those).
 * Observe: undefined when the claim and the verdict agree.
 */
export function verdictLine(
  v: { verdict: OrderVerdict; reason: string; claim?: ClaimStatus; headSha?: string },
  mode: "observe" | "enforce",
): string | undefined {
  const at = v.headSha ? ` (at ${sha7(v.headSha)})` : "";
  if (mode === "observe") {
    if (v.claim === v.verdict) return undefined;
    return `claimed ${v.claim ?? "nothing"}; Neo's check: ${v.verdict} — ${v.reason}${at}`;
  }
  const claimed = v.claim && v.claim !== v.verdict ? ` (claimed ${v.claim})` : "";
  return `verdict: ${v.verdict} — ${v.reason}${claimed}${at}`;
}
