/**
 * PR parsers (ADR-0097, spec §3.2): `gh` JSON → typed facts, dependency-title shapes and version jumps.
 * Pure: no I/O, no config import (the caller passes the lists it needs), and none of these throw — a value
 * the parser cannot read is dropped or comes back as "unknown".
 */
import type { CheckFact, CheckState, DepTitle, Jump, PrEnd, PrFacts } from "./pr-types";

/** The `gh pr list/view --json` fields `parsePrList` reads. */
export const PR_LIST_FIELDS =
  "number,title,url,isDraft,isCrossRepository,author,headRefName,headRefOid,baseRefName,labels," +
  "statusCheckRollup,mergeable,reviewDecision,createdAt,updatedAt";

/** A repeated scope `(x)(x)` (collapsed) and a conventional prefix `chore(deps)!:` (dropped). Shared with
 *  `plainPrTitle` in attention-explain.ts (it imports these in W3's T13). */
export const REPEATED_SCOPE_RE = /(\([^()]*\))\1+/g;
export const CONVENTIONAL_PREFIX_RE = /^[a-z]+(\([^()]*\))?!?:\s*/i;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

const PENDING_STATUS = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "REQUESTED"]);
const CONCLUSION_STATE: Record<string, CheckState> = {
  SUCCESS: "success", FAILURE: "failure", TIMED_OUT: "failure", STARTUP_FAILURE: "failure",
  CANCELLED: "cancelled", NEUTRAL: "neutral", SKIPPED: "skipped", ACTION_REQUIRED: "action_required", STALE: "other",
};
const STATUS_CONTEXT_STATE: Record<string, CheckState> = {
  SUCCESS: "success", PENDING: "pending", EXPECTED: "pending", FAILURE: "failure", ERROR: "failure",
};

/** `…/actions/runs/<run>[/job/<job>]` → the run and job ids; `{}` for any other URL. */
export function jobOf(url: string | undefined): { runId?: string; jobId?: string } {
  const m = url ? /\/actions\/runs\/(\d+)(?:\/jobs?\/(\d+))?/.exec(url) : null;
  if (!m) return {};
  return { runId: m[1]!, ...(m[2] ? { jobId: m[2] } : {}) };
}

function checkOf(e: unknown): CheckFact | undefined {
  if (!isObj(e)) return undefined;
  if (e.__typename === "StatusContext" || (e.__typename === undefined && str(e.context))) {
    const name = str(e.context);
    if (!name) return undefined;
    const st = str(e.state)?.toUpperCase() ?? "";
    const url = str(e.targetUrl);
    return { name, state: STATUS_CONTEXT_STATE[st] ?? "other", ...(st ? { conclusion: st } : {}), ...(url ? { url } : {}), ...jobOf(url) };
  }
  const name = str(e.name);
  if (!name) return undefined;
  const status = str(e.status)?.toUpperCase() ?? "";
  const conclusion = str(e.conclusion)?.toUpperCase();
  const state: CheckState = PENDING_STATUS.has(status)
    ? "pending"
    : conclusion ? (CONCLUSION_STATE[conclusion] ?? "other") : "other"; // WAITING and the unknown wait for a person
  const url = str(e.detailsUrl);
  const workflow = str(e.workflowName);
  const completedAt = str(e.completedAt);
  return {
    name, state, ...(workflow ? { workflow } : {}), ...(conclusion ? { conclusion } : {}),
    ...(url ? { url } : {}), ...jobOf(url), ...(completedAt ? { completedAt } : {}),
  };
}

/** The checks of a `statusCheckRollup` (CheckRun and StatusContext entries); a bad entry is dropped. */
export function checksOf(rollup: unknown): CheckFact[] {
  if (!Array.isArray(rollup)) return [];
  return rollup.flatMap((e) => { const c = checkOf(e); return c ? [c] : []; });
}

/** Pending while any check is pending (WAITING is "other": it waits for a person); else failure when a
 *  conclusion is in `failConclusions`; else success when one check succeeded; else none. */
export function rollupState(checks: CheckFact[], failConclusions: readonly string[]): "success" | "failure" | "pending" | "none" {
  if (checks.some((c) => c.state === "pending")) return "pending";
  const fail = new Set(failConclusions.map((s) => s.toUpperCase()));
  if (checks.some((c) => c.conclusion !== undefined && fail.has(c.conclusion.toUpperCase()))) return "failure";
  return checks.some((c) => c.state === "success") ? "success" : "none";
}

/** True when no check is pending. */
export function checksSettled(checks: CheckFact[]): boolean {
  return !checks.some((c) => c.state === "pending");
}

