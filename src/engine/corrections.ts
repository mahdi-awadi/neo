// Corrections → checks, the pure half (WCCA W7 T11, ADR-0100, spec §10): the pattern a deny is filed under,
// the group key, the candidate groups the `corrections` gate lists, and the check of a proposed rule. No I/O:
// the ledger rows, the open proposals and the clock come in as arguments. A refusal always gives its reason.
import { createHash } from "node:crypto";
import { isAbsolute, relative, dirname } from "node:path";
import { walkBash } from "./bash-walk";
import { findSecret } from "./secret-patterns";
import { scanStoredText } from "./text-scan";
import type { CorrectionRow } from "./ledger";
import type { CorrectionsCfg, RuleProposalKind } from "./learn-cfg";

export type { CorrectionKind } from "./ledger";

const DAY_MS = 86_400_000;
/** Tools whose input names a file; the pattern is that file's folder. */
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Read"]);
const FILE_KEYS = ["file_path", "path", "notebook_path"] as const;

/** A subcommand-looking word: `push`, `commit`; not a path, a number or a flag. */
const SUBCOMMAND = /^[a-z][a-z0-9_-]*$/;

/** The pattern a deny is filed under (§10.1). Bash: the first command word and its first argument that is
 *  not a flag (`git push`); with no such word, its first flag (`rm -rf`). A file tool: the path relative to
 *  the project folder with the last segment replaced by `*`. An MCP tool: its name. Else the tool name.
 *  A pattern a secret scan matches is replaced by the tool name. */
export function correctionPattern(tool: string, input: Record<string, unknown>, folder: string): string {
  const pattern = rawPattern(tool, input ?? {}, folder);
  return !pattern || findSecret(pattern) ? tool : pattern;
}

function rawPattern(tool: string, input: Record<string, unknown>, folder: string): string {
  if (tool === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    const hit = walkBash(command, folder, (seg) => {
      const [cmd, ...args] = seg.words;
      if (!cmd) return undefined;
      const sub = args.find((a) => !a.startsWith("-"));
      if (sub && SUBCOMMAND.test(sub)) return `${cmd} ${sub}`;
      const flag = args.find((a) => a.startsWith("-"));
      return flag ? `${cmd} ${flag}` : cmd;
    });
    return hit ?? tool;
  }
  if (FILE_TOOLS.has(tool)) {
    const raw = FILE_KEYS.map((k) => input[k]).find((v): v is string => typeof v === "string" && v !== "");
    if (!raw) return tool;
    const rel = isAbsolute(raw) ? relative(folder, raw) : raw;
    const dir = rel.startsWith("..") ? dirname(raw) : dirname(rel);
    return dir === "." || dir === "" ? "*" : `${dir}/*`;
  }
  return tool;
}

/** `deny|<project>|<tool>|<pattern>`, `kill|<project>`, `text|<project>` (typed and follow-up corrections of
 *  a project form one group). */
export function groupKey(c: { kind: CorrectionRow["kind"]; project: string; tool?: string; pattern?: string }): string {
  if (c.kind === "deny") return `deny|${c.project}|${c.tool ?? ""}|${c.pattern ?? ""}`;
  if (c.kind === "kill") return `kill|${c.project}`;
  return `text|${c.project}`;
}

/** A group whose proposal the operator rejected at `rejectedAt`. */
export interface SettledGroup { key: string; rejectedAt: number }

export interface ReviewGroup {
  key: string;
  project: string;
  /** The rows the worker may use: within the lookback and not used by an applied proposal, oldest first. */
  rows: CorrectionRow[];
  /** How many of them are not yet reviewed. */
  fresh: number;
}

/** The groups the `corrections` gate lists (§10.2): at least `minRepeats` rows within `lookbackDays` that no
 *  applied proposal used, at least one not yet reviewed, and no rejection of the group inside
 *  `rejectCooldownDays` — unless `minRepeats` of its rows came after that rejection. */
export function reviewCandidates(rows: CorrectionRow[], settled: SettledGroup[], cfg: CorrectionsCfg, now: number): ReviewGroup[] {
  const since = now - cfg.lookbackDays * DAY_MS;
  const groups = new Map<string, CorrectionRow[]>();
  for (const r of [...rows].sort((a, b) => a.at - b.at || a.id - b.id)) {
    if (r.at < since || r.outcome === "applied") continue;
    const list = groups.get(r.groupKey);
    if (list) list.push(r);
    else groups.set(r.groupKey, [r]);
  }
  const out: ReviewGroup[] = [];
  for (const [key, list] of groups) {
    const fresh = list.filter((r) => r.reviewedAt === undefined).length;
    if (list.length < cfg.minRepeats || fresh === 0) continue;
    const rejectedAt = Math.max(-Infinity, ...settled.filter((s) => s.key === key).map((s) => s.rejectedAt));
    if (now - rejectedAt < cfg.rejectCooldownDays * DAY_MS && list.filter((r) => r.at > rejectedAt).length < cfg.minRepeats) continue;
    out.push({ key, project: list[0]!.project, rows: list, fresh });
  }
  return out;
}

export interface RuleProposalInput {
  project: string;
  kind: RuleProposalKind;
  rule?: { file: string; text: string; paths?: string[] };
  check?: { name: string; run: string[] };
  policy?: { tool: string; pattern: string; effect: "ask" | "deny" };
  why: string;
  evidence: number[];
}

/** A proposal already made for a project. */
export interface KnownProposal { project: string; hash: string; state: "open" | "applied" | "rejected"; at: number }

