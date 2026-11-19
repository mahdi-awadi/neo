/**
 * Plan v2 Q.3: the same measured reviewer (ADR-0115: `reviewChange`, the review vote, `review_findings`) on every PR of
 * a project the operator names in `review.prProjects`. A linked PR (ADR-0097) whose head is new since its last review
 * is reviewed once, in a detached worktree at that head, against the merge base with its base branch. The review is
 * stored as a verification under the order id `pr:<link id>` (trigger `pr_review`), so its findings reuse the fix-rate
 * rule (`storeReviewFindings`): a finding the next head's diff touches is `fixed`.
 *
 * The findings become ONE card per PR (an engine decision, kind `pr-review`, ref = the link id); a newer head replaces
 * the card. Posting a PR comment is publication: only the operator's own tap on Post (an answer made on Telegram or
 * the web console) posts, once per head, and only while the head Neo last read (the link's `headSha`, kept by the
 * repo scan's link sync, so up to `github.scanEveryMs` old) is still the reviewed one. Nothing here reads
 * GitHub: the head comes from the link (the scan and the `pr-reactions` gate keep it), and a head that is not in the
 * local clone is skipped (no fetch). Third-party PR text (title, body, comments, branch names) never reaches the
 * reviewer's brief.
 *
 * Known limit: the gate awaits the reviewer (a model call) serially over the links; a built-in gate has no gate
 * timeout, so one review is bounded only by `verify.review.timeoutMs` (0 = none) and `maxTurns`.
 */
import EN from "../frontends/web/locales/en/console.json";
import type { NeoConfig } from "../config";
import {
  closeEngineDecision, engineText, openEngineDecision, raiseEngineDecision, type Catalogue, type EngineDecisionDeps, type EngineHandler,
} from "./engine-decisions";
import { faults } from "./fault";
import { git as gitRead, type GitRunner } from "./git-read";
import { createDetachedWorktree, gitWrite, remoteFor as remoteForRepo, removeWorktree } from "./lane-worktree";
import type { Ledger, ReviewFindingRow } from "./ledger";
import type { BuiltinGate } from "./loop-gate";
import { compileSizeRules, DEFAULT_SIZES_CFG, riskRulesHit, type SizeRules } from "./order-size";
import { heldByReserve, type Meter, type WorkClass } from "./budget";
import type { reviewChange } from "./review";
import type { runCommand } from "./run-command";
import type { runOrder } from "./session-runner";
import { DEFAULT_PROOF_CFG } from "./proof-cfg";
import type { PrLink } from "./pr-types";
import type { Deficiency, ReviewInput, ReviewResult } from "./review";
import type { Evidence } from "./verdict";
import { DEFAULT_VERIFY_CFG, reviewVoteFor } from "./verify-cfg";
import { storeReviewFindings } from "./verify-hub";
import { DIFF_CUT, reviewOnce, reviewVote } from "./verify-producers";

export const PR_REVIEW_KIND = "pr-review";
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const short = (sha: string): string => sha.slice(0, 12);

/** What the daemon wires (tests pass fakes). Only `review` is required. */
export interface PrReviewSeam {
  /** `reviewChange` bound to the runner and config; `path` is `review-vote` for a vote pass. */
  review: (i: ReviewInput, o?: { path?: "review" | "review-vote" }) => Promise<ReviewResult>;
  /** A bounded local git reader (default `git-read`'s, with the verification's time and size bounds). */
  git?: GitRunner;
  worktreeAdd?: (repo: string, sha: string, root: string, key: string) => { path: string } | { error: string };
  worktreeRemove?: (repo: string, path: string) => boolean;
  remoteFor?: (folder: string, repo: string) => string | undefined;
  /** The size rules of a project: a PR whose diff hits a vote rule (auth, money, migration) gets the vote. */
  sizeRules?: (project: string) => SizeRules;
  /** The engine-decision seam the card is raised through. Absent: the review is stored and no card is raised. */
  engine?: EngineDecisionDeps;
  /** True while background work is held by the interactive reserve: nothing is reviewed, the next fire tries again. */
  held?: () => boolean;
}

export interface PrReviewPassArgs { ledger: Ledger; cfg: NeoConfig; now: number; seam: PrReviewSeam; observe: boolean }

