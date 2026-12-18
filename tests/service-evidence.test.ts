// Shapes follow the individual API responses. No network, credential or live customer data.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectConnection } from "../src/engine/connections";
import { openConnectionStore } from "../src/engine/connection-store";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";
import { normalizeService, servicePlan, serviceExport, type ServiceSummary } from "../src/engine/service-adapters";
import { writeProof } from "./helpers/shop-rehearsal";

const revision = "a".repeat(40), now = Date.UTC(2026, 0, 10, 12);
const scope = { project: "shop", environment: "staging", name: "release" };
const base = { ...scope, account: "demo",
  credentialRef: "SHOP_READ", scope: "fixture.read", revision };
const cloudName = "projects/checkout/locations/us-central1/services/api/revisions/api-00002";
const firebaseName = "projects/123/apps/1:123:android:ab12/releases/r17";
const pull = { number: 17, head: { sha: revision } };
const github = {
  id: 24, head_sha: revision, repository: { full_name: "demo/shop" }, head_repository: { full_name: "demo/shop" },
  pull_requests: [pull], status: "completed", conclusion: "failure", display_title: "private example",
};
const sentry = { id: "74", shortId: "SHOP-7", count: "87", status: "unresolved", project: { slug: "checkout" },
  lastRelease: { version: revision }, title: "person@example.invalid", culprit: "private example" };
const storeBuild = { id: "299", type: "builds", attributes: { version: "42", processingState: "VALID", expired: false } };
const play = { track: "production", releases: [{ versionCodes: ["42"], status: "halted", userFraction: 0.3 }] };
const cases: Array<{
  target: Record<string, unknown>; url: string; response: unknown;
  state: ServiceSummary["state"]; issue?: string; bad: unknown[];
}> = [
  {
    target: { service: "github", repository: "demo/shop", run: "24", pull: 17 },
    url: "https://api.github.com/repos/demo/shop/actions/runs/24", response: github,
    state: "failed", issue: "#17", bad: [{ ...github, head_sha: "b".repeat(40) }, { ...github, pull_requests: [] },
      { ...github, head_repository: { full_name: "fork/shop" } }, { ...github, conclusion: "unknown" },
      { ...github, status: "pending" }, { ...github, repository: { ...github.repository, id: 11 },
        pull_requests: [{ ...pull, head: { sha: revision, repo: { id: 12 } } }] }],
  },
  {
    target: { service: "cloud", projectId: "checkout", region: "us-central1", serviceId: "api", revisionId: "api-00002" },
    url: "https://run.googleapis.com/v2/" + cloudName,
    response: { name: cloudName, labels: { "commit-sha": revision }, conditions: [{ type: "Ready", state: "CONDITION_FAILED", message: "private example" }] },
    state: "failed", bad: [{ name: "elsewhere" }, { name: cloudName, labels: {}, conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] }],
  },
  {
    target: { service: "firebase", projectNumber: "123", app: "1:123:android:ab12", release: "r17", build: "42" },
    url: "https://firebaseappdistribution.googleapis.com/v1/" + firebaseName,
    response: { name: firebaseName, buildVersion: "42", displayVersion: "1.2", binaryDownloadUri: "private example" },
    state: "manual", bad: [{ name: firebaseName, buildVersion: "41" }, { name: "other", buildVersion: "42" }],
  },
  {
    target: { service: "play", package: "example.shop", edit: "6917", track: "production", versionCode: "42" },
    url: "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/example.shop/edits/6917/tracks/production",
    response: play, state: "halted", bad: [{ ...play, track: "internal" }, { ...play, releases: [...play.releases, ...play.releases] },
      { ...play, releases: [{ versionCodes: ["41"], status: "completed" }] }],
  },
  {
    target: { service: "apple", bundle: "example.shop", build: "299", buildNumber: "42" },
    url: "https://api.appstoreconnect.apple.com/v1/builds/299", response: { data: storeBuild },
    state: "healthy", bad: [{ data: { ...storeBuild, id: "109" } }, { data: { ...storeBuild, attributes: { version: "41" } } }],
  },
  {
    target: { service: "apple", bundle: "example.shop", build: "299", review: true },
    url: "https://api.appstoreconnect.apple.com/v1/builds/299/betaAppReviewSubmission",
    response: { data: { id: "77", type: "betaAppReviewSubmissions", attributes: { betaReviewState: "REJECTED" } } },
    state: "rejected", bad: [{ data: storeBuild }],
  },
  {
    target: { service: "meta", app: "1472", graph: "v23.0", object: "page" },
    url: "https://graph.facebook.com/v23.0/1472/subscriptions",
    response: { data: [{ object: "page", active: true, callback_url: "private example", fields: [{ name: "feed", version: "v23.0" }] }] },
    state: "healthy", bad: [{ data: [{ object: "other", active: true }] },
      { data: [{ object: "page", active: true, fields: [{ version: "v1.0" }] }] }],
  },
  {
    target: { service: "sentry", projectSlug: "checkout", issueId: "74", shortId: "SHOP-7" },
    url: "https://sentry.io/api/0/issues/74/", response: sentry, state: "open", issue: "SHOP-7",
    bad: [{ ...sentry, lastRelease: null }, { ...sentry, project: { slug: "foreign" } }, { ...sentry, count: "1e9" }],
  },
];

