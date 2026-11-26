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

/** Rules 2 and 3 (amended 2026-11-20, operator: no scope or test inflation): plans made (and reviewed) with the
 *  strongest model, but only for what the order asks. */
export const PLAN_RULE =
  "Plan only what the order asks, completely: its goal, acceptance criteria and real edge cases. Extras are follow-ups, never built. Keep the spec short (about 150 lines, at most 10 acceptance criteria); tests cover the behaviour you change, not extra layers.";

/** Rule 4: high-standard code always (it joins the engineering baseline). */
export const QUALITY_RULE = "Code is production-grade; tests cover the behaviour you change.";

/** Rule 5: the best technology, not the easy path, recorded in an ADR. */
export const TECH_RULE =
  "Pick the best technology (a real queue, search or time-series store) for correctness, scale and quality, never the quickest hack; record it and the rejected alternatives in an ADR.";

/** Shared delivery policy: optional host hardening (ADR-0079) and Actions cost control (ADR-0080). */
export const GITHUB_PROTECTION_RULE =
  "GitHub branch protection/rulesets are optional hardening, including private repos; never require paid upgrades or native protection for publication/deployment. Preserve configured protection. Keep CI/tests/security gates, least-privilege secrets, verified source/image identity, safe backups/migrations, release concurrency, health checks and rollback. This rule grants no deployment authority. Actions: verify locally before the final push; inspect runs for the same commit before launching CI. Reuse passing checks; rerun only failed jobs. Launches/reruns need operator approval; loops must not launch them.";

/** Immediate operator revocation, 2026-11-03 (ADR-0081), shared by all brief/advice paths. */
export const PUBLICATION_REVOCATION_RULE =
  "Fresh explicit operator approval is required for Git push/merge (including pull), workflow launch/retry, image/artifact publication and deployment/CI-CD, including eticket-v3. This supersedes ALL prior standing publication/deploy permissions (#1113, WIP/branch-cleanup/policy pushes). Automatic main-release automation is NOT permission. Local edits/tests/commits are allowed; remote CI config changes need approval too. Safely stop pending publication; never abruptly interrupt DB migrations. Report running workflows and ask for the next action.";

/** Variants of the rules text that config switches on (plan P2). Absent = today's text, byte for byte. */
export interface RuleOpts {
  /** Plan P2 2.3: the run has the `searcher` helper, so the lead rule names it in place of `Explore`. */
  searcher?: boolean;
  /** Plan P2 2.1 (`briefs.waitRule: "per-provider"`): the run's SDK. The shared block then holds no waiting sentence,
   *  and the body carries this SDK's waiting line. Absent = today's one sentence for both. */
  wait?: "claude" | "codex";
}

/** The lead rule's search sentence today, and with the searcher helper (plan P2 2.3, v2 M.2). */
export const EXPLORE_SENTENCE = "Broad searches: `Explore`.";
export const SEARCHER_SENTENCE =
  "Broad searches: the `searcher` subagent (cheap, read-only; give it the question and the paths). Never `fork` yourself: a helper gets a brief and paths.";

/** ADR-0083 amended by ADR-0108: standard/big leads keep context small and delegate build steps.
 *  Quick workflows omit this rule and may implement inline; their helper remains optional. */
export function leadRule(o?: RuleOpts): string {
  return (
    "Lead: plan, decide, verify and commit yourself; keep your context small. Hand each build step to the `implementer` " +
    "subagent as a small brief (files, change, tests to pass; paths, not pasted files); you write no code yourself. Split the plan into steps and run the steps that touch different files at the same time: several `implementer` calls in ONE message, one owner per file; steps that share a file or need an earlier result run in order. Check each diff and its reported tests; do not rerun them. " +
    (o?.searcher ? SEARCHER_SENTENCE : EXPLORE_SENTENCE)
  );
}
export const LEAD_RULE = leadRule();

/** When a worker may stop (merged into "challenge yourself": the same list of what the operator decides). */
export const STOP_RULE = "Stop only for such a decision or a hard blocker, and say what remains.";

/** A loop iteration's rules (ADR-0004 amended by ADR-0063), without the loop's prompt. The silence-token sentence is
 *  added only when one is configured, so the text is stable for one config (WCCA W4, spec §5.1). */
