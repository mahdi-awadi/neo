/**
 * The `report` claim (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.2, §6.5).
 *
 * Pure module: the worker's claim schema and normaliser. Two layers, like `ask_operator`'s
 * `checkDecision`: the SDK-level shape (`REPORT_ARGS`) only types the call; `normalizeClaim`
 * applies every rule and returns all problems at once so the worker fixes the call in one go.
 * Not wired into dispatch here.
 */
import { z, type ZodRawShape } from "zod";
import { CLAIM_EVIDENCE_KINDS, CLAIM_STATUSES, type Claim, type ClaimStatus } from "./verdict";

export const REPORT_TOOL = "report";

export const REPORT_DESCRIPTION =
  "Tell Neo how this run ended. Call it once, at the very end, after your last commit. Neo checks a `ready` " +
  "claim itself at your final commit with the checks frozen at the start, so be exact: `ready` only when " +
  "everything is committed and checked. Use `blocked`/`failed`/`dropped`/`handback` with the reason, " +
  "`no_change_needed` with evidence. A second call replaces the first. Your message text is not read for the status.";

/** Limits from spec §3.1. */
export const CLAIM_LIMITS = {
  summary: 240, ran: 30, changed: 200, notes: 10, noteChars: 200, evidence: 20,
} as const;

/** SDK-level shape: types only and permissive; the domain rules live in `normalizeClaim`. */
export const REPORT_ARGS: ZodRawShape = {
  status: z.string().describe(`One of: ${CLAIM_STATUSES.join(", ")}. Exactly one value.`),
  summary: z.string().describe(`1-${CLAIM_LIMITS.summary} chars: what happened.`),
  ran: z.array(z.object({ cmd: z.string(), exit: z.number() })).optional().describe("Commands you ran (informational)."),
  changed: z.array(z.string()).optional().describe("Repo-relative paths you changed (informational)."),
  ref: z.object({ pr: z.union([z.string(), z.number()]).optional(), commit: z.string().optional() }).optional()
    .describe("pr: 123, #123 or a GitHub pull URL. commit: 7-40 lowercase hex."),
  risks: z.array(z.string()).optional(),
  assumptions: z.array(z.string()).optional(),
  evidence: z.array(z.object({ kind: z.string(), ref: z.string() })).optional()
    .describe(`Required for no_change_needed. kind: ${CLAIM_EVIDENCE_KINDS.join(", ")}.`),
  handback: z.object({ reason: z.string() }).optional().describe("Required for, and only for, status handback."),
  migration: z.object({ compat: z.string(), reason: z.string() }).optional(),
};

const PR_NUMBER = /^#?[1-9]\d*$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
const COMMIT = /^[0-9a-f]{7,40}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads an optional array field; pushes a problem and returns [] when it is not an array. */
function arr(raw: Record<string, unknown>, key: string, problems: string[]): unknown[] {
  const v = raw[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) { problems.push(`${key} must be an array`); return []; }
  return v;
}

function notes(raw: Record<string, unknown>, key: "risks" | "assumptions", problems: string[]): string[] {
  const items = arr(raw, key, problems);
  if (items.length > CLAIM_LIMITS.notes) problems.push(`${key}: at most ${CLAIM_LIMITS.notes} items (got ${items.length})`);
  const out: string[] = [];
  items.forEach((it, i) => {
    if (typeof it !== "string") return void problems.push(`${key}[${i}] must be a string`);
    const s = it.trim();
    if (s.length > CLAIM_LIMITS.noteChars) problems.push(`${key}[${i}]: at most ${CLAIM_LIMITS.noteChars} chars (got ${s.length})`);
    if (s) out.push(s);
  });
  return out;
}

