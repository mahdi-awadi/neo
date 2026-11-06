// Per-order brief sections (WCCA W1, spec §6.4 and §6.8, ADR-0085). Pure: text in, text out.
// Both sections are engine blocks: `history/extract.ts` strips them from the task history using the markers
// exported here. The verification section is appended after the brief when the project's mode is not `off`;
// the verbatim section carries the operator's own words when `verbatimOrder` is on.
import type { AcceptanceItem } from "./acceptance";
import type { RequiredKind, WorkKind } from "./verdict";
import type { Frozen } from "./verify-policy";

export const VERIFICATION_START = "## Verification (Neo)";
export const VERIFICATION_END = "(end of Neo's verification rules)";
export const VERBATIM_START = "## Operator's order (verbatim)";
export const VERBATIM_END = "(end of the operator's order)";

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
}

const ACCEPTANCE_WHO: Record<AcceptanceItem["kind"], string> = {
  "required-auto": "Neo checks",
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
  if (i.required.includes("captures")) {
    lines.push(
      `- UI: captures in .neo/evidence/${i.run}/ with captures.json: an \`after\` shot per locale (${i.locales.join(", ")}; ar is rtl), a \`before\` shot, console errors and failed requests. Numbers stay LTR.`,
    );
  }
  if (i.required.includes("migration")) lines.push("- Migration: set `migration.compat` (backward or forward_only) in `report`.");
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
