// Joins across operator-supplied provider exports. Never retain free text, user
// identities, untrusted URLs, log bodies, event identifiers or fingerprints.
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { schemaHash, verifySignedBody } from "./connections";
import type { ServicePlan, ServiceSummary } from "./service-adapters";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const id = z.number().int().positive();
const string = z.string().min(1).max(256);
const instant = z.iso.datetime();
const same = (ok: boolean) => { if (!ok) throw Error("mismatched signal"); };
function recent(time: string, at: number) {
  const elapsed = at - Date.parse(time);
  same(elapsed >= 0 && elapsed < 86_400_000);
}

// GitHub returns at most 100 records per API page. Never infer a positive
// outcome from a truncated page. The operator attests complete review history.
const repo = z.object({ id, full_name: string });
export const githubReviews = z.array(z.object({
  id, state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
  user: z.object({ id }), commit_id: sha, pull_request_url: string, submitted_at: instant.nullable().optional(),
})).max(100);

const pullTimeline = z.strictObject({
  pull: z.object({ number: id, url: string, state: z.literal("open"), draft: z.boolean(),
    base: z.object({ repo }), head: z.object({ repo, sha }) }),
  reviewsComplete: z.literal(true),
  reviews: githubReviews,
  checks: z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(z.object({
    id, url: string, head_sha: sha, status: z.enum(["queued", "in_progress", "completed", "pending", "requested", "waiting"]),
    conclusion: z.enum(["success", "failure", "timed_out", "cancelled", "action_required", "neutral", "skipped",
      "stale", "startup_failure"]).nullable(),
  })).max(100) }),
});

export function reviewDecision(reviews: z.infer<typeof githubReviews>, url: string, head: string, at: number,
  policy?: { include: (id: number) => boolean; recent: (submitted: number, at: number) => boolean; blockPreviousChanges: boolean }):
  { review: NonNullable<ServiceSummary["review"]>; decisionAt?: number } {
  const seen = new Set<number>(), latest = new Map<number, typeof reviews[number]>();
  for (const review of reviews) {
    same(review.pull_request_url === url && !seen.has(review.id));
    seen.add(review.id);
    if (review.state === "PENDING" || review.state === "COMMENTED") continue;
    const submitted = Date.parse(review.submitted_at ?? "");
    same(Number.isFinite(submitted) && submitted <= at);
    if (policy && !policy.include(review.user.id)) continue;
    const prior = latest.get(review.user.id);
    const previous = prior ? Date.parse(prior.submitted_at!) : -1;
    if (!prior || previous < submitted || (previous === submitted && review.id > prior.id))
      latest.set(review.user.id, review);
  }
  const decisions = [...latest.values()].filter(r => r.state !== "DISMISSED");
  const requested = decisions.some(r => r.state === "CHANGES_REQUESTED" && (policy?.blockPreviousChanges || r.commit_id === head));
  if (requested) return { review: "changes" };
  const approvals = decisions.filter(r => r.state === "APPROVED" && r.commit_id === head);
  const times = approvals.map(r => Date.parse(r.submitted_at!)).filter(time => !policy || policy.recent(time, at));
  return times.length ? { review: "approved", decisionAt: Math.max(...times) } : { review: decisions.length ? "stale" : "missing" };
}

