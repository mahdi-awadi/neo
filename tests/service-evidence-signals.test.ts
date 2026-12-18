// Local operator exports only. No live identity, token or transport.
import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import { servicePlan, serviceExport } from "../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";
import { writeProof } from "./helpers/shop-rehearsal";

const revision = "a".repeat(40), other = "b".repeat(40);
const now = Date.UTC(2026, 0, 12, 12), date = new Date(now - 2000).toISOString();
const base = { project: "shop", environment: "dev", name: "report", account: "demo", credentialRef: "SHOP_READ",
  scope: "fixture.read", revision };
const privateText = "sensitive person@example.invalid";
function sample(target: unknown) {
  const selection = { ...base, target };
  const plan = servicePlan(selection);
  const receipt = { ...plan.identity, account: base.account, revision, url: plan.url, observedAt: now };
  return { selection, plan, receipt, report: (raw: unknown, extra?: unknown) => serviceExport(plan, receipt, raw, now, extra) };
}

const repo = { full_name: "demo/shop", id: 81 }, api = "https://api.github.com/repos/demo/shop/";
const run = { id: 24, repository: repo, head_repository: repo, head_sha: revision, status: "completed", conclusion: "success",
  pull_requests: [{ number: 17, head: { sha: revision, repo: { id: repo.id } } }] };
const timeline = {
  pull: { url: api + "pulls/17", number: 17, state: "open", draft: false, base: { repo }, head: { repo, sha: revision } },
  reviewsComplete: true, reviews: [{ id: 4, state: "APPROVED", commit_id: revision, user: { id: 7, email: privateText },
    pull_request_url: api + "pulls/17", submitted_at: date, body: privateText }],
  checks: { total_count: 1, check_runs: [{ id: 11, url: api + "check-runs/11", head_sha: revision, status: "completed",
    conclusion: "success", output: { text: privateText } }] },
};
const gh = { service: "github", repository: "demo/shop", run: "24", pull: 17 };
test("PR evidence joins the same repository, open head, reviewer and checks without granting a write", () => {
  const { report, plan } = sample(gh);
  const approved = report(run, timeline);
  expect(approved).toMatchObject({ issue: "#17", review: "approved", state: "healthy", checks: 1 });
  expect(plan.connection.actions.map(a => a.method)).toEqual(["GET"]);
  expect(JSON.stringify(approved)).not.toContain("sensitive");
  const review = timeline.reviews[0]!, check = timeline.checks.check_runs[0]!;
  const withReview = (delta: object) => report(run, { ...timeline, reviews: [{ ...review, ...delta }] });
  expect(withReview({ commit_id: other })).toMatchObject({ state: "manual", review: "stale" });
  expect(withReview({ state: "DISMISSED" })).toMatchObject({ state: "manual", review: "missing" });
  expect(report(run, { ...timeline, reviews: [{ ...review, id: 6, state: "CHANGES_REQUESTED" }, review] }))
    .toMatchObject({ review: "changes", state: "rejected" });
  expect(report(run, { ...timeline, checks: { total_count: 1, check_runs: [{ ...check, conclusion: "failure" }] } }))
    .toMatchObject({ state: "failed", checks: 1, failedChecks: 1 });
  expect(report({ ...run, conclusion: "failure" }, timeline).state).toBe("failed");
  for (const change of [{ reviewsComplete: false }, { reviews: [{ ...review, pull_request_url: api + "pulls/1" }] },
    { reviews: [review, { ...review, state: "DISMISSED" }] },
    { pull: { ...timeline.pull, head: { sha: other, repo } } },
    { pull: { ...timeline.pull, head: { sha: revision, repo: { ...repo, id: 91 } } } },
    { checks: { total_count: 1, check_runs: [{ ...check, head_sha: other }] } },
    { checks: { total_count: 2, check_runs: [check] } },
    { checks: { total_count: 1, check_runs: [{ ...check, url: "https://example.invalid/" }] } }]) {
    expect(() => report(run, { ...timeline, ...change })).toThrow();
  }
  writeProof("service-pr", { synthetic: true, approved, replaced: withReview({ commit_id: other }) });
});