/** What `checkRuleProposal` needs from the engine. */
export interface RuleCheckCtx {
  cfg: CorrectionsCfg;
  now: number;
  /** W5.4's rule store exists (`policy_rule` needs it). */
  policyRules: boolean;
  /** Correction rows by id. */
  rows: ReadonlyMap<number, CorrectionRow>;
  /** The row ids this fire's gate output listed. */
  gateIds: ReadonlySet<number>;
  proposals: readonly KnownProposal[];
  /** Proposals this fire has raised so far. */
  raisedThisRun: number;
}

export type RuleCheckResult = { ok: true; body: string; hash: string } | { ok: false; reason: string };

const RULE_FILE = /^\.claude\/rules\/[A-Za-z0-9-]+\.md$/;

/** A glob a rule's `paths` may hold: relative, no `..`, no NUL or newline, balanced brackets and braces. */
function validGlob(g: unknown): boolean {
  if (typeof g !== "string" || !g.trim() || g.startsWith("/") || /[\0\n\r]/.test(g) || g.split("/").includes("..")) return false;
  let brace = 0;
  let bracket = 0;
  for (const c of g) {
    if (c === "{") brace++;
    else if (c === "}") brace--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    if (brace < 0 || bracket < 0) return false;
  }
  return brace === 0 && bracket === 0;
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Refuses a proposal with its reason (§10.3), or gives the exact body the operator will see and its hash.
 *  Running a `check` at the project's HEAD is I/O and stays with the caller. */
export function checkRuleProposal(p: RuleProposalInput, ctx: RuleCheckCtx): RuleCheckResult {
  const no = (reason: string): RuleCheckResult => ({ ok: false, reason });
  const { cfg } = ctx;
  if (!cfg.kinds.includes(p.kind)) return no(`the kind ${p.kind} is not enabled`);
  if (p.kind === "policy_rule" && !ctx.policyRules) return no("governor rules are not available");
  if (!nonEmpty(p.project)) return no("the project is missing");
  if (!nonEmpty(p.why)) return no("the reason is missing");

  const ids = [...new Set(Array.isArray(p.evidence) ? p.evidence : [])];
  if (ids.length < cfg.minRepeats) return no(`needs at least ${cfg.minRepeats} corrections as evidence`);
  for (const id of ids) {
    const row = ctx.rows.get(id);
    if (!row) return no(`correction #${id} does not exist`);
    if (row.project !== p.project) return no(`correction #${id} belongs to another project`);
    if (!ctx.gateIds.has(id)) return no(`correction #${id} was not in this review`);
    if (row.proposal && row.outcome !== "rejected") return no(`correction #${id} already backs a proposal`);
  }
  // Plan v2 L.3: the same correction in separate orders, not one order corrected twice.
  if (cfg.minOrders > 1) {
    const orders = new Set(ids.map((id) => ctx.rows.get(id)!.orderId).filter((o): o is string => typeof o === "string" && o !== ""));
    if (orders.size < cfg.minOrders) return no(`needs corrections from at least ${cfg.minOrders} separate orders`);
  }

  let body: string;
  let texts: string[];
  if (p.kind === "rule_line") {
    const r = p.rule;
    if (!r || !nonEmpty(r.file) || !nonEmpty(r.text)) return no("a rule_line needs rule.file and rule.text");
    if (!RULE_FILE.test(r.file)) return no("the rule file must be .claude/rules/<name>.md");
    if (r.text.length > cfg.ruleMaxChars) return no(`the rule is over ${cfg.ruleMaxChars} characters`);
    if (r.paths !== undefined && (!Array.isArray(r.paths) || !r.paths.every(validGlob))) return no("rule.paths holds a glob that is not valid");
    body = JSON.stringify({ kind: p.kind, file: r.file, text: r.text, ...(r.paths?.length ? { paths: r.paths } : {}) });
    texts = [r.text, ...(r.paths ?? [])];
  } else if (p.kind === "check") {
    const c = p.check;
    if (!c || !nonEmpty(c.name)) return no("a check needs check.name and check.run");
    if (!Array.isArray(c.run) || c.run.length === 0 || !c.run.every(nonEmpty)) return no("check.run must be a non-empty list of strings");
    body = JSON.stringify({ kind: p.kind, name: c.name, run: c.run });
    texts = [c.name, c.run.join(" ")];
  } else {
    const o = p.policy;
    if (!o || !nonEmpty(o.tool) || !nonEmpty(o.pattern)) return no("a policy_rule needs policy.tool, policy.pattern and policy.effect");
    if (o.effect !== "ask" && o.effect !== "deny") return no("a learned rule may only ask or deny");
    body = JSON.stringify({ kind: p.kind, tool: o.tool, pattern: o.pattern, effect: o.effect });
    texts = [o.tool, o.pattern];
  }

  for (const t of [...texts, p.why]) {
    const secret = findSecret(t);
    if (secret) return no(`the text looks like a secret (${secret})`);
    const bad = scanStoredText(t);
    if (bad) return no(`the text ${bad}`);
  }

  const hash = createHash("sha256").update(body).digest("hex");
  const cooldownFrom = ctx.now - cfg.rejectCooldownDays * DAY_MS;
  const seen = ctx.proposals.find(
    (k) => k.project === p.project && k.hash === hash && (k.state !== "rejected" || k.at >= cooldownFrom),
  );
  if (seen) return no(`the same ${seen.state === "rejected" ? "rejected " : ""}proposal already exists for ${p.project}`);
  if (cfg.maxProposalsPerRun > 0 && ctx.raisedThisRun >= cfg.maxProposalsPerRun) return no(`this review already raised ${cfg.maxProposalsPerRun} proposals`);
  return { ok: true, body, hash };
}