export function joinReviews(plan: ServicePlan, run: unknown, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "github" || !t.pull) throw Error("missing pull");
  const { pull, reviews, checks } = pullTimeline.parse(record);
  const api = "https://api.github.com/repos/" + t.repository + "/";
  const runRepo = z.object({ repository: repo }).parse(run).repository;
  same(pull.number === t.pull && pull.url === api + "pulls/" + t.pull && pull.head.sha === plan.revision &&
    [pull.base.repo, pull.head.repo].every(r => r.id === runRepo.id && r.full_name === t.repository));
  summary.review = reviewDecision(reviews, pull.url, plan.revision, summary.observedAt).review;
  const seen = new Set<number>();
  same(checks.total_count === checks.check_runs.length);
  let failed = 0, pending = false, manual = !checks.total_count || pull.draft || summary.review !== "approved";
  for (const check of checks.check_runs) {
    same(!seen.has(check.id) && check.url === api + "check-runs/" + check.id &&
      check.head_sha === plan.revision && ((check.status === "completed") === (check.conclusion !== null)));
    seen.add(check.id);
    if (check.conclusion === null) pending = true;
    else if (["failure", "timed_out", "cancelled", "startup_failure"].includes(check.conclusion)) failed++;
    else if (check.conclusion !== "success") manual = true;
  }
  summary.checks = checks.total_count;
  summary.failedChecks = failed;
  if (failed || summary.state === "failed") summary.state = "failed";
  else if (summary.review === "changes") summary.state = "rejected";
  else if (manual) summary.state = "manual";
  else if (pending && summary.state === "healthy") summary.state = "pending";
}

const samples = z.strictObject({ issue: z.unknown().optional(), events: z.array(z.object({
  eventID: z.string().regex(/^[a-f0-9]{32}$/), projectID: string, groupID: string, dateCreated: instant,
  release: z.object({ version: sha }), fingerprints: z.array(string).min(1).max(16),
})).min(1).max(200) });
export function joinEvents(plan: ServicePlan, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "sentry" || !t.projectId) throw Error("missing Sentry project");
  const { events, issue } = samples.parse(record);
  const known = new Map<string, string>();
  for (const e of events) {
    recent(e.dateCreated, summary.observedAt);
    same(e.projectID === t.projectId && e.groupID === t.issueId && e.release.version === plan.revision);
    const group = schemaHash([plan.revision, e.fingerprints]);
    same(!known.has(e.eventID) || known.get(e.eventID) === group);
    known.set(e.eventID, group);
  }
  same(known.size <= summary.count);
  summary.events = known.size;
  summary.groups = new Set(known.values()).size;
  return issue;
}

const logSample = z.object({ nextPageToken: z.literal("").optional(), entries: z.array(z.object({
  insertId: string, timestamp: instant, severity: z.enum(["DEFAULT", "DEBUG", "INFO", "NOTICE", "WARNING",
    "ERROR", "CRITICAL", "ALERT", "EMERGENCY"]),
  resource: z.object({ type: z.literal("cloud_run_revision"), labels: z.object({
    project_id: string, location: string, service_name: string, revision_name: string,
  }) }),
})).min(1).max(200) });
export function joinLogs(plan: ServicePlan, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "cloud") throw Error("wrong service");
  const known = new Map<string, string>();
  for (const entry of logSample.parse(record).entries) {
    const l = entry.resource.labels;
    same(l.project_id === t.projectId && l.location === t.region && l.service_name === t.serviceId && l.revision_name === t.revisionId);
    recent(entry.timestamp, summary.observedAt);
    const k = schemaHash([entry.insertId, entry.timestamp]);
    same(!known.has(k) || known.get(k) === entry.severity);
    known.set(k, entry.severity);
  }
  summary.events = known.size;
  summary.errors = [...known.values()].filter(v => ["ERROR", "CRITICAL", "ALERT", "EMERGENCY"].includes(v)).length;
  if (summary.errors) summary.state = "failed";
}

// The team and commit are operator attestations. App ID and bundle come
// from the related App Store Connect resource and stay outside the summary.
const appleAppRef = z.object({ type: z.literal("apps"), id: string });
const appleApp = appleAppRef.extend({ attributes: z.object({ bundleId: string }) });
const appleTrace = z.strictObject({
  teamId: string, revision: sha, observedAt: id, url: string, response: z.unknown(),
});

