// N30. Offline trial gate. The candidate can select a lesson and cite corrections.
// The engine owns the text, verification records, evaluator and time limit. This
// module never dispatches, installs a skill, or changes policy or project files.
import { z } from "zod";
import { checkRuleProposal, type RuleCheckCtx } from "./corrections";
import { goldenFromRow, harnessKey, type GoldenEntry } from "./golden";
import type { LearnSkillsCfg } from "./learn-cfg";
import type { Ledger, ReplayRun } from "./ledger";
import { skillVerdict, trialCfgHash, type SkillVerdict } from "./skill-gate";
import { checkSkillDraft, type skillCandidates } from "./skill-proposals";

export const lessons = Object.freeze({
  "reproduce-first": "Reproduce the reported bug with a failing regression test before implementing the fix.",
  "check-callers": "Check the callers of a public interface before changing its signature.",
});
type Lesson = keyof typeof lessons;
export const suggestionSchema = z.strictObject({
  project: z.string().regex(/^[a-zA-Z0-9][\w.-]*$/), lesson: z.enum(["reproduce-first", "check-callers"]),
  evidence: z.array(z.number().int().positive()).min(2).max(100),
});
export interface CorrectionTrialDeps {
  ledger: Pick<Ledger, "goldenEntries" | "replayRunsByHarness" | "recordEvent">;
  review: RuleCheckCtx;
  /** Independent review of the correction references, outside the candidate input. */
  classified: ReadonlyMap<number, Lesson>;
  /** The verified, own-work-only examples from skillCandidates. */
  verified: Readonly<ReturnType<typeof skillCandidates>>;
  skills: LearnSkillsCfg;
  live: { sha: string; cfgHash: string };
  cohort: string;
  previous?: Lesson;
  now: () => number;
}

const normalizeBrief = (brief: string) => brief.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const none = (why: string): SkillVerdict => ({ result: "none", why });
const refuse = (refused: string) => ({ refused });

/** Evidence from the sealed grader only. Missing usage must never be counted as savings. */
function complete(r: ReplayRun): boolean {
  if (r.state !== "done" || !Number.isSafeInteger(r.tokens) || !(r.tokens! > 0) || !r.gradeJson) return false;
  try {
    const g = JSON.parse(r.gradeJson);
    return g.grade === r.grade && g.uncommitted === 0 && Array.isArray(g.checks)
      && g.checks.every((c: { ok: unknown }) => c.ok === true)
      && (r.grade === "pass" ? g.tests === "pass" : r.grade === "fail" && g.tests === "assertion_failure");
  } catch { return false; }
}

