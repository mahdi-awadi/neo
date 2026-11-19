// Per-order brief sections (WCCA W1, spec §6.4 and §6.8, ADR-0085). Pure: text in, text out.
// These sections are engine blocks: `history/extract.ts` strips them from task history using the markers
// exported here. The verification section is appended after the brief when the project's mode is not `off`;
// the verbatim section carries the operator's own words when `verbatimOrder` is on.
import { kindBriefLines } from "./work-kinds";
import type { AcceptanceItem } from "./acceptance";
import type { BriefCarrier } from "./efficiency-cfg";
import type { LegRole } from "./changeset-types";
import type { OrderSize } from "./order-size";
import {
  BIG_TAIL, DELIVERY_PARAGRAPH, FENCE_PARAGRAPH, PUBLICATION_PARAGRAPH, QUICK_ALIVE_PARAGRAPH, QUICK_ASK_PARAGRAPH,
  QUICK_BASELINE_PARAGRAPH, QUICK_HEAD, SECURITY_PARAGRAPH, bigHead, quickAliveParagraph, standardHead, standingRulesBlock, waitLine,
  type RuleOpts,
} from "./standing-rules";
import type { OrderVerdict, RequiredKind, WorkKind } from "./verdict";
import type { Frozen } from "./verify-policy";

export const VERIFICATION_START = "## Verification (Neo)";
export const VERIFICATION_END = "(end of Neo's verification rules)";
export const VERBATIM_START = "## Operator's order (verbatim)";
export const VERBATIM_END = "(end of the operator's order)";
export const RECOVERY_START = "## Resumed after an abnormal end";
export const RECOVERY_END = "(end of Neo's recovery notice)";

/** Only typed state selects fixed wording: prior output/reasons never become instructions. */
export function recoverySection(facts?: { ok?: boolean; timedOut?: boolean; verdict?: OrderVerdict }): string | undefined {
  const reason = facts?.timedOut === true ? "The previous run of this project was stopped by the stall limit."
    : facts?.ok === false ? "The previous run of this project ended unsuccessfully."
    : facts?.verdict === "unreported" ? "The previous run of this project ended without a report."
    : facts?.verdict === "stale" ? "The previous run's verification no longer matches its HEAD."
    : undefined;
  if (!reason) return undefined;
  return [
    RECOVERY_START,
    `${reason} Before repeating any outside action (push, PR, deploy, message), check the working tree, \`git log\` and the relevant GitHub state for what already happened; continue from confirmed state under the current order's permissions.`,
    RECOVERY_END,
  ].join("\n");
}

/** The nudge a worker gets when it ended without calling `report` (one report finish turn). */
export const REPORT_FINISH =
  "You ended without calling `report`. Call `report` once now: your status, a one-line summary, the commands you ran and what changed. Do not start new work. Then end.";

export interface VerificationSectionInput {
  mode: "observe" | "enforce";
  workKind: WorkKind;
  frozen: Frozen;
  required: RequiredKind[];
  /** The run id used in the evidence folder: the order id's first 8 characters. */
  run: string;
  acceptance: AcceptanceItem[];
  locales: string[];
  /** W2 (spec §6.3): set for bug-flow orders only; without it the section is W1's, byte for byte. */
  bug?: BugSectionInput;
  /** ADR-0115 1.7: the done-contract rule is on for this order: one line asks for `acceptance` first. */
  contract?: boolean;
}

export interface BugSectionInput {
  testGlobs: string[];
  /** The declared reproduction command; without it the section says Neo cannot prove the fix yet. */
  reproduce?: string;
  /** Add the `what_changed` line (the tool is attached to this order). */
  whatChanged: boolean;
}

/** At most this many test globs are named in the bug line. A fixed fact of the wording, not a knob. */
const BUG_GLOBS_NAMED = 3;