export function joinAppleApp(plan: ServicePlan, raw: unknown, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "apple" || !t.identity) throw Error("missing Apple identity");
  const trace = appleTrace.parse(record);
  const age = summary.observedAt - trace.observedAt;
  same(age >= 0 && age < 86_400_000 && trace.teamId === t.identity.teamId && trace.revision === plan.revision);
  const api = "https://api.appstoreconnect.apple.com/v1/";
  let app: z.infer<typeof appleApp>;
  if ("phased" in t) {
    same(trace.url === api + "appStoreVersions/" + t.versionId + "?include=app");
    const version = z.object({
      data: z.object({ type: z.literal("appStoreVersions"), id: string,
        relationships: z.object({ app: z.object({ data: appleAppRef }) }) }),
      included: z.tuple([appleApp]), errors: z.never().optional(),
    }).parse(trace.response);
    app = version.included[0];
    same(version.data.id === t.versionId && version.data.relationships.app.data.id === app.id);
  } else {
    same(trace.url === api + "builds/" + t.build + "/app");
    app = z.object({ data: appleApp, errors: z.never().optional() }).parse(trace.response).data;
    if ("buildNumber" in t) {
      const build = z.object({ data: z.object({ relationships: z.object({
        app: z.object({ data: appleAppRef.optional() }).optional(),
      }).optional() }) }).parse(raw);
      const link = build.data.relationships?.app?.data;
      same(!link || link.id === app.id);
    }
  }
  same(app.id === t.identity.appId && app.attributes.bundleId === t.bundle);
  summary.appleAppMatched = true;
}

// Only the app, release and Git revision are operator-supplied. Each export
// row independently identifies its platform, bundle and build. Never persist IDs.
const crashSample = z.strictObject({
  app: string, release: string, revision: sha,
  events: z.array(z.object({
    event_id: string, issue_id: string, event_timestamp: instant,
    platform: z.enum(["ANDROID", "IOS"]), bundle_identifier: string,
    application: z.object({ build_version: string }),
    error_type: z.enum(["FATAL", "NON_FATAL", "ANR"]),
  })).min(1).max(200),
});

export function joinCrashlytics(plan: ServicePlan, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "firebase" || !t.crashlyticsBundle) throw Error("missing Firebase bundle");
  const sample = crashSample.parse(record);
  same(sample.app === t.app && sample.release === t.release && sample.revision === plan.revision);
  const known = new Map<string, string>(), issues = new Set<string>();
  const counts = { fatal: 0, nonfatal: 0, anr: 0 };
  for (const event of sample.events) {
    same(event.platform.toLowerCase() === t.app.split(":")[2] && event.bundle_identifier === t.crashlyticsBundle &&
      event.application.build_version === t.build);
    recent(event.event_timestamp, summary.observedAt);
    const signature = schemaHash([event.issue_id, event.event_timestamp, event.error_type]);
    const prior = known.get(event.event_id);
    if (prior) {
      same(prior === signature);
      continue;
    }
    known.set(event.event_id, signature);
    issues.add(event.issue_id);
    if (event.error_type === "FATAL") counts.fatal++;
    else if (event.error_type === "ANR") counts.anr++;
    else counts.nonfatal++;
  }
  summary.crashlytics = { issues: issues.size, ...counts };
  if (counts.fatal || counts.anr) summary.state = "failed";
}