export function createCorrectionTrial(suggestion: unknown, d: CorrectionTrialDeps) {
  const parsed = suggestionSchema.safeParse(suggestion);
  if (!parsed.success) return refuse("expected only a project, reviewed lesson and correction IDs");
  const { project, lesson, evidence } = parsed.data;
  const { review, previous, ledger, cohort, now } = d;
  const { sha, cfgHash } = d.live;
  const expiresAt = review.now + review.cfg.probationDays * 86_400_000;
  if (previous === lesson || !Number.isSafeInteger(expiresAt) || now() < review.now || now() >= expiresAt) return refuse("no current trial");
  const rule = { file: `.claude/rules/${lesson}.md`, text: lessons[lesson] };
  const checked = checkRuleProposal({ project, kind: "rule_line", evidence, why: "Repeated operator correction", rule }, {
    ...review, cfg: { ...review.cfg, minOrders: Math.max(2, review.cfg.minOrders) },
  });
  if (!checked.ok) return refuse(checked.reason);
  const orders = new Set<string>(), todos = new Set<number>(), briefs = new Set<string>();
  let folder: string | undefined;
  for (const id of evidence) {
    const row = review.rows.get(id)!;
    const win = d.verified.find((w) => w.project === project && w.todoId === row.todoId && w.verifiedOrderId === row.orderId);
    if (!win || row.outcome || row.at > review.now || row.at < review.now - review.cfg.lookbackDays * 86_400_000
      || (row.folder && row.folder !== win.folder) || (folder && win.folder !== folder) || d.classified.get(id) !== lesson) {
      return refuse("correction needs a matching verified order in this review");
    }
    folder = win.folder;
    todos.add(win.todoId);
    for (const order of win.orderIds) orders.add(order);
    briefs.add(normalizeBrief(win.brief));
  }
  const text = [
    "---", `name: ${lesson}`, "description: Preserve the reviewed project workflow.", "scope: project", "---",
    "## When to use", "Before changing the affected behavior.", "## Steps", rule.text,
    "## Traps", "Preserve existing tests and verification requirements.",
  ].join("\n");
  const draft = checkSkillDraft(text, d.skills);
  if (!draft.ok) return refuse(draft.reason);
  const target = trialCfgHash(cfgHash, draft.slug, text);
  const candidate = Object.freeze({ project, slug: draft.slug, text, cfgHash: target });
  const record = (action: string, extra = {}) => ledger.recordEvent("correction_trial", {
    at: now(), folder, data: { project, from: previous ?? null, to: lesson, target, expiresAt, action, ...extra },
  });
  record("propose", { evidence, hash: checked.hash });

  function compare(): SkillVerdict {
    const entries: GoldenEntry[] = [];
    const builtAt = new Map<number, number>();
    for (const row of ledger.goldenEntries(cohort)) {
      if (row.project !== project) continue;
      const e = goldenFromRow(row);
      if (!e || e.folder !== folder || !e.orderIds.length || !e.brief.trim()) return none("missing held-out provenance");
      if (todos.has(e.todoId) || e.orderIds.some((id) => orders.has(id)) || briefs.has(normalizeBrief(e.brief))) {
        return none("training overlap in the held-out cohort");
      }
      const { baseRuns, headRuns } = e.overlay.proof;
      if (!baseRuns.length || baseRuns.length !== headRuns.length || !baseRuns.every((r) => r === e.overlay.baseClass)
        || !headRuns.every((r) => r === "pass")) return none("unproven held-out tests");
      entries.push(e);
      builtAt.set(e.todoId, Math.max(row.addedAt, e.overlay.proof.at));
    }
    const runs = ledger.replayRunsByHarness(cohort).filter((r) => r.startedAt !== undefined
      && r.startedAt >= (builtAt.get(r.todoId) ?? Infinity) && r.harnessSha === sha
      && (r.harnessCfg === cfgHash || r.harnessCfg === target));
    const balance = new Map<number, number>();
    for (const r of runs) {
      if (!complete(r)) return none("missing scores, check failure or unknown quota");
      balance.set(r.todoId, (balance.get(r.todoId) ?? 0) + (r.harnessCfg === target ? 1 : -1));
    }
    if (entries.some((e) => balance.get(e.todoId) !== 0)) return none("unpaired held-out evidence");
    return skillVerdict(entries, runs, harnessKey(sha, cfgHash), harnessKey(sha, target));
  }

  // The in-memory overlay is scoped to this evaluation. The private CLI rechecks
  // the evidence and the approved digest before presenting a rule on a later call.
  let state: "pending" | "review" | "active" | "closed" = "pending";
  function expire(): void {
    if (state !== "closed" && (now() >= expiresAt || now() < review.now)) {
      state = "closed";
      record("expire");
    }
  }
  return {
    candidate,
    evaluate(): SkillVerdict {
      expire();
      if (state !== "pending") return none("no pending trial");
      const score = compare();
      record("score", score);
      if (score.result !== "none") state = score.result === "won" ? "review" : "closed";
      return score;
    },
    review(action: "approve" | "reject", reviewer: string): boolean {
      expire();
      if (state !== "review" || !reviewer.trim() || (action !== "approve" && action !== "reject")) return false;
      if (action === "approve" && compare().result !== "won") return false;
      record(action, { reviewer });
      state = action === "approve" ? "active" : "closed";
      return true;
    },
    rule(scope: string): Lesson | undefined {
      expire();
      return scope === project ? (state === "active" ? lesson : previous) : undefined;
    },
    revert(): boolean {
      expire();
      if (state !== "active") return false;
      state = "closed";
      record("revert");
      return true;
    },
  };
}