/** The bug lines (spec §6.3). Observe mode notes the early edits instead of refusing them. */
function bugLines(i: VerificationSectionInput, bug: BugSectionInput): string[] {
  const globs = bug.testGlobs.slice(0, BUG_GLOBS_NAMED).join(", ");
  const open = globs ? `tests (${globs}), docs and .neo/scratch/` : "tests, docs and .neo/scratch/";
  const gate = i.mode === "observe" ? "Neo notes code edits made before it." : `Until then Neo refuses code edits; ${open} stay open.`;
  const proof = bug.reproduce ? ` with \`${bug.reproduce}\`` : "; no reproduce command is declared, so Neo cannot prove it yet";
  const lines = [
    `- Bug: find the cause before you change code. Reproduce it, trace it back to the first wrong state, then call \`cause\` (file, line, condition, why it is upstream of the symptom, at least one observation). ${gate}`,
    `- Prove the fix: your new or changed test must fail on the base commit with an assertion (not a missing import or a setup error) and pass at your last commit. Neo runs both${proof}.`,
    "- One hypothesis at a time: name the hypothesis each query or experiment tests; list the ones you rejected in `cause`. No defect? Call `cause` with noDefectFound, then `report` `no_change_needed` with evidence.",
  ];
  if (bug.whatChanged) {
    lines.push("- `what_changed` lists commits, dependency, config and migration changes and Neo's events since a commit, a date or the last deploy.");
  }
  return lines;
}

const ACCEPTANCE_WHO: Record<AcceptanceItem["kind"], string> = {
  "required-auto": "Neo checks",
  "required-tester": "Neo's tester checks",
  "required-human": "the operator checks",
  info: "note",
};

/** What Neo runs at the last commit, as a sentence part. Without a frozen policy it says why instead. */
function checksPhrase(i: VerificationSectionInput): string {
  if (i.frozen.kind === "none") {
    return i.frozen.why === "no_checks" ? "no checks are declared for this project" : "the checks wait for the operator's acceptance";
  }
  const p = i.frozen.policy;
  const names = [...p.setup, ...p.checks].map((c) => c.name).join(", ");
  const parts = [names || "no named checks"];
  if (p.heldOut) parts.push("a held-out suite");
  if (i.required.includes("review")) parts.push("then a fresh reviewer");
  return `checks frozen at the start: ${parts.join(", ")}`;
}

/** The verification section appended after the brief. At most about 900 characters without acceptance lines. */
export function verificationSection(i: VerificationSectionInput): string {
  const lines = [
    VERIFICATION_START,
    `Neo decides when this work is done, not your message. At your last commit Neo runs, in a clean checkout, ${checksPhrase(i)}. Work kind: ${i.workKind}.`,
    "- Commit everything; uncommitted work is not verified.",
    "- End by calling `report` once: `ready` when committed and checked; `blocked`, `failed`, `dropped` or `handback` with the reason; `no_change_needed` with evidence.",
    "- Never weaken a test, a check or its config to pass. A change to the checks' files counts only after the operator accepts it.",
  ];
  if (i.contract) lines.push("- Call `acceptance` first, before any code edit.");
  if (i.bug) lines.push(...bugLines(i, i.bug));
  if (i.required.includes("captures")) {
    lines.push(
      `- UI: captures in .neo/evidence/${i.run}/ with captures.json: an \`after\` shot per locale (${i.locales.join(", ")}; ar is rtl), a \`before\` shot, console errors and failed requests. Numbers stay LTR.`,
    );
  }
  if (i.required.includes("migration")) lines.push("- Migration: set `migration.compat` (backward or forward_only) in `report`.");
  lines.push(...kindBriefLines(i.required, i.run)); // ADR-0121: only the kinds beyond code add lines
  if (i.acceptance.length > 0) {
    lines.push(`- Acceptance: ${i.acceptance.map((a) => `${a.id} (${ACCEPTANCE_WHO[a.kind]}): ${a.text}`).join(" · ")}`);
  }
  lines.push(VERIFICATION_END);
  return lines.join("\n");
}

/** The operator's own words, verbatim, cut at `maxChars` with a marker. */
export function verbatimSection(text: string, maxChars: number): string {
  const body = text.length > maxChars ? `${text.slice(0, maxChars)}\n[… cut at ${maxChars} characters]` : text;
  return `${VERBATIM_START}\n${body}\n${VERBATIM_END}`;
}

// ---- The brief carrier (WCCA W4 spec §3.7 and §5, ADR-0091) -----------------------------------------------------------