// A manual projection of one complete day of Android vitals for the whole
// version. Track membership cannot identify a reporting cohort.
const dailyRate = z.strictObject({
  resource: string, versionCode: string, periodEnd: instant, complete: z.literal(true),
  metric: z.enum(["userPerceivedCrashRate", "userPerceivedAnrRate"]),
  fraction: z.string().regex(/^(?:0(?:\.\d{1,8})?|1(?:\.0{1,8})?)$/),
});
const bundles = z.object({ url: string, vitals: z.array(dailyRate).min(1).max(2).optional(), bundles: z.array(z.object({ versionCode: id,
  sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(100) });
export function joinBundle(plan: ServicePlan, record: unknown, summary: ServiceSummary) {
  const t = plan.target;
  if (t.service !== "play" || !t.bundleSha256) throw Error("missing bundle digest");
  const list = bundles.parse(record);
  same(list.url === plan.url.slice(0, plan.url.lastIndexOf("/tracks/")) + "/bundles");
  const versions = list.bundles.filter(item => String(item.versionCode) === t.versionCode);
  same(versions.length === 1 && versions[0]?.sha256 === t.bundleSha256);
  summary.bundleMatched = true;
  if (!list.vitals) return;
  const through = Date.parse(list.vitals[0]!.periodEnd);
  const age = summary.observedAt - through;
  same(age >= 0 && age < 7 * 86_400_000);
  const rates: NonNullable<ServiceSummary["vitals"]> = { through, versionCode: t.versionCode };
  for (const row of list.vitals) {
    const key = row.metric === "userPerceivedCrashRate" ? "crashRate" : "anrRate";
    same(row.resource === "apps/" + t.package + "/" + key + "MetricSet");
    same(row.versionCode === t.versionCode && Date.parse(row.periodEnd) === through);
    same(rates[key] === undefined);
    rates[key] = Number(row.fraction);
  }
  summary.vitals = rates;
}

// Meta signs the unmodified bytes of the POST, not the parsed JSON or its HTTP
// headers. The app's dedicated secret fingerprint and object ID must be pinned.
const request = z.strictObject({ app: string, body: z.string().min(1).max(32768), signature: string });
const payload = z.object({ object: string, app_id: string.optional(), entry: z.array(z.object({
  id: string, time: id, changes: z.array(z.object({ field: string })).min(1).max(64),
})).min(1).max(64) });
export function webhookKey(value: unknown) {
  const secret = z.string().regex(/^[a-zA-Z0-9._~+/-]{32,256}$/).parse(value);
  return createHash("sha256").update(secret).digest("hex");
}
function matchesWebhookKey(value: string, expected: string) {
  const digest = webhookKey(value);
  return timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(expected, "hex"));
}

export function metaEvent(plan: ServicePlan, raw: unknown, secret: string, now: number): ServiceSummary {
  try {
    const t = plan.target;
    if (t.service !== "meta" || !t.webhook) throw Error("missing pin");
    const { body, signature, app } = request.parse(raw);
    same(app === t.app && matchesWebhookKey(secret, t.webhook.keySha256) &&
      verifySignedBody(body, signature, secret));
    const event = payload.parse(JSON.parse(body));
    same(event.object === t.object && (!event.app_id || event.app_id === t.app));
    let observedAt = 0, count = 0;
    for (const entry of event.entry) {
      const observed = entry.time < 1_000_000_000_000 ? entry.time * 1000 : entry.time;
      same(entry.id === t.webhook.entryId && observed <= now && now - observed <= 300_000);
      const field = t.webhook.field;
      same(entry.changes.every(change => change.field === field));
      count += entry.changes.length;
      observedAt = Math.max(observedAt, observed);
    }
    return { service: "meta", graph: t.graph, environment: plan.identity.environment, revision: plan.revision,
      source: "webhook", binding: "mapped", count, observedAt,
      ...(t.renewAt ? { state: "manual", renewAt: Date.parse(t.renewAt) } : { state: "open" }) };
  } catch { throw Error("invalid or stale webhook"); }
}

const completion = z.object({
  action: z.literal("completed"), repository: repo, installation: z.object({ id }),
  workflow_run: z.object({ id, run_attempt: id, updated_at: instant, status: z.literal("completed"),
    repository: repo, head_repository: repo }).passthrough(),
});
export function githubEvent(plan: ServicePlan, raw: unknown, secret: string, now: number) {
  try {
    const t = plan.target;
    if (t.service !== "github" || !t.webhook) throw Error("missing pin");
    const { body, signature } = request.omit({ app: true }).parse(raw);
    same(matchesWebhookKey(secret, t.webhook.keySha256) &&
      verifySignedBody(body, signature, secret));
    const delivery = completion.parse(JSON.parse(body));
    const run = delivery.workflow_run;
    const observedAt = Date.parse(run.updated_at);
    same(String(delivery.installation.id) === t.webhook.installationId && delivery.repository.full_name === t.repository &&
      [run.repository, run.head_repository].every(r => r.id === delivery.repository.id && r.full_name === t.repository) &&
      observedAt <= now && now - observedAt <= 300_000);
    return { run, observedAt };
  } catch { throw Error("invalid or stale webhook"); }
}