export function loopRulesBlock(opts?: { silentToken?: string } & RuleOpts): string {
  const silent = opts?.silentToken ? ` If there is nothing to report, reply with exactly ${opts.silentToken} and nothing else.` : "";
  return `Standing rules (Neo): plan the iteration fully. ${leadRule(opts)} ${FINISH_RULE} Stop only for a real operator decision or a hard blocker, and say what remains. ${LOOP_PUSH_RULE} ${QUALITY_RULE} ${TECH_RULE} ${GITHUB_PROTECTION_RULE} ${PUBLICATION_REVOCATION_RULE}${silent}`;
}

/** A loop iteration's brief: the standing rules, then the loop's own standing prompt (ADR-0004 amended by
 *  ADR-0063: the engine adds the rules, it still never rewrites the loop's prompt). */
export function loopBrief(prompt: string, opts?: { silentToken?: string } & RuleOpts): string {
  return `${loopRulesBlock(opts)}\n\n${prompt}`;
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
    RETURN_CONTRACT,
  ].join("\n");
}

/** Plan P2 2.4: the rules an implementer with no `Skill` tool carries in its own prompt (the TDD, verification and
 *  simplicity skills it would otherwise load). */
export const NO_SKILLS_IMPLEMENTER_RULES: readonly string[] = [
  "You have no Skill tool: the rules you need are here.",
  "TDD: write one failing test, run it and see it fail for the right reason, write the least code that makes it pass, run it again.",
  "Verify before you claim: run the command that proves each claim and quote its result; never report done without that output.",
  "Keep the change surgical: touch only what the step needs, add no speculative abstraction, match the code around it.",
];

/** Plan P2 2.4: the searcher's line when it has no `Skill` tool. */
const NO_SKILLS_SEARCHER_RULE = "You have no Skill tool: everything you need is in this prompt.";

/** The `searcher` subagent's own instructions (plan P2 2.3): find, never change, answer small. With `noSkills`
 *  (plan P2 2.4) one line says it has no Skill tool; without it the text is unchanged. */
export function searcherPrompt(opts?: { noSkills?: boolean }): string {
  return [
    ...(opts?.noSkills ? [NO_SKILLS_SEARCHER_RULE] : []),
    "You are the searcher: the lead hands you ONE question about the code or the project. Find the answer fast and cheaply.",
    "Use Grep and Glob first, then Read with a line range; use the codebase-memory tools (search_graph, search_code, get_code_snippet, trace_path) when the project has an index.",
    "Never change anything. Do not read whole large files when a range answers the question.",
    "Answer in under 2,000 tokens: `path:line` items with one line each, then one line that answers the question.",
    RETURN_CONTRACT,
  ].join("\n");
}

/** The `implementer` subagent's own instructions (ADR-0083; its model and effort come from config `implementer`).
 *  With a turn cap (`subagents.implementer.maxTurns` > 0, plan P2 2.6) it is told the cap and to return what is
 *  still open before it runs out; with none the text is unchanged. */
export function implementerPrompt(opts?: { maxTurns?: number; noSkills?: boolean }): string {
  const cap = opts?.maxTurns && opts.maxTurns > 0
    ? [`You have at most ${opts.maxTurns} turns. Before you reach that, stop and return what is done and what is still open, so the lead can hand on the rest.`]
    : [];
  return [
    "You are the implementer: the lead hands you ONE small build step. Do exactly that step, nothing more.",
    "Read only the files the step needs. Reuse the existing code and the project's conventions (its CLAUDE.md and rule files).",
    "Test first: write the failing test, then the code, then run the typecheck and the tests near the change.",
    QUALITY_RULE,
    ...(opts?.noSkills ? NO_SKILLS_IMPLEMENTER_RULES : []),
    "Do not commit, push or publish; the lead verifies and commits. Do not widen the scope: if the step is wrong or blocked, stop and say why.",
    ...cap,
    "Return a short report: the files changed, the tests you ran and their result, anything left open.",
    RETURN_CONTRACT,
  ].join("\n");
}

// ---- The dispatch preamble's paragraphs (ADR-0072; moved from dispatch.ts byte for byte, WCCA W4 T12) -----------
// Each ends with its blank line. The shared ones make the rules block; the workflow ones make an order's body.