/** How the shared rules reach the worker: in the brief itself (today), or in the cached system prompt. */
export type Carrier = BriefCarrier;

/** The size's workflow paragraphs, then the task. No shared rules: those are the rules block's (`system` carrier). */
export function orderBody(size: OrderSize, task: string, o?: RuleOpts): string {
  // Plan P2 2.1: with a per-SDK waiting line, it rides in the body (the shared block holds none).
  const wait = o?.wait ? `${waitLine(o.wait)}\n\n` : "";
  if (size === "quick") return `${QUICK_HEAD}${wait}The order:\n${task}`;
  if (size === "standard") return `${standardHead(o)}${wait}The order:\n${task}`;
  return bigHead(o) + wait + BIG_TAIL + task;
}

/** The dispatch preamble of an order's size with its task, as the `brief` carrier sends it (ADR-0072): byte for byte
 *  what `briefForSize` always returned. The shared paragraphs are one block; quick keeps its own short ones. */
export function sizedBrief(size: OrderSize, task: string, o?: RuleOpts): string {
  if (size === "quick") {
    return (
      QUICK_HEAD + QUICK_BASELINE_PARAGRAPH + SECURITY_PARAGRAPH + DELIVERY_PARAGRAPH + PUBLICATION_PARAGRAPH + FENCE_PARAGRAPH +
      QUICK_ASK_PARAGRAPH + quickAliveParagraph(o) + `The order:\n${task}`
    );
  }
  // Plan P2 2.1: with a per-SDK waiting line, it follows the block (which then holds none).
  const wait = o?.wait ? `${waitLine(o.wait)}\n\n` : "";
  if (size === "standard") return `${standardHead(o)}${standingRulesBlock(o)}\n\n${wait}The order:\n${task}`;
  return `${bigHead(o)}${standingRulesBlock(o)}\n\n${wait}${BIG_TAIL}${task}`;
}

export interface BriefParts {
  size: OrderSize;
  /** The lane or team text plus the task, as dispatch builds it. */
  task: string;
  /** The codebase-memory line. */
  codebaseLine?: string;
  /** The operator's own words section. */
  verbatim?: string;
  /** Fixed recovery context from the project's previous abnormal end. */
  recovery?: string;
  /** The context-handoff note. */
  handoff?: string;
  /** The notes block, or the held live notes on a kept resume. Carries its own trailing blank line. */
  notes?: string;
  /** The tools hint. Carries its own trailing blank line. */
  tools?: string;
  /** The memory snapshot. */
  memory?: string;
  /** The operator model (plan v2 L.4): the operator's stated preferences, own work on a fresh start only. */
  profile?: string;
  /** The verification section. */
  verification?: string;
  /** Plan P2 2.9 and v2 M.1 (ADR-0122): the context-pack line and the advisor line, only when the engine turned them on. */
  lead?: string;
  /** Codex `system` carrier only: the thread already holds the rules block in its history, so leave it out. */
  resumedCodexThread?: boolean;
}

export interface AssembledBrief {
  prompt: string;
  /** Claude `system` carrier only: the text appended to the system prompt. */
  systemAppend?: string;
}

/** The one brief assembly.
 *  - `brief`: today's dispatch bytes. Prefixes stack in the order they were added: the codebase-memory line, the handoff,
 *    the tools hint, the notes, the memory, then the sized brief, then verbatim, recovery and verification sections.
 *    `tools` and `notes` carry their own trailing blank line, as their builders always returned them.
 *  - `system`: the body (spec §5.2 order, each part once, a blank line between, a missing part leaves no gap). Claude gets
 *    the rules block as `systemAppend`; Codex gets it in front of the body on a new thread. */
