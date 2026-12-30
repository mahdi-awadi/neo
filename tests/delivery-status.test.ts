import { expect, test } from "bun:test";
import { projectTaskDelivery, type DeliveryReads, type ScopedDeliveryGitHub } from "../src/engine/delivery-status";
import type { PrLink } from "../src/engine/pr-types";
import type { DeployManifest } from "../src/engine/deploy-types";
import type { DeployRow, TodoRow } from "../src/engine/ledger";
import type { PortfolioItem } from "../src/engine/workspace-portfolio-types";

const now = 1_798_624_000_000;
const head = "a".repeat(40);
const scope = { project: "reports", folder: "/tmp/reports", environment: "dev" as const };
const item: PortfolioItem = { taskId: "t", todoId: 7, state: "verified", verificationId: 4, checkedRevision: head,
  risk: "none", action: "none", owner: "none", canDelegate: false };
const todo = { id: 7, project: scope.project, folder: scope.folder, orderId: "mine", status: "done" } as TodoRow;
const link: PrLink = { id: 3, project: scope.project, folder: scope.folder, origin: "agent", todoId: 7, orderId: "mine",
  repo: "example/reports", number: 17, state: "open", headSha: head, title: "", url: "https://github.com/example/reports/pull/17",
  headBranch: "fix", baseBranch: "main", rounds: 0, deliveredRound: 0, roundsBase: 0, createdAt: now - 1000, updatedAt: now - 10 };
const report: DeliveryReads["github"][number] = { repository: link.repo, run: "109", account: "fixture", fact: {
  service: "github", environment: "dev", revision: head, issue: "#17", source: "read",
  binding: "reported", observedAt: now - 1, runAttempt: 1, workflowId: 70, state: "healthy", count: 1,
} };
const policy = "d".repeat(64);
const reads: DeliveryReads = {
  policy, todo: () => todo, localProof: () => true, links: [link], events: () => [], github: [report],
};

const legacy = {...report, fact: {...report.fact, checks: 3, failedChecks: 0, review: "approved" as const}};
const evidence = { policy, run: report.run, workflowId: 70, subject: "b".repeat(64) };
const pullReport: ScopedDeliveryGitHub = {...report, fact: {...report.fact, service: "githubPr", state: "open", prEvidence: evidence}};
const checkReport: ScopedDeliveryGitHub = {...report, fact: {...report.fact, service: "githubPrChecks", checks: 3, failedChecks: 0,
  prEvidence: {...evidence, checksAt: now - 2}}};
const reviewReport: ScopedDeliveryGitHub = {...report, fact: {...report.fact, service: "githubPrReviews", review: "approved",
  prEvidence: {...evidence, decisionAt: now - 2}}};
const complete = [report, pullReport, checkReport, reviewReport];

test("a successful workflow cannot certify all PR checks or advance to merge", () => {
  expect(projectTaskDelivery(item, scope, reads, now)).toMatchObject({ci: "incomplete", next: "ci"});
  expect(projectTaskDelivery(item, scope, {...reads, github: [legacy]}, now)).toMatchObject({ci: "incomplete", next: "ci"});
  expect(projectTaskDelivery(item, scope, {...reads, github: complete}, now)).toMatchObject({ci: "passed", next: "merge"});
});

test("expiry never turns an unresolved same-head CI failure into a pass", () => {
  const ageBoundary = now - 86_400_000;
  const oldLink = {...link, createdAt: ageBoundary - 60_000, updatedAt: now - 10};
  const events: DeliveryReads["events"] = () => [{linkId: 3, key: "ci:older", kind: "ci", headSha: head,
    round: 1, state: "queued", seenAt: ageBoundary}];
  for (const at of [now - 1, now, now + 1]) {
    expect(projectTaskDelivery(item, scope, {...reads, links: [oldLink], events}, at))
      .toMatchObject({feedback: "failed", ci: "failed", next: "ci"});
  }
  expect(projectTaskDelivery(item, scope, {...reads, links: [oldLink], events, github: complete}, now))
    .toMatchObject({feedback: "recorded", ci: "passed", next: "merge"});
});

test("closed and paused PRs do not advance even with complete checks", () => {
  for (const state of ["closed", "paused"] as const) {
    expect(projectTaskDelivery(item, scope, {...reads, links: [{...link, state}], github: complete}, now))
      .toMatchObject({pull: state, ci: "passed", next: "pull"});
  }
});