export function normalizeClaim(raw: unknown): { ok: true; claim: Claim } | { ok: false; problems: string[] } {
  if (!isObj(raw)) return { ok: false, problems: ["the report must be an object with status and summary"] };
  const problems: string[] = [];

  const statusRaw = typeof raw.status === "string" ? raw.status.trim() : undefined;
  const status = (CLAIM_STATUSES as readonly string[]).includes(statusRaw ?? "") ? (statusRaw as ClaimStatus) : undefined;
  if (!status) problems.push(`status must be exactly one of: ${CLAIM_STATUSES.join(", ")}`);

  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (summary.length < 1 || summary.length > CLAIM_LIMITS.summary) {
    problems.push(`summary must be 1-${CLAIM_LIMITS.summary} chars (got ${summary.length})`);
  }

  const ranIn = arr(raw, "ran", problems);
  if (ranIn.length > CLAIM_LIMITS.ran) problems.push(`ran: at most ${CLAIM_LIMITS.ran} entries (got ${ranIn.length})`);
  const ran: Claim["ran"] = [];
  ranIn.forEach((e, i) => {
    if (isObj(e) && typeof e.cmd === "string" && e.cmd.trim() && typeof e.exit === "number" && Number.isInteger(e.exit)) {
      ran.push({ cmd: e.cmd.trim(), exit: e.exit });
    } else problems.push(`ran[${i}] needs a non-empty cmd and an integer exit`);
  });

  const changedIn = arr(raw, "changed", problems);
  if (changedIn.length > CLAIM_LIMITS.changed) problems.push(`changed: at most ${CLAIM_LIMITS.changed} paths (got ${changedIn.length})`);
  const changedSet = new Set<string>();
  changedIn.forEach((p, i) => {
    if (typeof p !== "string") return void problems.push(`changed[${i}] must be a string`);
    const s = p.trim();
    if (s) changedSet.add(s);
  });

  let ref: Claim["ref"] = null;
  if (raw.ref !== undefined && raw.ref !== null) {
    if (!isObj(raw.ref)) problems.push("ref must be an object with pr and/or commit");
    else {
      const out: { pr?: string; commit?: string } = {};
      const pr = raw.ref.pr;
      if (pr !== undefined && pr !== null) {
        const s = typeof pr === "number" || typeof pr === "string" ? String(pr).trim() : "";
        if (PR_NUMBER.test(s) || PR_URL.test(s)) out.pr = s;
        else problems.push(`ref.pr must be 123, #123 or a GitHub pull URL (got ${JSON.stringify(pr)}); omit it when there is no PR`);
      }
      const commit = raw.ref.commit;
      if (commit !== undefined && commit !== null) {
        if (typeof commit === "string" && COMMIT.test(commit.trim())) out.commit = commit.trim();
        else problems.push("ref.commit must be 7-40 lowercase hex chars");
      }
      if (out.pr !== undefined || out.commit !== undefined) ref = out;
    }
  }

  const risks = notes(raw, "risks", problems);
  const assumptions = notes(raw, "assumptions", problems);

  const evIn = arr(raw, "evidence", problems);
  if (evIn.length > CLAIM_LIMITS.evidence) problems.push(`evidence: at most ${CLAIM_LIMITS.evidence} entries (got ${evIn.length})`);
  const evidence: NonNullable<Claim["evidence"]> = [];
  evIn.forEach((e, i) => {
    const kind = isObj(e) && typeof e.kind === "string" ? e.kind : "";
    if (isObj(e) && (CLAIM_EVIDENCE_KINDS as readonly string[]).includes(kind) && typeof e.ref === "string" && e.ref.trim()) {
      evidence.push({ kind: kind as (typeof CLAIM_EVIDENCE_KINDS)[number], ref: e.ref.trim() });
    } else problems.push(`evidence[${i}] needs kind (${CLAIM_EVIDENCE_KINDS.join(", ")}) and a non-empty ref`);
  });
  if (status === "no_change_needed" && evidence.length === 0) problems.push("no_change_needed needs at least one evidence entry");

  let handback: Claim["handback"];
  if (raw.handback !== undefined && raw.handback !== null) {
    const reason = isObj(raw.handback) && typeof raw.handback.reason === "string" ? raw.handback.reason.trim() : "";
    if (status !== undefined && status !== "handback") problems.push("handback.reason is only allowed with status handback");
    else if (!reason) problems.push("handback.reason must be non-empty");
    else handback = { reason };
  } else if (status === "handback") problems.push("handback needs handback.reason");

  let migration: Claim["migration"];
  if (raw.migration !== undefined && raw.migration !== null) {
    const m = raw.migration;
    if (isObj(m) && (m.compat === "backward" || m.compat === "forward_only") && typeof m.reason === "string" && m.reason.trim()) {
      migration = { compat: m.compat, reason: m.reason.trim() };
    } else problems.push("migration needs compat (backward or forward_only) and a non-empty reason");
  }

  if (problems.length > 0 || !status) return { ok: false, problems };
  const claim: Claim = { status, summary, ran, changed: [...changedSet], ref, risks, assumptions };
  if (evidence.length > 0) claim.evidence = evidence;
  if (handback) claim.handback = handback;
  if (migration) claim.migration = migration;
  return { ok: true, claim };
}

/** The tool's reply (§6.5): a `ready` claim names HEAD's short sha and the frozen checks. */
export function reportReply(claim: Claim, ctx: { headSha?: string; checks: string[]; mode: "observe" | "enforce" }): string {
  if (claim.status !== "ready") return "Recorded. End your turn now.";
  const at = ctx.headSha ? ` for HEAD ${ctx.headSha.slice(0, 7)}` : "";
  const checks = ctx.checks.length > 0 ? ` with these checks: ${ctx.checks.join(", ")}` : "";
  return `Recorded your ready claim${at}. Neo will check it${checks}. End your turn now.`;
}