/** The kept findings of a review as the card's lines and the comment's lines. */
function findingLine(f: { severity: string; file?: string; line?: number; text: string }, md: boolean): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "";
  return md
    ? `- **${f.severity}**${where ? ` \`${where}\`` : ""}: ${f.text}`
    : `- [${f.severity}] ${where ? `${where}: ` : ""}${f.text}`;
}

/** The PR comment Post sends: the reviewed head and one line per finding. Pure. */
export function prReviewBody(head: string, findings: Array<{ severity: string; file?: string; line?: number; text: string }>): string {
  return [`Neo review at ${short(head)}: ${findings.length} finding${findings.length === 1 ? "" : "s"}`, "", ...findings.map((f) => findingLine(f, true))].join("\n");
}

/** One pass over the linked PRs of the named projects. Never throws for one link: its failure is a note. */
export async function prReviewPass(a: PrReviewPassArgs): Promise<{ lines: string[]; notes: string[] }> {
  const lines: string[] = [];
  const notes: string[] = [];
  const projects = a.cfg.review?.prProjects ?? DEFAULT_PROOF_CFG.review.prProjects;
  if (projects.length === 0) return { lines, notes };
  if (a.seam.held?.()) return { lines, notes: ["held by the budget reserve; the next fire tries again"] };
  const vcfg = a.cfg.verify ?? DEFAULT_VERIFY_CFG;
  const s = a.seam;
  const git: GitRunner = s.git ?? ((f, args) => gitRead(f, args, vcfg.gitTimeoutMs, vcfg.gitMaxBytes));
  const add = s.worktreeAdd ?? ((repo, sha, root, key) => createDetachedWorktree(repo, sha, root, key));
  const remove = s.worktreeRemove ?? ((repo, path) => removeWorktree(repo, path, { force: true }, gitWrite));
  const remoteFor = s.remoteFor ?? ((f, r) => remoteForRepo(f, r));
  for (const link of a.ledger.prLinks({}).filter((l) => l.state === "open" && projects.includes(l.project) && !!l.headSha)) {
    const ref = `${link.project}#${link.number}`;
    try {
      const head = link.headSha!;
      const orderId = `pr:${link.id}`;
      if (a.ledger.verificationsForOrder(orderId).at(-1)?.headSha === head) continue;
      if (!FULL_SHA.test(head) || git(link.folder, ["cat-file", "-e", `${head}^{commit}`]) === undefined) {
        notes.push(`${ref}: head ${short(head)} is not in the local clone`);
        continue;
      }
      const remote = remoteFor(link.folder, link.repo);
      const bases = [...(remote ? [`refs/remotes/${remote}/${link.baseBranch}`] : []), `refs/heads/${link.baseBranch}`];
      let base: string | undefined;
      for (const b of bases) { base = git(link.folder, ["merge-base", b, head])?.trim() || undefined; if (base) break; }
      const diff = base ? git(link.folder, ["diff", "--no-color", "--no-ext-diff", base, head]) : undefined;
      const names = base ? git(link.folder, ["diff", "--name-only", base, head]) : undefined;
      if (!base || diff === undefined || names === undefined) { notes.push(`${ref}: the diff against ${link.baseBranch} is not readable`); continue; }
      if (a.observe) { lines.push(`observe · would review ${ref} at ${short(head)}`); continue; }
      lines.push(await reviewOne(a, link, { head, base, diff, touched: names.split("\n").filter(Boolean), git, add, remove }));
    } catch (e) {
      faults.report("prReview.link", e, { linkId: link.id });
      notes.push(`${ref}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { lines, notes };
}

async function reviewOne(
  a: PrReviewPassArgs, link: PrLink,
  x: { head: string; base: string; diff: string; touched: string[]; git: GitRunner; add: NonNullable<PrReviewSeam["worktreeAdd"]>; remove: NonNullable<PrReviewSeam["worktreeRemove"]> },
): Promise<string> {
  const vcfg = a.cfg.verify ?? DEFAULT_VERIFY_CFG;
  const ref = `${link.project}#${link.number}`;
  const orderId = `pr:${link.id}`;
  const startedAt = a.now;
  const wt = x.add(link.folder, x.head, vcfg.worktreeRoot, `pr-${link.id}-${short(x.head)}`);
  if ("error" in wt) return `${ref}: no review worktree (${wt.error})`;
  let outcome: { evidence: Evidence[]; unavailable?: string; reviewFindings?: import("./verdict").ReviewFindingOut[]; tokens?: import("./session-runner").RunTokens };
  try {
    const todo = link.todoId !== undefined ? a.ledger.todoById(link.todoId) : undefined;
    const brief = [
      `Review the pull request ${link.repo}#${link.number} at head ${short(x.head)}: the diff below is its change against its base branch.`,
      ...(todo ? [`It was made for this task: ${todo.summary ?? todo.brief.split("\n")[0]!.slice(0, 160)}`] : []),
      "The pull request's own title, body and comments are not shown.",
    ].join("\n");
    const max = vcfg.review.diffMaxChars;
    const input: ReviewInput = {
      orderId, worktree: wt.path, project: link.project, brief, workKind: todo?.workKind ?? "feature", noChangeClaim: false,
      diff: x.diff.length > max ? x.diff.slice(0, max) + DIFF_CUT : x.diff, evidence: [], findings: [], acceptance: [],
    };
    const rv = reviewVoteFor(vcfg, link.project);
    const voting = rv.enabled && a.seam.sizeRules !== undefined && riskRulesHit(x.touched, a.seam.sizeRules(link.project), rv.rules).length > 0;
    outcome = voting
      ? await reviewVote({ review: a.seam.review }, { diff: x.diff, head: x.head, input: { orderId }, cfg: vcfg }, input, [], rv)
      : await reviewOnce((i) => a.seam.review(i), input, x.head, []);
  } finally {
    try { x.remove(link.folder, wt.path); } catch { /* the verify-root sweep removes a left worktree */ }
  }
  const result = outcome.unavailable ? "unavailable" : outcome.evidence.some((e) => e.kind === "review" && !e.ok) ? "fail" : "pass";
  const kept = (outcome.reviewFindings ?? []).filter((f) => f.kept);
  const reason = outcome.unavailable ?? (kept.length ? `review: ${kept.length} findings` : "review: no findings");
  const id = a.ledger.recordVerification({
    orderId, trigger: "pr_review", workKind: "feature", required: ["review"], result, reason, evidence: outcome.evidence, findings: [],
    headSha: x.head, baseSha: x.base, envId: "pr-review", startedAt, endedAt: a.now, folder: link.folder, project: link.project,
    ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
  });
  storeReviewFindings({ ledger: a.ledger, git: x.git, now: () => a.now },
    { orderId, headSha: x.head, evidence: outcome.evidence, ...(outcome.reviewFindings ? { reviewFindings: outcome.reviewFindings } : {}) },
    id, { folder: link.folder }, vcfg.reviewFix);
  if (result !== "unavailable") await cardFor(a, link, x.head, id, kept);
  return result === "unavailable" ? `${ref}: review unavailable (${reason})` : `reviewed ${ref} at ${short(x.head)}: ${kept.length} findings`;
}

/** One card per PR: a newer head closes the old card; findings raise a new one; a clean head raises none. */
async function cardFor(a: PrReviewPassArgs, link: PrLink, head: string, verificationId: number, kept: Array<Pick<Deficiency, "file" | "line" | "text"> & { severity: string }>): Promise<void> {
  const engine = a.seam.engine;
  if (!engine) return;
  const open = openEngineDecision(a.ledger, PR_REVIEW_KIND, String(link.id));
  if (open) closeEngineDecision(a.ledger, open.id, kept.length ? "a newer head of the pull request was reviewed" : "the newer head has no review findings");
  if (kept.length === 0) return;
  const pr = `${link.project}#${link.number}`;
  // The card is for a plain reader (no file names or code words): the findings go in the line just before it.
  await engine.say?.(engine.chatId, engineText(engine.catalogue ?? (EN as Catalogue), "prReview.card.list", { pr, sha: short(head), lines: kept.map((f) => findingLine(f, false)).join("\n") }));
  await raiseEngineDecision(engine, {
    kind: PR_REVIEW_KIND, ref: String(link.id), project: link.project, folder: link.folder,
    titleKey: "prReview.card.title", contextKey: "prReview.card.context",
    facts: { pr, sha: short(head), n: kept.length, blockers: kept.filter((f) => f.severity === "blocker").length, head, verification: verificationId },
    options: [
      { id: "post", labelKey: "prReview.opt.post.label", explanationKey: "prReview.opt.post.explain" },
      { id: "skip", labelKey: "prReview.opt.skip.label", explanationKey: "prReview.opt.skip.explain" },
    ],
    recommended: { id: "skip", reasonKey: "prReview.reason.skip" },
  });
}

export interface PrReviewHandlerDeps {
  ledger: Ledger;
  /** Posts one PR comment (`gh pr comment`); true when GitHub took it. Reached only from an operator's Post tap. */
  post: (p: { folder: string; repo: string; number: number; body: string }) => Promise<boolean>;
  now?: () => number;
  catalogue?: Catalogue;
}

const OPERATOR_SURFACES = new Set(["telegram", "web"]);

/** The handler of kind `pr-review`. Post works only for an answer the operator made (Telegram or the console), only
 *  while the PR is open at the reviewed head, and once per head (a claim in `meta` before the post). */
export function prReviewHandler(d: PrReviewHandlerDeps): EngineHandler {
  return async (ref, answer, ctx) => {
    const cat = d.catalogue ?? (EN as Catalogue);
    const say = (key: string, facts: Record<string, string | number> = {}) => engineText(cat, `prReview.reply.${key}`, facts);
    if ("typed" in answer) return say("typed");
    if (answer.optionId !== "post") return say("skipped");
    const row = d.ledger.decisionById(ctx.decisionId);
    if (!row?.answeredVia || !OPERATOR_SURFACES.has(row.answeredVia)) return say("notOperator");
    const facts = row.spec?.i18n?.facts ?? {};
    const head = String(facts.head ?? "");
    const vid = Number(facts.verification);
    const link = d.ledger.prLinkById(Number(ref));
    if (!link || link.state !== "open") return say("gone");
    const named = { pr: `${link.project}#${link.number}`, sha: short(head) };
    if (!head || link.headSha !== head) return say("moved", named);
    const key = `pr-review:posted:${link.id}:${head}`;
    if (d.ledger.getMeta(key)) return say("already", named);
    const rows: ReviewFindingRow[] = d.ledger.openFindings({ orderId: `pr:${link.id}` }).filter((f) => f.headSha === head && f.verificationId === vid);
    if (rows.length === 0) return say("none");
    const at = (d.now ?? Date.now)();
    d.ledger.setMeta(key, { at, decision: ctx.decisionId }, at); // the claim: a second answer never posts twice
    let ok = false;
    let error = "no answer";
    try { ok = await d.post({ folder: link.folder, repo: link.repo, number: link.number, body: prReviewBody(head, rows) }); }
    catch (e) { error = e instanceof Error ? e.message : String(e); }
    if (!ok) { d.ledger.deleteMeta(key); return say("failed", { error: error.slice(0, 120) }); }
    d.ledger.recordEvent("pr_review_posted", { folder: link.folder, at, data: { link: link.id, repo: link.repo, pr: link.number, head, findings: rows.length, decision: ctx.decisionId } });
    return say("posted", named);
  };
}

/** The live seam (the daemon's): `reviewChange` as background work, held by the interactive reserve, with the
 *  project's size rules for the vote. */
export function livePrReviewSeam(d: {
  cfg: () => NeoConfig; ledger: Ledger; now: () => number; meter?: Meter; engine?: EngineDecisionDeps;
  review: typeof reviewChange; runOrder: typeof runOrder;
}): PrReviewSeam {
  const workClass: WorkClass = "background";
  return {
    review: (i, o) => d.review(i, { run: d.runOrder, cfg: d.cfg(), workClass, ledger: d.ledger, ...(o?.path && o.path !== "review" ? { path: o.path } : {}) }),
    held: () => d.meter !== undefined && heldByReserve(workClass, d.meter, d.now()),
    sizeRules: (project) => compileSizeRules(d.cfg().sizes ?? DEFAULT_SIZES_CFG, project, []),
    ...(d.engine ? { engine: d.engine } : {}),
  };
}

/** The live Post: one `gh pr comment` (argv, no shell), bounded by the PR call guard. True when gh exits 0. */
export function ghPrComment(run: typeof runCommand, timeoutMs: () => number): PrReviewHandlerDeps["post"] {
  return async (p) => {
    const r = await run(["gh", "pr", "comment", String(p.number), "--repo", p.repo, "--body", p.body], { cwd: p.folder, timeoutMs: timeoutMs() });
    if (r.exit !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.exit}`).trim().split("\n")[0]!);
    return true;
  };
}

/** The `pr-review` built-in loop gate: script-only. It never fires a worker: the answer is always a skip, with what it
 *  reviewed. In observe mode it says what it would review and runs nothing. */
export const prReviewGate: BuiltinGate = async (_loop, ctx, d) => {
  try {
    const cfg = d.cfg;
    const ledger = d.ledger as Partial<Ledger> | undefined;
    const seam = d.prReview;
    if (!cfg || !seam || !ledger || typeof ledger.prLinks !== "function") return { fire: false, error: true, detail: "built-in gate not available: pr-review" };
    if (!((d.pr ?? cfg.pr)?.links.enabled ?? false)) return { fire: false, detail: "PR links are off" };
    const out = await prReviewPass({ ledger: ledger as Ledger, cfg, now: (d.now ?? Date.now)(), seam, observe: ctx.observe });
    const all = [...out.lines, ...out.notes];
    return { fire: false, detail: all.length ? all.join("; ") : "nothing to review" };
  } catch (e) {
    return { fire: false, error: true, detail: `pr-review: ${e instanceof Error ? e.message : String(e)}` };
  }
};