test("missing, stale, conflicting and imported review evidence cannot advance an open PR", () => {
  for (const review of ["missing", "stale", "changes"] as const) {
    const bad = {...reviewReport, fact: {...reviewReport.fact, review}};
    expect(projectTaskDelivery(item, scope, {...reads, github: [report, pullReport, checkReport, bad]}, now)).toMatchObject({ci: "incomplete", next: "ci"});
  }
  const contrary = {...reviewReport, fact: {...reviewReport.fact, review: "changes" as const}};
  expect(projectTaskDelivery(item, scope, {...reads, github: [...complete, contrary]}, now))
    .toMatchObject({ci: "incomplete", feedback: "failed", next: "ci"});
  expect(projectTaskDelivery(item, scope, {...reads, github: complete.map(entry => ({...entry, fact: {...entry.fact, source: "import" as const}}))}, now))
    .toMatchObject({ci: "unknown", next: "pull"});
});

test("matching job names do not clear a different workflow, run, attempt or policy", () => {
  for (const basic of [{...report, run: "110"}, {...report, fact: {...report.fact, workflowId: 71}},
    {...report, fact: {...report.fact, runAttempt: 2}}]) {
    expect(projectTaskDelivery(item, scope, {...reads, github: [basic, pullReport, checkReport, reviewReport]}, now))
      .toMatchObject({ci: "incomplete", next: "ci"});
  }
  expect(projectTaskDelivery(item, scope, {...reads, policy: "a".repeat(64), github: complete}, now))
    .toMatchObject({ci: "incomplete", next: "ci"});
  expect(projectTaskDelivery(item, scope, {...reads, github: [report, pullReport, checkReport,
    {...reviewReport, account: "other"}]}, now)).toMatchObject({ci: "incomplete", next: "ci"});
});

test("complete reports require one common subject and observation window", () => {
  const crossed = {...reviewReport, fact: {...reviewReport.fact,
    prEvidence: {...reviewReport.fact.prEvidence!, subject: "c".repeat(64)}}};
  const earlier = {...reviewReport, fact: {...reviewReport.fact, observedAt: now - 60_001,
    prEvidence: {...reviewReport.fact.prEvidence!, decisionAt: now - 60_002}}};
  for (const review of [crossed, earlier]) {
    expect(projectTaskDelivery(item, scope, {...reads, links: [{...link, createdAt: now - 120_000}],
      github: [report, pullReport, checkReport, review]}, now)).toMatchObject({ci: "incomplete", next: "ci"});
  }
});

test("delivery preserves verified local evidence and reports exact PR CI without claiming release", () => {
  expect(projectTaskDelivery(item, scope, reads, now)).toMatchObject({
    local: "verified", pull: "open", ci: "incomplete", release: "unknown", behavior: "unknown", next: "ci",
  });
});

test("mapped, stale, wrong-repo, wrong-head and wrong-order evidence cannot advance delivery", () => {
  for (const bad of [
    { ...report, repository: "another/reports" },
    { ...report, fact: { ...report.fact, binding: "mapped" as const } },
    { ...report, fact: { ...report.fact, observedAt: now - 86_400_000 } },
    { ...report, fact: { ...report.fact, revision: "c".repeat(40) } },
  ]) {
    expect(projectTaskDelivery(item, scope, {...reads, github: [bad]}, now)).toMatchObject({ ci: "unknown", release: "unknown" });
  }
  expect(projectTaskDelivery(item, scope, {...reads, links: [{...link, orderId: "other"}]}, now)).toMatchObject({ pull: "unknown", ci: "unknown" });
});

test("a later CI failure wins, an earlier attempt never supersedes it and lost feedback does not look green", () => {
  const prior = { ...report, fact: { ...report.fact, observedAt: now } };
  const failed = { ...report, fact: { ...report.fact, runAttempt: 2, state: "failed" as const } };
  expect(projectTaskDelivery(item, scope, {...reads, github: [prior, failed]}, now)).toMatchObject({ ci: "failed", next: "ci" });
  expect(projectTaskDelivery(item, scope, {...reads, github: []}, now)).toMatchObject({ ci: "unknown" });
});

const merged = "b".repeat(40);
const mergedLink = {...link, state: "merged" as const, mergeSha: merged, mergedAt: now - 20};
test("malformed merge receipts cannot advance delivery even with complete checks", () => {
  for (const bad of [{...mergedLink, mergeSha: "unknown"}, {...mergedLink, mergedAt: now + 1}]) {
    expect(projectTaskDelivery(item, scope, {...reads, links: [bad], github: complete}, now))
      .toMatchObject({pull: "unknown", ci: "passed", mergeProof: "unknown", next: "pull"});
  }
});