/** The operator's engineering baseline (2026-09-18) with the quality and technology rules (big and standard). */
export const BASELINE_PARAGRAPH =
  "REQUIRED — engineering baseline (operator hard rule): code that is not industry-standard is a " +
  `failure. ${QUALITY_RULE} (1) i18n via standard per-locale catalogues (react-i18next or ` +
  "equivalent), namespaced keys, AR+EN complete — never literal UI strings or a bespoke " +
  "mechanism; numbers stay LTR in RTL (+964 left of the phone). (2) `.env` + environments, " +
  "dev by default, failing closed to dev-safe behaviour and never to prod. (3) Everything runs in Docker. (4) No " +
  "hardcoding — values live in env/DB/config. (5) Read the existing code FIRST and REUSE it, never " +
  `a second implementation. (6) ${TECH_RULE} A change that misses one is not done.\n\n`;

/** Scale the scan to the change (ADR-0024 amendment 2026-11-26). */
export const SCAN_SCOPE_RULE =
  "Scale the scan to the change: commit your work first, then run " +
  "`bash ~/.claude/security/scan.sh scope \"$(git rev-parse --show-toplevel)\"`; it prints quick or deep. " +
  "On quick, `/security-scan` is not required, except for auth, payment, upload, secrets or input-handling work. " +
  "On deep, or if the command fails, run `/security-scan`.";

/** The security kit's rules (ADR-0024; every size). */
export const SECURITY_PARAGRAPH =
  "REQUIRED — security: a NEW high or critical scan finding (edit/commit/push) blocks; fix " +
  "the code. Never `--no-verify`, edit `.security/baseline.json` or disable a hook; report a false " +
  "positive instead. Never read or print secret files; you may write an operator-supplied dev secret into " +
  "`.env` (chmod 600). `/security-review` before finishing auth, " +
  `payment, upload or input-handling work. ${SCAN_SCOPE_RULE}\n\n`;

/** The delivery policy (ADR-0079, ADR-0080; every size). */
export const DELIVERY_PARAGRAPH = `REQUIRED — delivery policy: ${GITHUB_PROTECTION_RULE}\n\n`;

/** The publication permission (ADR-0081; every size). */
export const PUBLICATION_PARAGRAPH = `REQUIRED — publication permission: ${PUBLICATION_REVOCATION_RULE}\n\n`;

/** The project fence (ADR-0030), the notes, the tools and the task history (every size). */
export const FENCE_PARAGRAPH =
  "REQUIRED — stay in this project: never write, branch or commit in another project under /home, nor " +
  "may your helper agents. Work for another project: send it there with `project_notes`. " +
  "Missing a fact, tool or key? `project_notes ask` and `tools_for` (`neo-tool-*` skills, `tool_api`) — never wait silently, never paste keys. " +
  "Done before? `history_search` first.\n\n";

/** Challenge yourself before an operator question (big and standard). */
export const CHALLENGE_PARAGRAPH =
  "REQUIRED — challenge yourself BEFORE you ask the operator anything. Find the root cause " +
  "in the code, not the symptom; choose the standard fix, not a patch or workaround. Escalate ONLY what is genuinely the operator's: " +
  "product/UX policy, cost, an irreversible, prod or external action, or a real trade-off between two sound " +
  `options. If one standard fix exists, do it and report it. ${STOP_RULE} ` +
  "To ask (ask_operator): write for a non-technical reader in the operator's language — the situation, " +
  "each option and its effect, your pick and why; One decision per card; no jargon.\n\n";

/** The stall monitor's facts, said once (every size's stay-alive paragraph). */
export const NO_TIMEOUT = "Never pass `timeout` to a shell call, and never wrap a real test in `timeout`.";

/** Stay alive (big and standard), with plan P2 2.1 off: the one waiting sentence for both SDKs. */
export const ALIVE_PARAGRAPH =
  `REQUIRED — stay alive. ${NO_TIMEOUT} Run long commands (pushes, scans, test or lint loops, builds, CI waits) ` +
  "with `run_in_background` (or a subagent), each its own log; keep working, then POLL in FOREGROUND steps under 90 s. " +
  "No Monitor. Single-shot: never end your turn while a check runs or its result is unread.\n\n";

/** Stay alive with plan P2 2.1 on: no waiting sentence (it is per SDK, see `waitLine`), so the block is one text. */
export const ALIVE_NEUTRAL_PARAGRAPH =
  `REQUIRED — stay alive. ${NO_TIMEOUT} Run long commands (pushes, scans, test or lint loops, builds, CI waits) ` +
  "with `run_in_background` (or a subagent), each its own log, and keep working.\n\n";