function prOf(row: unknown, repo: string): PrFacts | undefined {
  if (!isObj(row)) return undefined;
  const { number, title, url } = row;
  if (typeof number !== "number" || !Number.isInteger(number) || typeof title !== "string" || typeof url !== "string") return undefined;
  const a = isObj(row.author) ? row.author : {};
  const login = typeof a.login === "string" ? a.login : "";
  const isBot = a.is_bot === true || login.endsWith("[bot]") || login.startsWith("app/");
  const labels = Array.isArray(row.labels)
    ? row.labels.flatMap((l) => (isObj(l) && typeof l.name === "string" ? [l.name] : []))
    : [];
  const mergeable = str(row.mergeable);
  const reviewDecision = str(row.reviewDecision);
  return {
    repo, number, title, url,
    isDraft: row.isDraft === true, isFork: row.isCrossRepository === true,
    author: { login, isBot },
    headBranch: str(row.headRefName) ?? "", headSha: str(row.headRefOid) ?? "", baseBranch: str(row.baseRefName) ?? "",
    labels, checks: checksOf(row.statusCheckRollup),
    ...(mergeable ? { mergeable } : {}), ...(reviewDecision ? { reviewDecision } : {}),
    createdAt: str(row.createdAt) ?? "", updatedAt: str(row.updatedAt) ?? "",
  };
}

/** Typed PRs of a `gh pr list --json PR_LIST_FIELDS` payload; a bad row is dropped, a non-array gives []. */
export function parsePrList(json: unknown, repo: string): PrFacts[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((r) => { const p = prOf(r, repo); return p ? [p] : []; });
}

/** Names and versions from a dependency-update title (never the test of whether it is one). */
export function parseDepTitle(title: string): DepTitle {
  const t = title.trim().replace(REPEATED_SCOPE_RE, "$1").replace(CONVENTIONAL_PREFIX_RE, "").trim();
  const single = /^bump (\S+) from (\S+) to (\S+)(.*)$/i.exec(t);
  if (single) {
    const dir = /^ in (?!the )(\S+)/i.exec(single[4]!)?.[1];
    return { kind: "single", name: single[1]!, from: single[2]!, to: single[3]!, ...(dir ? { dir } : {}) };
  }
  const group = /^bump the (.+?) group(?: in (\S+))?(?: across \d+ director(?:y|ies))?(?: in (\S+))?(?: with (\d+) updates?)?\s*$/i.exec(t);
  if (group) {
    const dir = group[2] ?? group[3];
    return { kind: "group", group: group[1]!, ...(group[4] ? { count: Number(group[4]) } : {}), ...(dir ? { dir } : {}) };
  }
  const multi = /^bump (.+?)(?: in (\S+))?\s*$/i.exec(t);
  if (multi) {
    const names = multi[1]!.split(/\s*,\s*|\s+and\s+/i).map((n) => n.trim()).filter(Boolean);
    if (names.length >= 2 && names.every((n) => !/\s/.test(n))) {
      return { kind: "multi", names, ...(multi[2] ? { dir: multi[2] } : {}) };
    }
  }
  return { kind: "unknown" };
}

const numericParts = (v: string): number[] | undefined => {
  const parts = v.trim().replace(/^v/i, "").split(".").map((p) => /^\d+/.exec(p)?.[0]);
  return parts.every((p) => p !== undefined) && parts.length > 0 ? parts.map(Number) : undefined;
};

/** major / minor / patch by the first differing numeric part; a `0.x` minor change is major (semver). */
export function jumpOf(from: string, to: string): Jump {
  const a = numericParts(from);
  const b = numericParts(to);
  if (!a || !b) return "unknown";
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x === y) continue;
    if (i === 0) return "major";
    if (i === 1) return a[0] === 0 ? "major" : "minor";
    return "patch";
  }
  return "unknown";
}

/** By author login, head-branch prefix or label (never by title). */
export function isDependencyPr(
  pr: { author: { login: string; isBot?: boolean }; headBranch: string; labels: readonly string[] },
  cfg: { botLogins: readonly string[]; branchPrefixes: readonly string[]; labels: readonly string[] },
): boolean {
  const login = pr.author.login.toLowerCase();
  return cfg.botLogins.some((b) => b.toLowerCase() === login)
    || cfg.branchPrefixes.some((p) => p !== "" && pr.headBranch.startsWith(p))
    || cfg.labels.some((l) => pr.labels.includes(l));
}

/** `dependabot/npm_and_yarn/…` → `npm_and_yarn`. */
export function ecosystemOf(headBranch: string): string | undefined {
  return /^dependabot\/([^/]+)\//.exec(headBranch)?.[1];
}

/** The end state of `gh pr view --json state,mergedAt,closedAt,mergeCommit`; undefined for anything else. */
export function parsePrEnd(json: unknown): PrEnd | undefined {
  if (!isObj(json)) return undefined;
  const state = json.state;
  if (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED") return undefined;
  const mergedAt = str(json.mergedAt);
  const closedAt = str(json.closedAt);
  const mergeSha = isObj(json.mergeCommit) ? str(json.mergeCommit.oid) : undefined;
  return { state, ...(mergedAt ? { mergedAt } : {}), ...(closedAt ? { closedAt } : {}), ...(mergeSha ? { mergeSha } : {}) };
}