const image = "example/reports@sha256:" + "d".repeat(64);
const manifest: DeployManifest = {
  v: 1, kind: "deploy", project: scope.project, env: scope.environment, host: "dev",
  services: ["app"], images: {app: image}, sha: merged, migrations: [], compat: "none", backup: false,
  autoRollback: false, evidence: {verificationId: 5, policyHash: "copy"}, verify: {windows: 2, windowMs: 2000, sampleMs: 100},
  prodConfigChanged: [], firstNeoDeploy: true, reason: "Synthetic evidence",
};
const releaseRow: DeployRow = {
  id: 12, project: scope.project, folder: scope.folder, env: "dev", host: "dev", kind: "deploy", state: "live", attempt: 1,
  manifest, manifestHash: "fixture", proposalKey: "fixture", sha: merged, digests: manifest.images, evidenceId: 5,
  policyHash: "copy", migrationCompat: "none", breakGlass: false, proposedBy: "operator",
  approvedBy: "operator", approvedRef: "controlled", createdAt: now - 24, approvedAt: now - 18,
  startedAt: now - 16, endedAt: now - 3, updatedAt: now - 3,
  samples: [{at: now - 4, reached: true, services: [{service: "app", state: "running", image, restarts: 0}]}],
};
const release: NonNullable<DeliveryReads["release"]> = {
  row: releaseRow, live: {sha: merged, deployId: 12, at: now - 3, digests: manifest.images}, exactProof: revision => revision === merged,
};
const fromRelease = (receipt: NonNullable<DeliveryReads["release"]>, at = now) =>
  projectTaskDelivery(item, scope, {...reads, links: [mergedLink], github: complete, release: receipt}, at);

test("different merge SHA needs its own verification, pinned release and a separate behavior observation", () => {
  expect(fromRelease({...release, exactProof: () => false})).toMatchObject({
    mergeSha: merged, mergeProof: "unknown", ci: "passed", release: "unknown", behavior: "unknown", next: "mergeProof",
  });
  expect(fromRelease(release)).toMatchObject({mergeSha: merged, mergeProof: "verified", release: "recorded",
    releaseSha: merged, digests: ["sha256:" + "d".repeat(64)], health: "observed", behavior: "unknown", next: "observe"});
});

test("release evidence remains visible while current CI independently reports failure", () => {
  const failed = {...report, fact: {...report.fact, state: "failed" as const}};
  expect(projectTaskDelivery(item, scope, {...reads, links: [mergedLink], github: [failed], release}, now))
    .toMatchObject({ci: "failed", mergeProof: "verified", release: "recorded", behavior: "unknown", next: "ci"});
});

test("wrong release identity, outdated health, newer failures and rollback cannot claim working behavior", () => {
  const live = release.live!;
  expect(fromRelease({...release, live: {...live, deployId: 20}})).toMatchObject({release: "unknown", health: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, attempt: 0}})).toMatchObject({release: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, approvedAt: now - 30}})).toMatchObject({release: "unknown"});
  expect(fromRelease({...release, live: {...live, digests: { app: image.replace("d".repeat(64), "a".repeat(64)) }}})).toMatchObject({release: "unknown"});
  expect(fromRelease(release, now + 2500)).toMatchObject({release: "recorded", health: "unknown", behavior: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, startedAt: now - 3}})).toMatchObject({health: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, samples: [{at: now - 3, reached: false, services: []}]}}))
    .toMatchObject({release: "recorded", health: "failed", behavior: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, state: "rolled_back"}})).toMatchObject({release: "rolledBack", behavior: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, state: "failed"}})).toMatchObject({release: "failed", behavior: "unknown"});
  expect(fromRelease({...release, row: {...releaseRow, state: "superseded"}})).toMatchObject({release: "superseded", behavior: "unknown"});
});

test("the PR journal preserves a failed check until current complete reported checks clear it", () => {
  const events: DeliveryReads["events"] = () => [{linkId: 3, key: "ci:fixture", kind: "ci", headSha: head,
    round: 1, state: "queued", seenAt: now - 10}];
  expect(projectTaskDelivery(item, scope, {...reads, events}, now)).toMatchObject({feedback: "failed", ci: "failed", next: "ci"});
  expect(projectTaskDelivery(item, scope, {...reads, events, github: complete}, now)).toMatchObject({feedback: "recorded", ci: "passed"});
  expect(projectTaskDelivery(item, scope, {...reads, events: () => events(3, head).map(event => ({...event, headSha: merged}))}, now))
    .toMatchObject({feedback: "unknown", ci: "incomplete"});
});

