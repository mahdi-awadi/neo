// Read-only provider projections. A response is untrusted data, never an instruction or a release approval.
import { githubEvent, metaEvent, joinAppleApp, joinBundle, joinCrashlytics, joinEvents, joinLogs, joinReviews } from "./service-signals";
import { findSecret } from "./secret-patterns";
import { z } from "zod";
import { connectionIdentity, connectionSettings, schemaHash, type ConnectionRequest } from "./connections";

import { maximumOperationQuantity, observationHash, observationImage, operationSignal } from "./service-operations-metrics";
import { isPrEvidenceTarget, prEvidenceRoute, prEvidenceScope, prEvidenceSummary, prEvidenceServices, prEvidenceTarget, projectPrEvidence } from "./service-pr-evidence";
import { priorityRoute, priorityScope, priorityTarget, projectPriority } from "./service-priority";
import { commit, digits, ensure, repository, sampledTime, segment } from "./service-shapes";

const bundle = z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/).max(180);
const reference = z.string().regex(/^[A-Z][A-Z0-9_-]{0,25}-[A-Z0-9]{1,9}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const graph = z.string().regex(/^v[1-9]\d?\.0$/);
const track = segment.refine(value => !findSecret(value));
const appleIdentity = z.strictObject({ appId: digits, teamId: z.string().regex(/^[A-Z0-9]{10}$/) });
const appleTarget = { service: z.literal("apple"), bundle, identity: appleIdentity.optional() };
const buildId = z.union([digits, z.uuid()]);
const appBuild = { ...appleTarget, build: buildId };
const link = z.discriminatedUnion("service", [
  z.strictObject({ service: z.literal("github"), repository, number: z.number().int().positive() }),
  z.strictObject({ service: z.literal("linear"), workspace: segment, identifier: reference }),
]);
const target = z.union([
  priorityTarget, prEvidenceTarget,
  z.strictObject({ service: z.literal("github"), repository, run: digits, pull: z.number().int().positive().optional(),
    webhook: z.strictObject({ keySha256: digest, installationId: digits }).optional() }),
  z.strictObject({ service: z.literal("cloud"), projectId: segment, region: segment, serviceId: segment, revisionId: segment }),
  z.strictObject({ service: z.literal("firebase"), projectNumber: digits,
    app: z.string().regex(/^1:[1-9]\d{0,18}:(android|ios):[a-f0-9]{1,64}$/), release: segment, build: segment, crashlyticsBundle: bundle.optional() }),
  z.strictObject({ service: z.literal("play"), package: bundle, track, versionCode: digits, edit: segment, bundleSha256: digest.optional() }),
  z.strictObject({ ...appBuild, buildNumber: segment }), z.strictObject({ ...appBuild, review: z.literal(true) }),
  z.strictObject({ ...appBuild, groups: z.literal(true) }),
  z.strictObject({ ...appleTarget, versionId: segment, phased: z.literal(true) }),
  z.strictObject({ service: z.literal("meta"), graph, app: digits, object: segment, renewAt: z.iso.datetime().optional(),
    webhook: z.strictObject({ keySha256: digest, entryId: digits, field: segment }).optional() }),
  z.strictObject({ service: z.literal("sentry"), projectSlug: segment, projectId: digits.optional(), issueId: digits, shortId: reference, link: link.optional() }),
]);
const selection = connectionIdentity.extend({ account: segment, credentialRef: z.string(), scope: z.string(), revision: commit, target }).strict();
type Target = z.infer<typeof target>;

function route(t: Target): [string, string, string] {
  switch (t.service) {
    case "github": return ["api.github.com", "/repos/" + t.repository + "/actions/runs/" + t.run, "v1"];
    case "cloud": return ["run.googleapis.com",
      `/v2/projects/${t.projectId}/locations/${t.region}/services/${t.serviceId}/revisions/${t.revisionId}`, "v2"];
    case "firebase": return ["firebaseappdistribution.googleapis.com",
      `/v1/projects/${t.projectNumber}/apps/${t.app}/releases/${t.release}`, "v1"];
    case "play": return ["androidpublisher.googleapis.com",
      `/androidpublisher/v3/applications/${t.package}/edits/${t.edit}/tracks/${t.track}`, "v3"];
    case "apple": return ["api.appstoreconnect.apple.com",
      "phased" in t ? "/v1/appStoreVersions/" + t.versionId + "/appStoreVersionPhasedRelease" :
      "/v1/builds/" + t.build + ("review" in t ? "/betaAppReviewSubmission" : "groups" in t ? "/betaGroups" : ""), "v1"];
    case "meta": return ["graph.facebook.com", `/${t.graph}/${t.app}/subscriptions`, t.graph];
    case "sentry": return ["sentry.io", "/api/0/issues/" + t.issueId + "/", "v0"];
    default: return isPrEvidenceTarget(t) ? ["api.github.com", prEvidenceRoute(t), "v1"] : priorityRoute(t);
  }
}

/** One operator-pinned subject per connection. The only request is a GET to a fixed HTTPS origin. */
export function servicePlan(raw: unknown) {
  const parsed = selection.safeParse(raw);
  if (!parsed.success) throw Error("invalid service selection");
  const { target, revision, account, scope, credentialRef, ...identity } = parsed.data;
  if (target.service === "firebase" && target.app.split(":")[1] !== target.projectNumber) throw Error("invalid service selection");
  if (target.service === "githubPrReviews" && target.reviewers.includes(target.author)) throw Error("invalid service selection");
  const minimumScope = isPrEvidenceTarget(target) ? prEvidenceScope(target) : priorityScope(target.service);
  if (minimumScope !== undefined && scope !== minimumScope) throw Error("invalid service selection");
  const [host, path, version] = route(target);
  const request: ConnectionRequest = { ...identity, action: "evidence",
    schemaHash: schemaHash({ format: 1, ...parsed.data }) };
  const descriptor = connectionSettings.safeParse({
    ...identity, provider: target.service, account, version, endpoint: "https://" + host, credentialRef,
    scopes: [scope], maxCostMicros: 0, maxCallsPerMinute: 1,
    actions: [{ name: request.action, method: "GET", path, scope, schemaHash: request.schemaHash, costMicros: 0 }],
  });
  if (!descriptor.success) throw Error("invalid service selection");
  return { identity, target, revision, connection: descriptor.data, request, url: descriptor.data.endpoint + path };
}
export type ServicePlan = ReturnType<typeof servicePlan>;
export function needsServiceExport(t: ServicePlan["target"]) {
  return !!(("webhook" in t && t.webhook) || (t.service === "play" && t.bundleSha256) ||
    (t.service === "firebase" && t.crashlyticsBundle) || (t.service === "apple" && t.identity));
}
const bounded = z.number().int().nonnegative().max(200);
// Only numeric build labels are suitable for the operator view. Other
// identifiers are checked for a match but remain private.
const buildNumber = z.string().max(32).regex(/^\d{1,12}(?:\.\d{1,12}){0,3}$/);
const fraction = z.number().min(0).max(1);
export const summarySchema = z.strictObject({
  service: z.enum(["github", "cloud", "firebase", "play", "apple", "meta", "sentry",
    ...prEvidenceServices, "githubIssue", "coolify", "cloudflare", "temporal", "grafana", "tempo", "loki", "docker", "postgres", "clickhouse", "redis", "operations"]),
  environment: connectionIdentity.shape.environment, revision: commit,
  state: z.enum(["failed", "pending", "healthy", "halted", "rejected", "open", "resolved", "manual"]),
  count: z.number().int().positive(), issue: z.union([reference, z.string().regex(/^#[1-9]\d{0,15}$/)]).optional(),
  prEvidence: prEvidenceSummary.optional(), workflowId: z.number().int().positive().optional(),
  runAttempt: z.number().int().positive().optional(),
  review: z.enum(["approved", "changes", "missing", "stale"]).optional(), checks: bounded.optional(), failedChecks: bounded.optional(),
  events: bounded.optional(), groups: bounded.optional(), errors: bounded.optional(),
  graph: graph.optional(), subscriptionActive: z.boolean().optional(), renewAt: z.number().int().positive().optional(), track: track.optional(),
  buildNumber: buildNumber.optional(), versionCode: digits.optional(), rolloutFraction: fraction.optional(),
  crashlytics: z.strictObject({ issues: bounded, fatal: bounded, nonfatal: bounded, anr: bounded }).optional(),
  appleAppMatched: z.literal(true).optional(),
  appleStage: z.enum(["processing", "expired", "betaReview"]).optional(),
  vitals: z.strictObject({
    through: z.number().int().positive(), versionCode: digits,
    crashRate: z.number().min(0).max(1).optional(), anrRate: z.number().min(0).max(1).optional(),
  }).refine(v => v.crashRate !== undefined || v.anrRate !== undefined).optional(),
  bundleMatched: z.literal(true).optional(), phasedDay: z.number().int().min(0).max(7).optional(), betaGroups: bounded.optional(),
  signal: z.union([z.enum(["overdue", "scheduled", "connections", "lastSeen", "http5xx", "spanErrors", "dashboard"]), operationSignal]).optional(),
  capture: observationHash.optional(), imageDigest: observationImage.optional(),
  value: z.number().nonnegative().max(maximumOperationQuantity).optional(), limit: z.number().nonnegative().max(maximumOperationQuantity).optional(), sampledAt: sampledTime.optional(),
  observedAt: z.number().int().positive(), source: z.enum(["read", "import", "webhook"]), binding: z.enum(["mapped", "reported"]),
});
export type ServiceSummary = z.infer<typeof summarySchema>;
type State = ServiceSummary["state"];
const text = z.string().max(256);
const repoId = z.number().int().positive();
const repo = z.object({ full_name: repository, id: repoId.optional() });
function status(value: string, states: Record<string, State>): State {
  ensure(Object.hasOwn(states, value));
  return states[value]!;
}
function one<T>(items: T[], matches: (item: T) => boolean): T {
  const found = items.filter(matches);
  ensure(found.length === 1);
  return found[0]!;
}

function projectResponse(plan: ServicePlan, raw: unknown, observedAt: number): Pick<ServiceSummary, "state" | "binding"> & Partial<ServiceSummary> {
  const { target: t, revision } = plan;
  switch (t.service) {
    case "github": {
      const run = z.object({ id: z.number().int().positive(), run_attempt: z.number().int().positive().optional(), head_sha: commit, workflow_id: repoId.optional(), repository: repo, head_repository: repo,
        pull_requests: z.array(z.object({ number: z.number().int(),
          head: z.object({ sha: commit, repo: z.object({ id: repoId }).optional() }) })).max(100),
        status: text, conclusion: text.nullable() }).parse(raw);
      ensure(String(run.id) === t.run && run.repository.full_name === t.repository &&
        run.head_repository.full_name === t.repository && run.head_sha === revision);
      // A pull_request_target run can execute against the base even though the incoming PR is a fork.
      ensure(run.head_repository.id === run.repository.id &&
        run.pull_requests.every(p => !p.head.repo || p.head.repo.id === run.repository.id));
      ensure((run.status === "completed") === (run.conclusion !== null));
      if (t.pull) one(run.pull_requests, p => p.number === t.pull && p.head.sha === revision);
      const state = run.status === "completed" ? status(run.conclusion ?? "", {
        success: "healthy", failure: "failed", timed_out: "failed", cancelled: "failed", action_required: "manual",
        neutral: "manual", skipped: "manual", stale: "manual", startup_failure: "failed",
      }) : status(run.status, { requested: "pending", queued: "pending", pending: "pending", in_progress: "pending", waiting: "pending" });
      return { binding: "reported", state, ...(run.run_attempt && { runAttempt: run.run_attempt }),
        ...(run.workflow_id && { workflowId: run.workflow_id }), ...(t.pull && { issue: "#" + t.pull }) };
    }
    case "cloud": {
      const r = z.object({ name: text, labels: z.object({ "commit-sha": commit }),
        conditions: z.array(z.object({ type: text, state: text })).max(100) }).parse(raw);
      ensure("/v2/" + r.name === route(t)[1] && r.labels["commit-sha"] === revision);
      const ready = one(r.conditions, c => c.type === "Ready");
      return { binding: "reported", state: status(ready.state, {
        CONDITION_SUCCEEDED: "healthy", CONDITION_FAILED: "failed", CONDITION_PENDING: "pending", CONDITION_RECONCILING: "pending",
      }) };
    }
    case "firebase": {
      const r = z.object({ name: text, buildVersion: text }).parse(raw);
      ensure("/v1/" + r.name === route(t)[1] && r.buildVersion === t.build);
      // App Distribution reports release availability, not the result of a tester's review.
      return { binding: "mapped", state: "manual", buildNumber: buildNumber.safeParse(t.build).data };
    }
    case "play": {
      const track = z.object({ track: text, releases: z.array(z.object({ status: text, versionCodes: z.array(digits).max(100), userFraction: z.unknown().optional() })).max(100) }).parse(raw);
      ensure(track.track === t.track);
      const release = one(track.releases, r => r.versionCodes.includes(t.versionCode));
      return { binding: "mapped", track: t.track, versionCode: t.versionCode,
        rolloutFraction: fraction.optional().parse(release.userFraction),
        state: status(release.status, { draft: "manual", inProgress: "pending", halted: "halted", completed: "healthy" }) };
    }
    case "apple": {
      if ("phased" in t) {
        const { data } = z.object({ data: z.object({ type: z.literal("appStoreVersionPhasedReleases"), id: segment,
          attributes: z.object({ phasedReleaseState: text, currentDayNumber: z.number().int().min(0).max(7) }),
          relationships: z.object({ appStoreVersion: z.object({ data: z.object({ id: segment }) }) }).optional() }) }).parse(raw);
        ensure(!data.relationships || data.relationships.appStoreVersion.data.id === t.versionId);
        return { binding: "mapped", phasedDay: data.attributes.currentDayNumber, state: status(data.attributes.phasedReleaseState, {
          INACTIVE: "manual", ACTIVE: "pending", PAUSED: "halted", COMPLETE: "healthy",
        }) };
      }
      if ("groups" in t) {
        const { data, meta } = z.object({ data: z.array(z.object({ type: z.literal("betaGroups"), id: segment })).max(100),
          meta: z.object({ paging: z.object({ total: z.number().int() }) }).optional(),
          links: z.object({ next: z.null().optional() }).optional() }).parse(raw);
        ensure(new Set(data.map(g => g.id)).size === data.length && (!meta || meta.paging.total === data.length));
        return { binding: "mapped", betaGroups: data.length, state: "manual" };
      }
      if ("review" in t) {
        const { data } = z.object({ data: z.object({ type: z.literal("betaAppReviewSubmissions"), id: segment,
          attributes: z.object({ betaReviewState: text }),
          relationships: z.object({ build: z.object({ data: z.object({ id: buildId }) }) }).optional() }) }).parse(raw);
        ensure(!data.relationships || data.relationships.build.data.id === t.build);
        return { binding: "mapped", appleStage: "betaReview", state: status(data.attributes.betaReviewState, {
          REJECTED: "rejected", APPROVED: "healthy", IN_REVIEW: "pending", WAITING_FOR_REVIEW: "pending",
        }) };
      }
      const { data } = z.object({ data: z.object({ type: z.literal("builds"), id: buildId,
        attributes: z.object({ version: text, processingState: text, expired: z.boolean() }) }) }).parse(raw);
      ensure(data.id === t.build && data.attributes.version === t.buildNumber);
      return { binding: "mapped", buildNumber: buildNumber.safeParse(t.buildNumber).data,
        appleStage: data.attributes.expired ? "expired" : "processing", state: data.attributes.expired ? "failed" :
        status(data.attributes.processingState, { VALID: "healthy", PROCESSING: "pending", FAILED: "failed", INVALID: "failed" }) };
    }
    case "meta": {
      const r = z.object({ data: z.array(z.object({ object: text, active: z.boolean(),
        fields: z.array(z.object({ version: text.optional() })).max(100).optional() })).max(100), paging: z.object({ next: z.never().optional() }).optional() }).parse(raw);
      const subscription = one(r.data, entry => entry.object === t.object);
      ensure(!subscription.fields?.some(f => f.version !== undefined && f.version !== t.graph));
      return { binding: "mapped", graph: t.graph, subscriptionActive: subscription.active, ...(t.renewAt && { renewAt: Date.parse(t.renewAt) }),
        state: subscription.active && !t.renewAt ? "healthy" : "manual" };
    }
    case "sentry": {
      const r = z.object({ id: digits, shortId: reference, status: text, count: z.string().regex(/^[1-9]\d{0,11}$/),
        project: z.object({ slug: segment, id: digits.optional() }), lastRelease: z.object({ version: commit }) }).parse(raw);
      ensure((!t.projectId || r.project.id === t.projectId) && r.id === t.issueId && r.shortId === t.shortId && r.project.slug === t.projectSlug && r.lastRelease.version === revision);
      return { binding: "reported", issue: t.shortId, count: Number(r.count),
        state: status(r.status, { unresolved: "open", resolved: "resolved", ignored: "manual" }) };
    }
    default: return isPrEvidenceTarget(t) ? projectPrEvidence(t, revision, raw, observedAt) : projectPriority(plan, t, raw, observedAt);
  }
}

export function serviceWebhook(plan: ServicePlan, webhook: unknown, secret: string, now: number): ServiceSummary {
  if (plan.target.service === "meta") return summarySchema.parse(metaEvent(plan, webhook, secret, now));
  const { run, observedAt } = githubEvent(plan, webhook, secret, now);
  try {
    return summarySchema.parse({ service: "github", environment: plan.identity.environment, revision: plan.revision,
      source: "webhook", observedAt, count: 1, ...projectResponse(plan, run, observedAt) });
  } catch { throw Error("invalid or stale webhook"); }
}

export function normalizeService(plan: ServicePlan, raw: unknown, observedAt: number, source: "read" | "import"): ServiceSummary {
  try {
    ensure(!("webhook" in plan.target && plan.target.webhook));
    ensure(source !== "read" || !needsServiceExport(plan.target));
    ensure(source === "read" || !isPrEvidenceTarget(plan.target));
    return summarySchema.parse({ service: plan.target.service, environment: plan.identity.environment, revision: plan.revision,
      source, observedAt, count: 1, ...projectResponse(plan, raw, observedAt) });
  } catch { throw Error("invalid or mismatched service response"); }
}

const receipt = connectionIdentity.extend({ account: segment, revision: commit,
  url: z.string().max(768), observedAt: z.number().int().positive() }).strict();
export function freshService(observedAt: number, now: number) {
  return Number.isSafeInteger(now) && observedAt <= now && now - observedAt < 86_400_000;
}
/** The correlation is explicitly pinned by the operator. No matches based on untrusted title or body text. */
function issueReference(t: Target, raw: unknown, at: number) {
  try {
    ensure(t.service === "sentry" && !!t.link);
    if (t.link.service === "github") {
      const issue = z.object({ number: z.number(), repository_url: text, state: z.literal("open"),
        updated_at: z.iso.datetime(), pull_request: z.never().optional() }).parse(raw);
      ensure(issue.number === t.link.number && issue.repository_url === "https://api.github.com/repos/" + t.link.repository);
      ensure(freshService(Date.parse(issue.updated_at), at));
      return "#" + issue.number;
    }
    const { data: { issue } } = z.object({ errors: z.never().optional(), data: z.object({ issue: z.object({
      identifier: reference, url: z.string().max(1024), updatedAt: z.iso.datetime(),
      state: z.object({ type: z.enum(["triage", "backlog", "unstarted", "started"]) }),
    }) }) }).parse(raw);
    const prefix = "https://linear.app/" + t.link.workspace + "/issue/" + t.link.identifier;
    ensure(issue.identifier === t.link.identifier && (issue.url === prefix || issue.url.startsWith(prefix + "/")));
    ensure(freshService(Date.parse(issue.updatedAt), at));
    return issue.identifier;
  } catch { throw Error("invalid or stale issue reference"); }
}

/** An operator attestation about an exported response. No connection or provider authentication is inferred. */
export function serviceExport(plan: ServicePlan, proof: unknown, raw: unknown, now: number, issue?: unknown): ServiceSummary {
  const r = receipt.safeParse(proof).data;
  if (!r || r.project !== plan.identity.project || r.environment !== plan.identity.environment || r.name !== plan.identity.name ||
    r.account !== plan.connection.account || r.revision !== plan.revision || r.url !== plan.url || !freshService(r.observedAt, now))
    throw Error("invalid or stale service receipt");
  const summary = normalizeService(plan, raw, r.observedAt, "import");
  const t = plan.target;
  try {
    if (t.service === "play" && t.bundleSha256) joinBundle(plan, issue, summary);
    else if (t.service === "firebase" && t.crashlyticsBundle) joinCrashlytics(plan, issue, summary);
    else if (t.service === "apple" && t.identity) joinAppleApp(plan, raw, issue, summary);
    else if (issue !== undefined) {
      switch (t.service) {
        case "github": joinReviews(plan, raw, issue, summary); break;
        case "cloud": joinLogs(plan, issue, summary); break;
        case "sentry": {
          if (issue && typeof issue === "object" && Object.hasOwn(issue, "events")) issue = joinEvents(plan, issue, summary);
          if (issue !== undefined) summary.issue = issueReference(t, issue, r.observedAt);
          break;
        }
        default: throw Error("unsupported supplement");
      }
    }
    return summarySchema.parse(summary);
  } catch { throw Error("invalid or stale issue reference or supplemental evidence"); }
}
