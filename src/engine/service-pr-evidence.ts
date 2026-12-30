import { z } from "zod";
import { checksOf } from "./pr-facts";
import { githubReviews, reviewDecision } from "./service-signals";
import { schemaHash } from "./connections";
import { commit, digits, ensure, repository } from "./service-shapes";
import type { ServiceSummary } from "./service-adapters";

const id = z.number().int().positive();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const bound = { workflowId: id, run: digits, attempt: id, policy: hash };
const subject = { ...bound, repository, pull: id, author: id };
const context = z.string().min(1).max(128).refine(name => name.trim() === name && !/[\p{Cc}\p{Cf}]/u.test(name));
export const prEvidenceTarget = z.discriminatedUnion("service", [
  z.strictObject({ ...subject, service: z.literal("githubPr") }),
  z.strictObject({ ...subject, service: z.literal("githubPrChecks"),
    contexts: z.array(context).min(1).max(20).refine(items => new Set(items).size === items.length) }),
  z.strictObject({ ...subject, service: z.literal("githubPrReviews"),
    reviewers: z.array(id).min(1).max(20).refine(items => new Set(items).size === items.length) }),
]);
export type PrEvidenceTarget = z.infer<typeof prEvidenceTarget>;
export const prEvidenceServices = ["githubPr", "githubPrChecks", "githubPrReviews"] as const;
export const prEvidenceSummary = z.strictObject({ run: digits, workflowId: id, policy: hash, subject: hash, decisionAt: z.number().int().positive().optional(), checksAt: z.number().int().positive().optional() });

export function isPrEvidenceTarget(t: { service: string }): t is PrEvidenceTarget {
  return t.service === "githubPr" || t.service === "githubPrChecks" || t.service === "githubPrReviews";
}

export const prEvidenceScope = (t: PrEvidenceTarget) => t.service === "githubPrChecks" ? "actions:read" : "pull_requests:read";

export function prEvidenceRoute(t: PrEvidenceTarget) {
  const repositoryPath = "/repos/" + t.repository;
  if (t.service === "githubPrChecks") return repositoryPath + `/actions/runs/${t.run}/attempts/${t.attempt}/jobs`;
  return repositoryPath + "/pulls/" + t.pull + (t.service === "githubPrReviews" ? "/reviews" : "");
}

const repo = z.object({ id, full_name: repository });
const pr = z.object({
  number: id, url: z.string().max(256), state: z.enum(["open", "closed"]), draft: z.boolean(), user: z.object({ id }),
  base: z.object({ repo }), head: z.object({ repo, sha: commit }),
});
const instant = z.iso.datetime().transform(Date.parse);
const job = z.object({
  id, run_id: id, run_attempt: id.optional(), run_url: z.string().max(256), head_sha: commit,
  name: context, status: z.enum(["queued", "in_progress", "completed", "waiting", "pending", "requested"]),
  conclusion: z.enum(["success", "failure", "timed_out", "cancelled", "action_required", "neutral", "skipped",
    "stale", "startup_failure"]).nullable(),
  completed_at: instant.nullable(),
});
const jobs = z.object({ total_count: z.number().int().nonnegative(), jobs: z.array(job).max(29) });
const recent = (at: number, now: number) => at > 0 && at <= now && now - at < 86_400_000;

type Projection = Pick<ServiceSummary, "state" | "binding"> & Partial<ServiceSummary>;

export function projectPrEvidence(t: PrEvidenceTarget, revision: string, raw: unknown, at: number): Projection {
  const { repository, pull, run, attempt, policy, author, workflowId } = t;
  const api = "https://api.github.com/repos/" + repository;
  const metadata = { run, workflowId, policy, subject: schemaHash([repository, pull, revision, workflowId, run, attempt, policy, author]) };
  const shared = { binding: "reported", issue: "#" + pull, runAttempt: attempt, prEvidence: metadata } as const;

  if (t.service === "githubPr") {
    const row = pr.parse(raw);
    ensure(row.number === pull && row.url === api + "/pulls/" + pull && row.head.sha === revision && row.user.id === author &&
      [row.base.repo, row.head.repo].every(r => r.full_name === repository && r.id === row.base.repo.id));
    return { ...shared, state: row.state === "closed" ? "resolved" : row.draft ? "manual" : "open" };
  }

  if (t.service === "githubPrReviews") {
    ensure(!t.reviewers.includes(author));
    const rows = githubReviews.max(29).parse(raw);
    const reviewers = new Set(t.reviewers);
    const decisions = reviewDecision(rows, api + "/pulls/" + pull, revision, at, {
      include: user => reviewers.has(user), recent, blockPreviousChanges: true,
    });
    const { review, decisionAt } = decisions;
    return { ...shared, review, state: review === "changes" ? "rejected" : review === "approved" ? "healthy" : "manual",
      prEvidence: { ...metadata, ...(decisionAt !== undefined && { decisionAt }) } };
  }

  const page = jobs.parse(raw);
  ensure(page.total_count === page.jobs.length && new Set(page.jobs.map(entry => entry.id)).size === page.jobs.length);
  for (const entry of page.jobs) {
    ensure(String(entry.run_id) === run && entry.run_url === api + "/actions/runs/" + run && entry.head_sha === revision &&
      (entry.run_attempt === undefined || entry.run_attempt === attempt) &&
      (entry.status === "completed" ? entry.conclusion !== null && entry.completed_at !== null && recent(entry.completed_at, at) :
        entry.conclusion === null && entry.completed_at === null));
  }
  const required = t.contexts.map(name => {
    const matches = page.jobs.filter(entry => entry.name === name);
    ensure(matches.length === 1);
    return matches[0]!;
  });
  const states = checksOf(page.jobs);
  const failedChecks = states.filter(entry => entry.state === "failure" || entry.state === "cancelled").length;
  const state = failedChecks ? "failed" : states.every(entry => entry.state === "success") ? "healthy" :
    states.some(entry => entry.state === "pending") ? "pending" : "manual";
  const checksAt = state === "healthy" ? Math.min(...required.map(entry => entry.completed_at!)) : undefined;
  return { ...shared, checks: required.length, failedChecks, state,
    prEvidence: { ...metadata, ...(checksAt !== undefined && { checksAt }) } };
}