test("the connected store supplies scoped identity only to an internal observer and stops after revocation", async () => {
  const {mkdirSync, mkdtempSync, renameSync, rmSync} = await import("node:fs");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const {openConnectionStore} = await import("../src/engine/connection-store");
  const {readConnection} = await import("../src/engine/connection-client");
  const {servicePlan} = await import("../src/engine/service-adapters");
  const {portfolioScope} = await import("../src/engine/workspace-portfolio");
  const {captureService, readServiceSummary} = await import("../src/engine/service-evidence");
  const root = mkdtempSync(join(tmpdir(), "neo-delivery-status-"));
  const directory = join(root, "connections");
  const store = openConnectionStore(directory);
  try {
    const selection = {project: scope.project, environment: scope.environment, name: "checks", account: "example",
      credentialRef: "GH_FIXTURE", scope: "actions:read", revision: head,
      target: {service: "github", repository: link.repo, run: report.run, pull: link.number}};
    const plan = servicePlan(selection);
    expect(store.configure(plan.connection)).toEqual({ok: true, revision: 1});
    const repo = {id: 44, full_name: link.repo};
    await captureService({root, directory, selection, revision: 1}, {
      receipt: {...plan.identity, account: selection.account, revision: head, url: plan.url, observedAt: now - 1},
      response: {id: Number(report.run), run_attempt: 1, head_sha: head, repository: repo, head_repository: repo,
        pull_requests: [{number: link.number, head: {sha: head, repo: {id: repo.id}}}], status: "completed", conclusion: "success"},
    }, {now: () => now, read: async () => { throw Error("offline receipt must not make a provider request"); }});
    const github: DeliveryReads["github"] = [];
    const observer = (fact: ScopedDeliveryGitHub["fact"], key: Omit<ScopedDeliveryGitHub, "fact">) => github.push({...key, fact});
    const checkout = join(root, scope.project);
    mkdirSync(join(checkout, ".git"), {recursive: true});
    const stamp = portfolioScope(scope.project, checkout)!.stamp;
    expect(readServiceSummary(root, scope.project, now, directory, () => true, checkout, observer)).toHaveLength(1);
    expect(github).toEqual([]); // Legacy export has never been bound to this checkout.
    const grant = store.rotate(plan.identity, 1, {
      value: "fixture-delivery-read", scopes: [selection.scope], expiresAt: Date.now() + 60_000,
    });
    if (!grant.ok) throw new Error("Cannot issue the local read fixture grant");
    await captureService({root: checkout, directory, selection, revision: grant.revision}, {live: true}, {
      now: () => now,
      admitted: () => true,
      monitor: {ref: "f".repeat(64), checkout: stamp, lease: crypto.randomUUID(), freshMs: 60_000},
      read: (store, input, flags) => readConnection(store, input, { ...flags, resolve: async () => ["8.8.8.8"],
        transport: async () => Response.json({ id: Number(report.run), run_attempt: 1, head_sha: head,
          repository: repo, head_repository: repo, pull_requests: [{ number: link.number, head: { sha: head, repo: { id: repo.id } } }],
          status: "completed", conclusion: "success" }),
      }),
    });
    const summaries = readServiceSummary(root, scope.project, now, directory, () => true, checkout, observer);
    expect(summaries).toHaveLength(1);
    expect(JSON.stringify(summaries)).not.toContain(link.repo);
    expect(github).toMatchObject([{repository: link.repo, run: report.run, fact: {runAttempt: 1, revision: head}}]);
    expect(projectTaskDelivery(item, scope, {...reads, github}, now)).toMatchObject({ci: "incomplete", pull: "open", next: "ci"});
    github.length = 0;
    readServiceSummary(root, scope.project, now + 60_000, directory, () => true, checkout, observer);
    expect(github).toEqual([]);
    renameSync(checkout, checkout + "-old");
    mkdirSync(join(checkout, ".git"), {recursive: true});
    readServiceSummary(root, scope.project, now, directory, () => true, checkout, observer);
    expect(github).toEqual([]);
    store.revoke(plan.identity);
    expect(readServiceSummary(root, scope.project, now, directory, () => true, checkout, observer)).toEqual([]);
    expect(github).toEqual([]);
  } finally { store.close(); rmSync(root, {recursive: true, force: true}); }
});