describe("read-only service evidence", () => {
  test("an approved export per subject yields eight redacted statuses after two passes and zero after revocation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "service-batch-"));
    const store = openConnectionStore(directory);
    try {
      for (const [index, sample] of cases.entries()) {
        const selection = { ...base, name: "sample-" + index, credentialRef: "SERVICE_" + index, target: sample.target };
        const plan = servicePlan(selection);
        expect(store.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
        const receipt = { ...plan.identity, account: base.account, url: sample.url, revision, observedAt: now - index };
        for (let i = 0; i < 2; i++) await captureService({ root: directory, directory, selection, revision: 1 },
          { receipt, response: sample.response }, { now: () => now });
      }
      const summaries = readServiceSummary(directory, base.project, now, directory);
      expect(summaries.map(item => item.state)).toEqual(cases.map(c => c.state));
      expect(JSON.stringify(summaries)).not.toMatch(/private|person@|SERVICE_|\.com/);
      for (const { connection } of store.list()) expect(store.revoke(connection).ok).toBe(true);
      const afterRevocation = readServiceSummary(directory, base.project, now, directory);
      expect(afterRevocation).toEqual([]);
      writeProof("service-evidence", { synthetic: true, attempts: cases.length * 2, summaries, afterRevocation });
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
  });
  for (const c of cases) test(c.url, () => {
    const plan = servicePlan({ ...base, target: c.target });
    const { connection, request } = plan;
    expect(inspectConnection(connection, request).ok).toBe(true);
    expect(connection.endpoint + connection.actions[0]!.path).toBe(c.url);
    expect(connection.actions.map(a => a.method)).toEqual(["GET"]);
    const result = normalizeService(plan, c.response, now, "read");
    expect(result).toMatchObject({ state: c.state, service: c.target.service, revision, environment: "staging", count: c.target.service === "sentry" ? 87 : 1 });
    expect(result.issue).toEqual(c.issue);
    expect(JSON.stringify(result)).not.toMatch(/private|person@|SHOP_READ/);
    for (const bad of [...c.bad, {}, null, { error: "private example" }]) {
      expect(() => normalizeService(plan, bad, now, "read")).toThrow("response");
    }
  });

  test("a copied provider export is bound to source URL, account, observed time and approved commit", () => {
    const { target, url } = cases[3]!;
    const plan = servicePlan({ ...base, target });
    const receipt = { ...scope, url, account: base.account, observedAt: now - 100, revision };
    expect(serviceExport(plan, receipt, play, now)).toMatchObject({ source: "import", binding: "mapped", state: "halted" });
    for (const bad of [{ url: url + "?key=secret" }, { url: url.replace("example.shop", "foreign.app") }, { account: "other" },
      { project: "foreign" }, { name: "other" }, { environment: "production" },
      { observedAt: now + 1 }, { observedAt: now - 86_400_000 }, { observedAt: NaN }, { revision: "0".repeat(40) }]) {
      expect(() => serviceExport(plan, { ...receipt, ...bad }, play, now)).toThrow("receipt");
    }
  });

  test("input cannot override path, query, method, account, revision or provider", () => {
    const target = cases[0]!.target;
    for (const change of [{ endpoint: "https://other.invalid" }, { revision: "HEAD" }, { account: "" }, { method: "POST" },
      { target: { ...target, service: "other" } }, ...["../demo", "a/b?x", "org/repo/action", "x/%2e"].map(repository => ({ target: { ...target, repository } }))]) {
      expect(() => servicePlan({ ...base, target, ...change })).toThrow("selection");
    }
    const plan = servicePlan({ ...base, target });
    for (const change of [{ account: "elsewhere" }, { revision: "b".repeat(40) }, { target: { ...target, run: "25" } }]) {
      expect(servicePlan({ ...base, target, ...change }).request.schemaHash).not.toBe(plan.request.schemaHash);
    }
  });

  test("Sentry correlates only a pinned, fresh, open GitHub or Linear issue export", () => {
    const { target, url } = cases[7]!;
    const receipt = { ...scope, account: base.account, revision, url, observedAt: now };
    const updated = new Date(now - 2000).toISOString();
    const githubIssue = { number: 34, state: "open", repository_url: "https://api.github.com/repos/demo/shop", updated_at: updated, body: "private example" };
    const linearIssue = { identifier: "OPS-14", url: "https://linear.app/demo/issue/OPS-14/checkout", updatedAt: updated, state: { type: "started" } };
    const pin = (link: unknown) => servicePlan({ ...base, target: { ...target, link } });
    const gh = pin({ service: "github", repository: "demo/shop", number: 34 });
    const linear = pin({ service: "linear", workspace: "demo", identifier: "OPS-14" });
    expect(serviceExport(gh, receipt, sentry, now, githubIssue).issue).toBe("#34");
    expect(serviceExport(linear, receipt, sentry, now, { data: { issue: linearIssue } }).issue).toBe("OPS-14");
    expect(serviceExport(gh, receipt, sentry, now).issue).toBe("SHOP-7");
    for (const bad of [{ state: "closed" }, { number: 11 }, { updated_at: "2025-01-01T12:00:00Z" },
      { repository_url: "https://api.github.com/repos/other/shop" }, { pull_request: {} }]) {
      expect(() => serviceExport(gh, receipt, sentry, now, { ...githubIssue, ...bad })).toThrow("issue");
    }
    for (const bad of [{ url: "https://linear.app/other/issue/OPS-14" }, { state: { type: "completed" } }]) {
      expect(() => serviceExport(linear, receipt, sentry, now, { data: { issue: { ...linearIssue, ...bad } } })).toThrow("issue");
    }
  });
});

test("release summaries distinguish processing, expiration and beta review without exposing opaque build labels", () => {
  const apple = { service: "apple", bundle: "example.shop", build: "299" };
  const build = (version: string, expired: boolean) => normalizeService(
    servicePlan({ ...base, target: { ...apple, buildNumber: version } }),
    { data: { ...storeBuild, attributes: { ...storeBuild.attributes, version, expired } } }, now, "import");
  expect(build("42.11", false)).toMatchObject({ buildNumber: "42.11", appleStage: "processing", state: "healthy" });
  expect(build("42", true)).toMatchObject({ buildNumber: "42", appleStage: "expired", state: "failed" });
  expect(JSON.stringify(build("private-label", false))).not.toContain("private-label");
  const review = servicePlan({ ...base, target: { ...apple, review: true } });
  expect(normalizeService(review, { data: { id: "77", type: "betaAppReviewSubmissions",
    attributes: { betaReviewState: "REJECTED" } } }, now, "import")).toMatchObject({ appleStage: "betaReview", state: "rejected" });
  const firebase = servicePlan({ ...base, target: { service: "firebase", projectNumber: "123",
    app: "1:123:android:ab12", release: "r17", build: "123" } });
  expect(normalizeService(firebase, { name: firebaseName, buildVersion: "123" }, now, "import"))
    .toMatchObject({ buildNumber: "123", state: "manual" });
});

test("Play shows only the selected version's rollout fraction and preserves unknown coverage", () => {
  const plan = servicePlan({ ...base, target: { service: "play", package: "example.shop",
    edit: "6917", track: "production", versionCode: "42" } });
  const read = (userFraction?: unknown) => normalizeService(plan, { ...play, releases: [
    { versionCodes: ["40"], status: "completed", userFraction: 1 },
    { versionCodes: ["42"], status: "halted", userFraction },
  ] }, now, "import");
  expect(read(.3)).toMatchObject({ versionCode: "42", rolloutFraction: .3, state: "halted" });
  expect(read(0).rolloutFraction).toBe(0);
  expect(read().rolloutFraction).toBeUndefined();
  for (const bad of [1.01, -.01, "0.5", null]) expect(() => read(bad)).toThrow();
});

test("Crashlytics associates a bounded, deduplicated sample with one Firebase release", async () => {
  const target = { service:"firebase", projectNumber:"123", app:"1:123:android:ab12", release:"r17",
    build:"42", crashlyticsBundle:"example.shop" };
  const selection = { ...base, target };
  const plan = servicePlan(selection);
  const receipt = { ...scope, url:plan.url, account:base.account, observedAt:now, revision };
  const response = { name:firebaseName, buildVersion:"42" };
  const fatal = { bundle_identifier:"example.shop", platform:"ANDROID", application:{ build_version:"42" },
    event_id:"event-one", issue_id:"issue-one", error_type:"FATAL", event_timestamp:new Date(now-1).toISOString(),
    user:{ id:"private user" }, logs:[{ message:"sensitive marker" }] };
  const nonfatal = { ...fatal, event_id:"event-two", error_type:"NON_FATAL" };
  const anr = { ...fatal, event_id:"event-three", issue_id:"issue-two", error_type:"ANR" };
  const sample = { app:target.app, release:target.release, revision, events:[fatal, fatal, nonfatal, anr] };
  const project = (evidence:unknown) => serviceExport(plan, receipt, response, now, evidence);
  expect(project(sample)).toMatchObject({ state:"failed", binding:"mapped", buildNumber:"42",
    crashlytics:{ issues:2, fatal:1, nonfatal:1, anr:1 } });
  expect(project({ ...sample, events:[nonfatal] }).state).toBe("manual");
  expect(project({ ...sample, events:[anr] }).state).toBe("failed");
  expect(() => project(undefined)).toThrow();
  expect(() => normalizeService(plan,response,now,"read")).toThrow();
  for (const patch of [{app:"other"}, {release:"r19"}, {revision:"b".repeat(40)}, {events:[]},
    {events:Array(201).fill(fatal)}, {events:[fatal, {...fatal, issue_id:"other"}]},
    {events:[fatal, {...fatal, error_type:"NON_FATAL"}]}]) expect(() => project({...sample,...patch})).toThrow();
  for (const patch of [{platform:"IOS"},{bundle_identifier:"example.other"},{application:{build_version:"41"}},
    {error_type:"UNKNOWN"},{event_timestamp:new Date(now+1).toISOString()},
    {event_timestamp:new Date(now-86_400_000).toISOString()}])
    expect(() => project({...sample,events:[{...fatal,...patch}]})).toThrow();
  const root = mkdtempSync(join(tmpdir(),"neo-crash-")), directory = join(root,"settings");
  const store = openConnectionStore(directory);
  try {
    expect(store.configure(plan.connection).ok).toBe(true);
    const input = { root, directory, selection, revision:1 };
    let reads = 0;
    await expect(captureService(input, {live:true}, { now:()=>now, read:async () => {
      reads++; return {ok:true as const,body:response};
    }})).rejects.toThrow("local evidence");
    expect(reads).toBe(0);
    await captureService(input,{receipt,response,issue:sample},{now:()=>now});
    const rows = readServiceSummary(root, scope.project, now, directory);
    expect(rows).toEqual([project(sample)]);
    expect(JSON.stringify(rows)).not.toMatch(/sensitive|private|event-one|issue-one|example.shop|ab12/);
    expect(readServiceSummary(root, scope.project, now+86_400_000, directory)).toEqual([]);
  } finally { store.close(); rmSync(root,{recursive:true,force:true}); }
});

test("a Graph version review date does not mask an inactive subscription", () => {
  const target = { service:"meta", graph:"v23.0", app:"1472", object:"page", renewAt:new Date(now).toISOString() };
  const plan = servicePlan({ ...base, target });
  for (const active of [true, false]) {
    const result = normalizeService(plan, { data:[{ object:"page", active, callback_url:"private" }] }, now, "import");
    expect(result).toMatchObject({ state:"manual", subscriptionActive:active, renewAt:now });
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
