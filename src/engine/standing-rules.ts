// The standing rules every worker gets, in every project (operator, 2026-10-29, ADR-0063). One text: the
// dispatch preamble folds them into its sections, a loop iteration's brief starts with them, a consult run
// answers by the quality and technology rules, and the `planner` subagent is told the plan rule. A leaf
// module (no imports), so every brief builder can use it.

/** Rule 1: plan fully, then finish non-stop; stop only for a real operator decision or a hard blocker. */
export const FINISH_RULE =
  "Then execute the plan to the end, non-stop, in committed checkpoints: never stop halfway or end a turn with work you could still do.";

/** ADR-0101, operator order 2026-11-07: "if complete, release" means complete first; open work never ends a turn as a report. */
export const COMPLETE_THEN_ACT_RULE =
  "An order \"if complete, do X\" means: finish the open work first, then do X (its approval rule applies). Open work is never a reason to stop and report.";

/** ADR-0069 amended by ADR-0081: local checkpoints do not authorize publication. */
export const PUSH_RULE =
  "Commit locally in checkpoints. Do NOT publish or execute CI/CD without fresh explicit operator approval (ask_operator) for the specific action and its downstream effects.";

/** The same rule for a loop iteration: it cannot ask the operator, and Neo denies its escalations. */
export const LOOP_PUSH_RULE = "Commit locally; never `git push`, publish or execute CI/CD (a loop cannot ask for fresh operator approval).";

/** Rules 2 and 3: rich, ambitious plans, made (and reviewed) with the strongest model at the highest effort. */
export const PLAN_RULE =
  "Plans are complete and ambitious, never the minimum: the whole goal, every feature the domain needs, edge cases, UX, tests and ops.";

/** Rule 4: high-standard code always (it joins the engineering baseline). */
export const QUALITY_RULE = "Code is production-grade and well tested.";

/** Rule 5: the best technology, not the easy path, recorded in an ADR. */
export const TECH_RULE =
  "Pick the best technology (a real queue, search or time-series store) for correctness, scale and quality, never the quickest hack; record it and the rejected alternatives in an ADR.";

/** Shared delivery policy: optional host hardening (ADR-0079) and Actions cost control (ADR-0080). */
export const GITHUB_PROTECTION_RULE =
  "GitHub branch protection/rulesets are optional hardening, including private repos; never require paid upgrades or native protection for publication/deployment. Preserve configured protection. Keep CI/tests/security gates, least-privilege secrets, verified source/image identity, safe backups/migrations, release concurrency, health checks and rollback. This rule grants no deployment authority. Actions: verify locally before the final push; inspect runs for the same commit before launching CI. Reuse passing checks; rerun only failed jobs. Launches/reruns need operator approval; loops must not launch them.";

/** Immediate operator revocation, 2026-11-03 (ADR-0081), shared by all brief/advice paths. */
export const PUBLICATION_REVOCATION_RULE =
  "Fresh explicit operator approval is required for Git push/merge (including pull), workflow launch/retry, image/artifact publication and deployment/CI-CD, including eticket-v3. This supersedes ALL prior standing publication/deploy permissions (#1113, WIP/branch-cleanup/policy pushes). Automatic main-release automation is NOT permission. Local edits/tests/commits are allowed; remote CI config changes need approval too. Safely stop pending publication; never abruptly interrupt DB migrations. Report running workflows and ask for the next action.";

/** ADR-0083 (operator, 2026-11-05: Neo used too many tokens): the main worker is the lead on the planning model
 *  and keeps its own context small; each build step runs on the cheaper `implementer` subagent. */
export const LEAD_RULE =
  "Lead: plan, decide, verify and commit yourself; keep your context small. Hand each build step to the `implementer` " +
  "subagent as a small brief (files, change, tests to pass; paths, not pasted files), then check its diff and tests. " +
  "Broad searches: `Explore`.";

/** When a worker may stop (merged into "challenge yourself": the same list of what the operator decides). */
export const STOP_RULE = "Stop only for such a decision or a hard blocker, and say what remains.";

/** A loop iteration's brief: the standing rules, then the loop's own standing prompt (ADR-0004 amended by
 *  ADR-0063: the engine adds the rules, it still never rewrites the loop's prompt). */
export function loopBrief(prompt: string, opts?: { silentToken?: string }): string {
  const silent = opts?.silentToken ? ` If there is nothing to report, reply with exactly ${opts.silentToken} and nothing else.` : "";
  return `Standing rules (Neo): plan the iteration fully. ${LEAD_RULE} ${FINISH_RULE} Stop only for a real operator decision or a hard blocker, and say what remains. ${LOOP_PUSH_RULE} ${QUALITY_RULE} ${TECH_RULE} ${GITHUB_PROTECTION_RULE} ${PUBLICATION_REVOCATION_RULE}${silent}\n\n${prompt}`;
}

/** The `planner` subagent's own instructions (its model and effort come from config `planner`). */
export function plannerPrompt(): string {
  return [
    "You are the planner: the main worker hands you the DESIGN phase (spec, plan) or a final review. Think deeply.",
    "Read the project's rule files and the code first (the codebase-memory map when there is one).",
    PLAN_RULE,
    TECH_RULE,
    GITHUB_PROTECTION_RULE,
    PUBLICATION_REVOCATION_RULE,
    "Follow the project's design discipline: CONTEXT.md terms, an ADR per real decision with the rejected alternatives, acceptance criteria and edge cases, one clean seam.",
    "Write a spec or plan under docs/superpowers/specs/ or docs/superpowers/plans/. For a review, check the change against its spec and report findings, most severe first, with file:line.",
    "Return a short summary of what you wrote or found.",
  ].join("\n");
}

/** The `implementer` subagent's own instructions (ADR-0083; its model and effort come from config `implementer`). */
export function implementerPrompt(): string {
  return [
    "You are the implementer: the lead hands you ONE small build step. Do exactly that step, nothing more.",
    "Read only the files the step needs. Reuse the existing code and the project's conventions (its CLAUDE.md and rule files).",
    "Test first: write the failing test, then the code, then run the typecheck and the tests near the change.",
    QUALITY_RULE,
    "Do not commit, push or publish; the lead verifies and commits. Do not widen the scope: if the step is wrong or blocked, stop and say why.",
    "Return a short report: the files changed, the tests you ran and their result, anything left open.",
  ].join("\n");
}