test("signed Meta observations pin app and entry, reject tampering and give one dated local renewal action", async () => {
  const value = randomBytes(32).toString("hex");
  const keySha256 = createHash("sha256").update(value).digest("hex");
  const renewAt = new Date(now + 1000).toISOString();
  const meta = { service: "meta", app: "1472", graph: "v23.0", object: "page", renewAt,
    webhook: { entryId: "47", field: "feed", keySha256 } };
  const { selection, plan, report } = sample(meta);
  const root = mkdtempSync(join(tmpdir(), "service-meta-"));
  const store = openConnectionStore(root);
  function event(change = {}) {
    const body = JSON.stringify({ object: "page", entry: [{ time: (now - 1000) / 1000,
      changes: [{ field: "feed", value: { title: privateText } }], id: "47", ...change }] });
    return { app: meta.app, body, signature: "sha256=" + createHmac("sha256", value).update(body).digest("hex") };
  }
  try {
    expect(store.configure(plan.connection).ok).toBe(true);
    const capture = (webhook: unknown, secret = value) => captureService({ root, directory: root, selection, revision: 1 },
      { webhook, secret }, { now: () => now });
    const valid = event();
    expect(await capture(valid)).toMatchObject({ service: "meta", state: "manual", count: 1, source: "webhook",
      renewAt: Date.parse(renewAt), graph: "v23.0" });
    await capture(valid);
    const summary = () => readServiceSummary(root, "shop", now, root);
    expect(summary()).toHaveLength(1);
    for (const bad of [{ ...valid, app: "741" }, { ...valid, body: valid.body + " " }, { ...valid, signature: "sha256=" + "0".repeat(64) },
      event({ id: "48" }), event({ time: now / 1000 - 301 }), event({ time: now / 1000 + 1 }),
      event({ changes: [{ field: "other" }] })]) await expect(capture(bad)).rejects.toThrow();
    await expect(capture(valid, "x".repeat(32))).rejects.toThrow();
    expect(() => report({ data: [{ object: "page", active: true }] })).toThrow();
    for (const f of readdirSync(root)) {
      const stored = readFileSync(join(root, f), "utf8");
      for (const excluded of [value, privateText, valid.signature]) expect(stored).not.toContain(excluded);
    }
    writeProof("service-webhook", { synthetic: true, deliveries: 2, summaries: summary() });
    expect(store.revoke(plan.identity).ok).toBe(true);
    expect(summary()).toEqual([]);
    await expect(capture(valid)).rejects.toThrow();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("group only the same project, release and Sentry fingerprint and keep a single pinned issue", () => {
  const { report } = sample({ service: "sentry", projectId: "77", projectSlug: "shop", issueId: "81", shortId: "SHOP-9",
    link: { service: "github", repository: "demo/shop", number: 5 } });
  const incident = { id: "81", shortId: "SHOP-9", count: "302", status: "unresolved", project: { slug: "shop", id: "77" }, lastRelease: { version: revision } };
  const issue = { number: 5, state: "open", repository_url: api.slice(0, -1), updated_at: date };
  const event = { eventID: "f".repeat(32), projectID: "77", groupID: "81", release: { version: revision }, dateCreated: date,
    fingerprints: ["opaque", privateText], user: { email: privateText } };
  const result = report(incident, { issue, events: [event, event, { ...event, eventID: "1".repeat(32) },
    { ...event, eventID: "2".repeat(32), fingerprints: ["other"] }] });
  expect(result).toMatchObject({ issue: "#5", count: 302, events: 3, groups: 2, state: "open" });
  expect(JSON.stringify(result)).not.toMatch(/opaque|sensitive/);
  for (const change of [{ projectID: "88" }, { groupID: "7" }, { release: { version: other } },
    { dateCreated: new Date(now - 86_400_001).toISOString() }, { fingerprints: ["other"] }]) {
    expect(() => report(incident, { issue, events: [event, { ...event, ...change }] })).toThrow();
  }
  writeProof("service-incident", { synthetic: true, received: 4, summaries: [result] });
});

test("Cloud Run redacts fault samples, bounds queries and refuses mixed projects or stale samples", () => {
  const { report } = sample({ service: "cloud", projectId: "shop", region: "us-central1", serviceId: "api", revisionId: "api-00001" });
  const revisionResponse = { name: "projects/shop/locations/us-central1/services/api/revisions/api-00001",
    labels: { "commit-sha": revision }, conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] };
  const labels = { project_id: "shop", location: "us-central1", service_name: "api", revision_name: "api-00001" };
  const entry = { insertId: "example", severity: "ERROR", timestamp: date, resource: { type: "cloud_run_revision", labels }, textPayload: privateText };
  const result = report(revisionResponse, { entries: [entry, entry, { ...entry, insertId: "other", severity: "INFO" }] });
  expect(result).toMatchObject({ state: "failed", events: 2, errors: 1 });
  expect(JSON.stringify(result)).not.toContain("sensitive");
  for (const change of [{ project_id: "other" }, { revision_name: "api-00009" }, { location: "us-west1" }]) {
    expect(() => report(revisionResponse, { entries: [{ ...entry, resource: { ...entry.resource, labels: { ...labels, ...change } } }] })).toThrow();
  }
  expect(() => report(revisionResponse, { entries: [entry], nextPageToken: "more" })).toThrow();
  expect(() => report(revisionResponse, { entries: Array(201).fill(entry) })).toThrow();
  expect(() => report(revisionResponse, { entries: [{ ...entry, timestamp: new Date(now - 86_400_000).toISOString() }] })).toThrow();
});

test("Play keeps tracks separate and binds optional bundle evidence to package, edit, version and expected SHA-256", () => {
  const bundleSha256 = "a".repeat(64);
  const { report } = sample({ service: "play", package: "example.shop", track: "beta", edit: "45", versionCode: "42", bundleSha256 });
  const release = { track: "beta", releases: [{ versionCodes: ["42"], status: "halted" }] };
  const url = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/example.shop/edits/45/bundles";
  const file = { versionCode: 42, sha256: bundleSha256 };
  expect(report(release, { url, bundles: [file] })).toMatchObject({ state: "halted", track: "beta", bundleMatched: true });
  for (const bad of [{ url: url.replace("shop", "other"), bundles: [file] }, { url, bundles: [file, file] },
    { url, bundles: [{ ...file, versionCode: 41 }] }, { url, bundles: [{ ...file, sha256: "b".repeat(64) }] }]) {
    expect(() => report(release, bad)).toThrow();
  }
  expect(() => report(release)).toThrow();
});

test("Apple phased release and TestFlight group status remain scoped to one app and resource", () => {
  const release = sample({ service: "apple", bundle: "example.shop", versionId: "234", phased: true });
  expect(release.plan.url).toBe("https://api.appstoreconnect.apple.com/v1/appStoreVersions/234/appStoreVersionPhasedRelease");
  const data = { type: "appStoreVersionPhasedReleases", id: "99", attributes: { phasedReleaseState: "PAUSED", currentDayNumber: 2 } };
  expect(release.report({ data })).toMatchObject({ state: "halted", phasedDay: 2 });
  expect(() => release.report({ data: { ...data, attributes: { phasedReleaseState: "ACTIVE", currentDayNumber: 8 } } })).toThrow();
  const groups = sample({ service: "apple", bundle: "example.shop", build: "299", groups: true });
  expect(groups.plan.url).toBe("https://api.appstoreconnect.apple.com/v1/builds/299/betaGroups");
  const group = { type: "betaGroups", id: "84", attributes: { name: privateText, isInternalGroup: false } };
  const summaries = groups.report({ data: [group] });
  expect(summaries).toMatchObject({ state: "manual", betaGroups: 1 });
  expect(JSON.stringify(summaries)).not.toContain("sensitive");
  expect(() => groups.report({ data: [group], links: { next: "https://other.invalid" } })).toThrow();
});

test("workspace drops GitHub approval and check status as soon as a replacement head appears", async () => {
  const { workspaceFixture, revision: head } = await import("./workspace-fixture");
  const f = workspaceFixture();
  const directory = f.folder("project-evidence");
  const store = openConnectionStore(directory);
  try {
    const project = "shop-api", hash = head(project);
    f.deps.serviceDirectory = directory;
    const selection = { ...base, project, revision: hash, target: gh };
    const plan = servicePlan(selection);
    expect(store.configure(plan.connection).ok).toBe(true);
    const observation = { ...plan.identity, revision: hash, account: base.account, url: plan.url, observedAt: f.now - 2000 };
    const replace = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(revision, hash));
    const issue = replace(timeline);
    issue.reviews[0].submitted_at = new Date(f.now - 5000).toISOString();
    await captureService({ selection, directory, revision: 1, root: f.deps.neoFolder! }, { receipt: observation, response: replace(run), issue });
    const approvals = async () => {
      const page = await f.request("/api/workspace");
      const data = await page.json() as import("../src/engine/workspace").WorkspaceView;
      return data.projects.find(p => p.name === project)?.services;
    };
    expect(await approvals()).toMatchObject([{ review: "approved", checks: 1 }]);
    f.ledger.setOrderEnd(project, { verdict: "ready", headSha: other });
    expect(await approvals()).toEqual([]);
  } finally { store.close(); f.stop(); }
});

test("GitHub App signed run pins installation and revision, with no duplicate or superseded attempt", async () => {
  const secret = randomBytes(32).toString("hex");
  const keySha256 = createHash("sha256").update(secret).digest("hex");
  const { selection, plan, report } = sample({ ...gh, webhook: { keySha256, installationId: "87" } });
  const root = mkdtempSync(join(tmpdir(), "service-github-")), store = openConnectionStore(root);
  const options = { selection, root, directory: root, revision: 1 };
  function sign(delta: object = {}, envelope: object = {}) {
    const body = JSON.stringify({ installation: { id: 87 }, action: "completed", repository: repo, ...envelope,
      workflow_run: { ...run, display_title: privateText, run_attempt: 2, updated_at: date, conclusion: "failure", ...delta } });
    return { body, signature: "sha256=" + createHmac("sha256", secret).update(body).digest("hex") };
  }
  try {
    expect(store.configure(plan.connection).ok).toBe(true);
    const capture = (webhook: unknown) => captureService(options, { webhook, secret }, { now: () => now });
    const valid = sign();
    expect(await capture(valid)).toMatchObject({ source: "webhook", revision, issue: "#17", state: "failed", runAttempt: 2 });
    await capture(valid);
    for (const bad of [sign({ id: 25 }), sign({ head_sha: other }), sign({ head_repository: { ...repo, id: 99 } }),
      sign({}, { installation: { id: 10 } }), sign({}, { repository: { ...repo, id: 99 } }), sign({ updated_at: new Date(now - 301_000).toISOString() }),
      { ...valid, body: valid.body + "\n" }, sign({ run_attempt: 1, updated_at: new Date(now).toISOString() }),
      sign({ conclusion: "success", updated_at: new Date(now).toISOString() })]) await expect(capture(bad)).rejects.toThrow();
    expect(() => report(run)).toThrow();
    const summaries = readServiceSummary(root, "shop", now, root);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.state).toBe("failed");
    expect(JSON.stringify(summaries)).not.toContain("sensitive");
    const retry = sign({ run_attempt: 3, updated_at: new Date(now).toISOString(), conclusion: "success" });
    expect(await capture(retry)).toMatchObject({ runAttempt: 3, state: "healthy" });
    await expect(capture(valid)).rejects.toThrow();
    writeProof("service-github-event", { synthetic: true, first: summaries, afterRetry: readServiceSummary(root, "shop", now, root) });
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Play vitals require complete recent samples for the pinned package, version and bundle", () => {
  const bundleSha256 = "c".repeat(64);
  const { report } = sample({service:"play",package:"example.shop",track:"beta",edit:"45",versionCode:"42",bundleSha256});
  const track = {track:"beta",releases:[{versionCodes:["42"],status:"halted"}]};
  const supplement = {url:"https://androidpublisher.googleapis.com/androidpublisher/v3/applications/example.shop/edits/45/bundles",
    bundles:[{versionCode:42,sha256:bundleSha256}]};
  const sampleRow = {resource:"apps/example.shop/crashRateMetricSet", versionCode:"42", periodEnd:date,
    metric:"userPerceivedCrashRate", fraction:"0.0123", complete:true};
  const anr = {...sampleRow,resource:"apps/example.shop/anrRateMetricSet",metric:"userPerceivedAnrRate",fraction:"0"};
  const withRows = (...vitals:unknown[]) => report(track,{...supplement,vitals});
  const result = withRows(sampleRow,anr);
  expect(result).toMatchObject({bundleMatched:true, state:"halted",
    vitals:{through:Date.parse(date),versionCode:"42",crashRate:0.0123,anrRate:0}});
  expect(withRows(anr).vitals?.crashRate).toBeUndefined();
  expect(report(track,supplement).vitals).toBeUndefined();
  for (const patch of [{resource:"apps/wrong.app/crashRateMetricSet"},{resource:anr.resource},{versionCode:"41"},
    {metric:"localRate"},{periodEnd:new Date(now+1).toISOString()},{periodEnd:new Date(now-8*86400000).toISOString()},
    {fraction:"1.1"},{fraction:"-0.1"},{fraction:"0.1%"},{fraction:"NaN"},{fraction:""},{complete:false},{message:privateText}])
    expect(() => withRows({...sampleRow,...patch})).toThrow();
  expect(() => withRows(sampleRow,sampleRow)).toThrow();
  expect(() => withRows(sampleRow,{...anr,periodEnd:new Date(now-5000).toISOString()})).toThrow();
  expect(() => withRows()).toThrow();
  writeProof("service-vitals",{synthetic:true,summaries:[result]});
});

test("Apple build, review and group imports can require matching app and team evidence", async () => {
  const identity = { appId:"1234567", teamId:"AB12345678" };
  const build = "bd89c043-3acd-4900-b7b9-ee8cc5037e50";
  const target = { service:"apple", bundle:"example.shop", build, identity };
  const app = { type:"apps", id:identity.appId, attributes:{ bundleId:target.bundle, name:privateText } };
  const extra = { teamId:identity.teamId, revision, observedAt:now-10,
    url:"https://api.appstoreconnect.apple.com/v1/builds/"+build+"/app", response:{ data:app } };
  const subject = sample({ ...target, buildNumber:"42" });
  const raw = { data:{ type:"builds", id:build, attributes:{ version:"42", processingState:"VALID", expired:false } } };
  const report = subject.report(raw, extra);
  expect(report).toMatchObject({ appleAppMatched:true, state:"healthy", buildNumber:"42", binding:"mapped" });
  expect(JSON.stringify(report)).not.toMatch(/1234567|example.shop|sensitive|bd89c043/);
  expect(() => subject.report(raw)).toThrow();
  for (const patch of [{teamId:"AB00000000"}, {revision:other}, {url:extra.url.replace(build,"17")},
    {observedAt:now+1}, {observedAt:now-86_400_000}, {response:{data:{...app,id:"999"}}},
    {response:{data:{...app,attributes:{bundleId:"example.other"}}}}]) {
    expect(() => subject.report(raw,{...extra,...patch})).toThrow();
  }
  expect(() => subject.report({ data:{ ...raw.data, relationships:{app:{data:{type:"apps",id:"999"}}} } },extra)).toThrow();
  const review = sample({...target,review:true});
  const rejected = {data:{type:"betaAppReviewSubmissions",id:"91",attributes:{betaReviewState:"REJECTED"},
    relationships:{build:{data:{type:"builds",id:build}}}}};
  expect(review.report(rejected,extra)).toMatchObject({state:"rejected", appleAppMatched:true});
  expect(sample({...target,groups:true}).report({data:[]},extra)).toMatchObject({betaGroups:0,appleAppMatched:true});
  const root=mkdtempSync(join(tmpdir(),"apple-trace-")), directory=join(root,"settings");
  const store=openConnectionStore(directory);
  try {
    expect(store.configure(subject.plan.connection).ok).toBe(true);
    const input={ root, directory, selection:subject.selection, revision:1 };
    let calls=0;
    await expect(captureService(input,{live:true},{now:()=>now,read:async()=>{calls++;return {ok:true as const,body:raw};}})).rejects.toThrow("local evidence");
    expect(calls).toBe(0);
    await captureService(input,{receipt:subject.receipt,response:raw,issue:extra},{now:()=>now});
    expect(readServiceSummary(root,"shop",now,directory)).toEqual([report]);
    expect(store.revoke(subject.plan.identity).ok).toBe(true);
    expect(readServiceSummary(root,"shop",now,directory)).toEqual([]);
  } finally {store.close();rmSync(root,{recursive:true,force:true});}
});

test("phased releases require a version relationship to exactly one included Apple app when pinned", () => {
  const identity={appId:"1234567",teamId:"AB12345678"};
  const release=sample({service:"apple",bundle:"example.shop",versionId:"v1",phased:true,identity});
  const raw={data:{type:"appStoreVersionPhasedReleases",id:"9",attributes:{phasedReleaseState:"PAUSED",currentDayNumber:3}}};
  const link={type:"apps",id:identity.appId};
  const app={...link,attributes:{bundleId:"example.shop"}};
  const data={type:"appStoreVersions",id:"v1",relationships:{app:{data:link}}};
  const extra={teamId:identity.teamId,revision,observedAt:now,url:"https://api.appstoreconnect.apple.com/v1/appStoreVersions/v1?include=app"};
  const report=(response:unknown)=>release.report(raw,{...extra,response});
  expect(report({data,included:[app]})).toMatchObject({state:"halted",phasedDay:3,appleAppMatched:true});
  for (const response of [{data,included:[]},{data,included:[app,app]},{data:{...data,id:"v2"},included:[app]},
    {data:{...data,relationships:{app:{data:{...link,id:"2"}}}},included:[app]}]) expect(()=>report(response)).toThrow();
});

test("a plain GitHub success cannot hide failed checks from another current pin for the same attempt", async () => {
  const root = mkdtempSync(join(tmpdir(),"review-alias-")), directory = join(root,"settings");
  const store = openConnectionStore(directory);
  try {
    const capture = async (name:string, age:number, attempt:number, issue?:unknown) => {
      const selection = {...base, name, credentialRef:"READ_" + name.toUpperCase(), target:gh};
      const plan = servicePlan(selection);
      expect(store.configure(plan.connection).ok).toBe(true);
      const receipt = {...plan.identity, account:base.account, url:plan.url, revision, observedAt:now-age};
      await captureService({root,directory,selection,revision:1},
        {receipt, response:{...run,run_attempt:attempt}, issue}, {now:()=>now});
    };
    const summary = () => readServiceSummary(root,"shop",now,directory);
    const failed = {...timeline,checks:{total_count:1,check_runs:[{...timeline.checks.check_runs[0],conclusion:"failure"}]}};
    await capture("checks",300,1,failed);
    await capture("basic",200,1);
    expect(summary()).toMatchObject([{state:"failed",failedChecks:1}]);
    await capture("updated",100,1,timeline);
    expect(summary()).toMatchObject([{state:"healthy",review:"approved"}]);
    await capture("retry",0,2);
    expect(summary()).toHaveLength(1);
    expect(summary()[0]!.review).toBeUndefined();
  } finally {store.close();rmSync(root,{recursive:true,force:true});}
});