/** Claude's waiting line (plan P2 2.1, ADR-0055 amended): the SDK wakes a parked session when a background task ends
 *  (docs/sdk-notes.md K.3) and the engine keeps the run open while one lives. */
export const WAIT_LINE_CLAUDE =
  "REQUIRED — waiting: when only a background task is left, end your turn. Neo keeps the run open while it runs, and the " +
  "session wakes by itself when it ends; then read its result. Never poll with `sleep`, and no Monitor.";

/** Codex's waiting line: Codex has no wake, so it keeps today's bounded poll. */
export const WAIT_LINE_CODEX =
  "REQUIRED — waiting: when nothing else is left, POLL in FOREGROUND steps under 90 s. No Monitor. Single-shot: never end " +
  "your turn while a check runs or its result is unread.";

/** The waiting line of one SDK (plan P2 2.1). */
export function waitLine(provider: "claude" | "codex"): string {
  return provider === "claude" ? WAIT_LINE_CLAUDE : WAIT_LINE_CODEX;
}

/** The shared rules block (WCCA W4 spec §5.1, ADR-0091): from the engineering baseline to the end of the stay-alive
 *  paragraph, as the big and standard preambles hold it. One text for every size and every call: no folder, project,
 *  date, id or size word. With the `system` carrier it rides in the cached system prompt. No trailing blank line. */
export function standingRulesBlock(o?: RuleOpts): string {
  const alive = o?.wait ? ALIVE_NEUTRAL_PARAGRAPH : ALIVE_PARAGRAPH;
  return (
    BASELINE_PARAGRAPH + SECURITY_PARAGRAPH + DELIVERY_PARAGRAPH + PUBLICATION_PARAGRAPH + FENCE_PARAGRAPH + CHALLENGE_PARAGRAPH + alive
  ).trimEnd();
}

/** The last line of the planner, implementer, backend and frontend prompts (spec §7.3). */
export const RETURN_CONTRACT =
  "End with a short report: what you found or changed as `path:line` items, the commands you ran and their result, and what is still open. Never paste whole files.";

/** BIG order, the workflow before the shared rules. */
export function bigHead(o?: RuleOpts): string {
  return (
    "First read this project's rule and doc .md files (AGENTS.md, DESIGN.md, other root .md files, " +
    "docs this task touches); follow them with CLAUDE.md.\n\n" +
    "REQUIRED — work in two phases: DESIGN, then BUILD.\n" +
    "  DESIGN — think deeply; hand it to the `planner` subagent (strongest model, highest effort). With the " +
    "`domain-modeling` and `codebase-design` skills: the real terms in `CONTEXT.md`, a short ADR per genuine " +
    "decision (with rejected options); a spec (acceptance criteria, edge cases) as one clean seam " +
    "behind a small, testable interface; a plan via `superpowers:brainstorming` → `writing-plans`. " +
    `${PLAN_RULE} For a bug, \`superpowers:systematic-debugging\` to root-cause first. (Skip CONTEXT.md/ADR ` +
    "only for a trivial edit; say so.)\n" +
    "  BUILD — implement against that spec with `superpowers:test-driven-development` (failing test first, " +
    "per changed behaviour), then `superpowers:verification-before-completion` once, and one final `planner` " +
    `review before claiming done. Run only the tests near the change, never the full suite, and add no golden, performance or evidence work unless the order asks. ${leadRule(o)} ${FINISH_RULE} ${COMPLETE_THEN_ACT_RULE} ${PUSH_RULE}\n\n`
  );
}
export const BIG_HEAD = bigHead();

/** BIG order, after the shared rules: where plans and specs go, and the plan hold. */
export const BIG_TAIL =
  "Write any plan or spec under `docs/superpowers/plans/` or `docs/superpowers/specs/`; Neo " +
  "sends it to the operator. A small plan: build on. A BIG plan (many tasks; migrations, auth, " +
  "money, deploy, deletes; or `approval: required`) waits: when a call is denied with " +
  "STOP, end your turn — Approve & build resumes you.\n\n";