export function assembleBrief(p: BriefParts, carrier: Carrier, provider: "claude" | "codex", o?: RuleOpts): AssembledBrief {
  if (carrier === "brief") {
    let out = sizedBrief(p.size, p.task, o);
    if (p.memory) out = `${p.memory}\n\n${out}`;
    if (p.profile) out = `${p.profile}\n\n${out}`;
    if (p.notes) out = p.notes + out;
    if (p.tools) out = p.tools + out;
    if (p.handoff) out = `${p.handoff}\n\n${out}`;
    if (p.codebaseLine) out = `${p.codebaseLine}\n\n${out}`;
    const after = [p.verbatim, p.recovery, p.verification, p.lead].filter((x): x is string => !!x);
    return { prompt: after.length > 0 ? `${out}\n\n${after.join("\n\n")}` : out };
  }
  const body = [orderBody(p.size, p.task, o), p.codebaseLine, p.verbatim, p.recovery, p.handoff, p.notes, p.tools, p.memory, p.profile, p.verification, p.lead]
    .filter((x): x is string => !!x)
    .map((x) => x.trimEnd())
    .join("\n\n");
  const block = standingRulesBlock(o);
  if (provider === "claude") return { prompt: body, systemAppend: block };
  return { prompt: p.resumedCodexThread ? body : `${block}\n\n${body}` };
}

// ---- The change-set leg section (WCCA W6 spec §9.2, ADR-0103) -----------------------------------------------------------

export const LEG_START = "## Change-set leg (Neo)";
export const LEG_END = "(end of the change-set leg)";

export interface LegSectionInput {
  id: number;
  title: string;
  kind: "additive" | "breaking";
  provider: string;
  seq: number;
  steps: number;
  role: LegRole;
  /** The target environments of the change-set, in order (named in the verification sentence). */
  envs: string[];
  /** The legs of earlier steps with what is live for them. Only their project, role and live short commits are named. */
  before: Array<{ project: string; role: LegRole; live: Array<{ env: string; sha?: string }> }>;
  /** The handoff file, relative to the leg's folder. Absent for a leg with no earlier step. */
  handoffPath?: string;
  maxChars: number;
}

const BEFORE_NAMED = 4;
const LEG_TITLE_MAX = 120;
const oneLine = (s: string, n: number): string => {
  const t = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const SERVES: Record<LegRole, string> = {
  provider: "serves the new form",
  expand: "serves the old and the new form",
  consumer: "uses the new form",
  contract: "has removed the old form",
};

/** The leg section appended after the verification section. Plain engine text: the title is flattened to one line and every
 *  other value is a number, a name or a pattern-checked path. Cut at `maxChars`, the end marker always kept. */
export function legSection(i: LegSectionInput): string {
  const envs = i.envs.length > 0 ? i.envs.join(" and ") : "its target environments";
  const lines = [
    LEG_START,
    `This order is step ${i.seq} of ${i.steps} of change-set cs-${i.id} "${oneLine(i.title, LEG_TITLE_MAX)}" (${i.kind} change to ${oneLine(i.provider, 80)}).`,
    `Your part: ${i.role}.`,
  ];
  const before = i.before.slice(0, BEFORE_NAMED).map((b) => {
    const live = b.live.map((l) => `${l.env}${l.sha ? ` (${l.sha.slice(0, 7)})` : ""}`);
    return `${oneLine(b.project, 80)} ${SERVES[b.role]}${live.length > 0 ? `; it is live in ${live.join(" and ")}` : "; it is not live yet"}`;
  });
  if (before.length > 0) lines.push(`Before you: ${before.join(". ")}.`);
  if (i.handoffPath) lines.push(`Read the handoff first: ${oneLine(i.handoffPath, 200)} (the contract change, and what you must prove).`);
  lines.push("Work as usual in this folder and commit locally. Do not push, merge or open a PR: each step is made live by the operator.");
  if (i.role === "consumer") lines.push(`Your verification runs your contract checks against the contract live in ${envs}.`);
  else if (i.role === "contract") lines.push("You remove the old form. Every consumer's live version is checked against your contract.");
  else lines.push(`Your verification compares your contract with the one live in ${envs}: it must not break it.`);
  if (i.role === "consumer") lines.push(`Questions about the change: project_notes ask to ${oneLine(i.provider, 80)}.`);
  lines.push("End with report.");
  const full = [...lines, LEG_END].join("\n");
  if (full.length <= i.maxChars) return full;
  const room = Math.max(0, i.maxChars - LEG_END.length - 3);
  return `${full.slice(0, room)}…\n${LEG_END}`;
}