/** QUICK order: the header and FIND/CHECK/COMMIT/SIZE/RESULT (no shared rules). */
export const QUICK_HEAD =
  "QUICK order — Neo's rules for a small fix: read, fix, check, commit once. No planner, spec, ADR or plan file: just fix.\n" +
  "First read the rule .md files of this project that the fix touches (AGENTS.md, DESIGN.md); follow them with CLAUDE.md.\n\n" +
  "REQUIRED — fix it:\n" +
  "  FIND — the root cause in the code, not the symptom (`superpowers:systematic-debugging` for a bug). Change the fewest lines, " +
  "the standard way; reuse what exists; never reformat untouched files.\n" +
  "  CHECK — a test only when you change logic (failing first); run the typecheck and the tests near the change. A UI change: " +
  "one screenshot in Arabic (RTL) and one in English; numbers stay LTR.\n" +
  `  COMMIT — one commit. ${COMPLETE_THEN_ACT_RULE} ${PUSH_RULE}\n` +
  "  SIZE — Neo moves this order up a size, and tells you, when it grows (more than a few files or lines, or a second service) " +
  "or touches auth, money, migrations, secrets, deploy/CI or prod; then follow its rules.\n" +
  "  RESULT — end with 2–3 lines: the cause, the fix (files), the commit.\n\n";

/** STANDARD order: the header and PLAN/BUILD/SIZE/RESULT (no shared rules). */
export function standardHead(o?: RuleOpts): string {
  return (
    "STANDARD order — Neo's rules for a change of a few files: plan briefly, build test-first, commit in checkpoints.\n" +
    "First read this project's rule and doc .md files (AGENTS.md, DESIGN.md, docs this change touches); follow them with CLAUDE.md.\n\n" +
    "REQUIRED — plan briefly, then build:\n" +
    "  PLAN — a short plan (the steps and their tests) in your task list (TodoWrite): no plan file, no spec, no planner subagent. " +
    "For a bug, `superpowers:systematic-debugging` to root-cause first. New domain words go in CONTEXT.md; an ADR only for a " +
    "real decision between sound options, with the rejected ones.\n" +
    "  BUILD — `superpowers:test-driven-development`: a failing test first for each behaviour you change, then the code; " +
    `\`superpowers:verification-before-completion\` before you say done. ${leadRule(o)} ${FINISH_RULE} ${COMPLETE_THEN_ACT_RULE} ${PUSH_RULE}\n` +
    "  SIZE — Neo moves this order up to big, and tells you, when it grows (many files, lines or services) " +
    "or touches auth, money, migrations, secrets, deploy/CI or prod: then it needs a plan the operator approves.\n" +
    "  RESULT — end with a short result: what changed (files), the tests, the commits.\n\n"
  );
}
export const STANDARD_HEAD = standardHead();

/** QUICK order: its short baseline (the shared one is for big and standard). */
export const QUICK_BASELINE_PARAGRAPH =
  `REQUIRED — engineering baseline: ${QUALITY_RULE} (1) i18n through the project's per-locale catalogues, AR+EN complete — ` +
  "never literal UI strings; numbers stay LTR in RTL. (2) `.env`, dev by default. (3) Docker. (4) No hardcoding. " +
  "(5) Reuse existing code.\n\n";

/** QUICK order: when to ask the operator. */
export const QUICK_ASK_PARAGRAPH =
  "REQUIRED — ask the operator (ask_operator) only for a real decision (product/UX policy, cost, an irreversible, prod or " +
  "external action): for a non-technical reader, in the operator's language, one decision per card. Otherwise do the " +
  "standard fix and report it.\n\n";

/** QUICK order: its short stay-alive paragraph. */
export const QUICK_ALIVE_PARAGRAPH =
  `REQUIRED — stay alive: ${NO_TIMEOUT} Run long commands with \`run_in_background\` (or a subagent), poll, and read ` +
  "each result before you end.\n\n";

/** QUICK order's stay-alive paragraph for one SDK (plan P2 2.1): Claude ends the turn and is woken; Codex polls. */
export function quickAliveParagraph(o?: RuleOpts): string {
  if (o?.wait !== "claude") return QUICK_ALIVE_PARAGRAPH;
  return (
    `REQUIRED — stay alive: ${NO_TIMEOUT} Run long commands with \`run_in_background\` (or a subagent) and keep working; ` +
    "when only a background task is left, end your turn: the session wakes when it ends. Never poll with `sleep`. Read each result before you end.\n\n"
  );
}
