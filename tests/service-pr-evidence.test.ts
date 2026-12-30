import { expect, test } from "bun:test";
import { normalizeService, servicePlan } from "../src/engine/service-adapters";

const at = Date.UTC(2026, 11, 30, 11);
const repository = "demo/canary";
const api = "https://api.github.com/repos/" + repository;
const revision = "a".repeat(40);
const policy = "b".repeat(64);
const common = { repository, workflowId: 70, pull: 17, run: "109", attempt: 2, policy, author: 7 };
const selection = { project: "canary", environment: "dev", account: "fixture", name: "pr",
  credentialRef: "PR_READ", revision };

const checks = { ...selection, scope: "actions:read", target: { ...common, service: "githubPrChecks", contexts: ["lint", "unit"] } };
const reviews = { ...selection, scope: "pull_requests:read", target: { ...common, service: "githubPrReviews", reviewers: [8, 9] } };
const pull = { ...selection, scope: "pull_requests:read", target: { ...common, service: "githubPr" } };
const job = {id: 401, run_id: 109, run_attempt: 2, run_url: api + "/actions/runs/109", head_sha: revision,
  name: "lint", status: "completed", conclusion: "success",
  completed_at: new Date(at - 30_000).toISOString()};
const jobs = {total_count: 2, jobs: [job, {...job, id: 402, name: "unit"}]};
const review = { id: 91, user: {id: 8}, commit_id: revision, state: "APPROVED",
  submitted_at: new Date(at - 10_000).toISOString(), pull_request_url: api + "/pulls/17" };
const repo = {id: 79, full_name: repository};
const pr = {number: 17, url: api + "/pulls/17", state: "open", draft: false,
  created_at: new Date(at - 3_600_000).toISOString(), user: {id: 7},
  base: {repo}, head: {repo, sha: revision}};

test("an attempt jobs page provides only explicitly required, exact-run contexts", () => {
  const plan = servicePlan(checks);
  expect(plan.url).toBe(api + "/actions/runs/109/attempts/2/jobs");
  expect(normalizeService(plan, jobs, at, "read")).toMatchObject({state: "healthy", checks: 2, failedChecks: 0, runAttempt: 2});
  for (const raw of [{...jobs, total_count: 3}, {...jobs, jobs: [job, {...job, id: 402, name: "other"}]},
    {...jobs, jobs: [job, {...job, id: 402, run_id: 110}]}, {...jobs, jobs: [job, {...job, id: 402, run_attempt: 1}]},
    {...jobs, jobs: [job, {...job, id: 402}]}, {...jobs, jobs: [job, {...job, id: 402, name: "unit", completed_at: "2020-01-01T00:00:00Z"}]}]) {
    expect(() => normalizeService(plan, raw, at, "read")).toThrow("response");
  }
  const pending = { ...job, id: 403, name: "extra", status: "queued", conclusion: null, completed_at: null };
  expect(normalizeService(plan, {total_count: 3, jobs: [...jobs.jobs, pending]}, at, "read")).toMatchObject({state: "pending"});
  for (const raw of [{total_count: 30, jobs: Array.from({length: 30}, (_, id) => ({...job, id: 500 + id}))},
    {total_count: 3, jobs: [...jobs.jobs, {...pending, status: "unrecognized"}]}]) {
    expect(() => normalizeService(plan, raw, at, "read")).toThrow("response");
  }
  expect(() => servicePlan({...checks, scope: "checks:write"})).toThrow("selection");
});

test("reviews and current PR head are separate read facts", () => {
  const plan = servicePlan(reviews);
  expect(plan.url).toBe(api + "/pulls/17/reviews");
  expect(normalizeService(plan, [review], at, "read")).toMatchObject({review: "approved"});
  expect(normalizeService(plan, [{...review, commit_id: "c".repeat(40)}], at, "read")).toMatchObject({review: "stale"});
  expect(normalizeService(plan, [review, {...review, id: 92, user: {id: 9}, state: "CHANGES_REQUESTED"}], at, "read")).toMatchObject({review: "changes"});
  expect(normalizeService(plan, [review, {...review, id: 92, state: "DISMISSED"}], at, "read")).toMatchObject({review: "missing"});
  expect(normalizeService(plan, [{...review, submitted_at: "2020-01-01T00:00:00Z"}], at, "read")).toMatchObject({review: "stale"});
  expect(() => normalizeService(plan, [{...review, pull_request_url: api + "/pulls/12"}], at, "read")).toThrow("response");
  const subject = servicePlan(pull);
  expect(subject.url).toBe(api + "/pulls/17");
  expect(normalizeService(subject, pr, at, "read")).toMatchObject({state: "open", issue: "#17"});
  expect(() => normalizeService(subject, {...pr, head: {...pr.head, sha: "c".repeat(40)}}, at, "read")).toThrow("response");
  expect(() => normalizeService(subject, {...pr, head: {...pr.head, repo: {...repo, id: 80}}}, at, "read")).toThrow("response");
});

test("the operator monitor independently persists PR, jobs and reviews for delivery", async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { openLedger } = await import("../src/engine/ledger");
  const { openConnectionStore } = await import("../src/engine/connection-store");
  const { openServiceMonitor } = await import("../src/engine/service-monitor");
  const { portfolioScope } = await import("../src/engine/workspace-portfolio");
  const { readServiceSummary } = await import("../src/engine/service-evidence");
  const { projectTaskDelivery } = await import("../src/engine/delivery-status");
  const root = mkdtempSync(join(tmpdir(), "neo-pr-evidence-"));
  const workRoot = join(root, "projects");
  const checkout = join(workRoot, selection.project);
  const operatorRoot = join(root, "operator");
  mkdirSync(operatorRoot, {mode: 0o700});
  mkdirSync(checkout, {recursive: true});
  expect(Bun.spawnSync(["git", "init", "-q", checkout], {cwd: root}).exitCode).toBe(0);
  const ledgerPath = join(operatorRoot, "ledger.sqlite");
  writeFileSync(ledgerPath, "", {mode: 0o600});
  const ledger = openLedger(ledgerPath);
  const directory = join(operatorRoot, "connections");
  const store = openConnectionStore(directory);
  const clock = Date.now;
  let now = at;
  Date.now = () => now;
  const inputs = [
    checks, reviews, pull,
    {...selection, scope: "actions:read", target: {service: "github", repository, pull: 17, run: "109"}},
  ];
  const bodies = [jobs, [review], pr, { id: 109, workflow_id: 70, run_attempt: 2, head_sha: revision, repository: repo, head_repository: repo,
    pull_requests: [{number: 17, head: {sha: revision, repo: {id: repo.id}}}], status: "completed", conclusion: "success"}];
  try {
    ledger.savePolicy(checkout, policy, {}, at - 1000);
    ledger.acceptPolicy(checkout, policy, "operator", at - 1000);
    const pins = inputs.map((entry, index) => {
      const selection = {...entry, name: "pr-" + index, credentialRef: "PR_READ_" + index};
      const plan = servicePlan(selection);
      expect(store.configure(plan.connection)).toEqual({ok: true, revision: 1});
      expect(store.rotate(plan.identity, 1, {value: "synthetic-token-" + index, scopes: [selection.scope], expiresAt: at + (index === 1 ? 140_000 : 600_000)}))
        .toEqual({ok: true, revision: 2});
      return {task: "ci", selection, grantRevision: 2, intervalMs: 60_000};
    });
    const file = join(operatorRoot, "monitor.json");
    writeFileSync(file, JSON.stringify({
      version: 1, enabled: true, workRoot, operatorRoot, directory, ledger: ledgerPath,
      workerUids: [(process.geteuid?.() ?? 0) + 10_000], maxPerPass: 4,
      groups: [{root: checkout, project: selection.project, checkout: portfolioScope(selection.project, checkout)!.stamp,
        environment: selection.environment, revision, freshMs: 60_000, windowMs: 60_000, correlate: false, pins}],
    }), {mode: 0o600});
    let partial = true;
    const calls: number[] = [];
    const plans = pins.map(pin => servicePlan(pin.selection));
    const monitor = openServiceMonitor(file, {
      resolve: async (name) => {
        expect(name).toBe("api.github.com");
        return ["8.8.8.8"];
      },
      transport: async (url, init) => {
        const index = plans.findIndex(plan => new URL(plan.url).pathname === new URL(url).pathname);
        expect(index).toBeGreaterThanOrEqual(0);
        calls.push(index);
        expect(init.method).toBe("GET");
        return Response.json(bodies[index], partial && index === 1 ?
          {headers: {link: '<https://api.github.com/repos/demo/canary/pulls/17/reviews?page=2>; rel="next"'}} : undefined);
      },
    });
    try {
      const scope = { project: selection.project, folder: checkout, environment: "dev" as const };
      const item = { taskId: "t", todoId: 7, state: "verified", verificationId: 4, checkedRevision: revision,
        risk: "none", action: "none", owner: "none", canDelegate: false } as const;
      const link = { id: 3, project: scope.project, folder: checkout, origin: "agent", todoId: 7, orderId: "fixture",
        repo: repository, number: 17, state: "open", headSha: revision, title: "", url: "https://github.com/" + repository + "/pull/17",
        headBranch: "fix", baseBranch: "main", rounds: 0, deliveredRound: 0, roundsBase: 0,
        createdAt: at - 120_000, updatedAt: at - 1 } as const;
      function result(expectedPolicy = policy) {
        const github: import("../src/engine/delivery-status").ScopedDeliveryGitHub[] = [];
        const output = readServiceSummary(operatorRoot, scope.project, now, directory, () => true, checkout,
          (fact, scope) => github.push({...scope, fact}), ledger);
        expect(output.map(fact => fact.service)).toEqual(["github"]);
        return projectTaskDelivery(item, scope, {github, policy: expectedPolicy, links: [link], events: () => [], localProof: () => true,
          todo: () => ({ id: 7, project: scope.project, folder: checkout, status: "done", orderId: "fixture" }) as import("../src/engine/ledger").TodoRow}, now);
      }
      expect((await monitor.tick()).results.filter(row => row.outcome === "changed")).toHaveLength(3);
      expect(result()).toMatchObject({ci: "incomplete", next: "ci"});
      partial = false;
      now += 121_000;
      expect((await monitor.tick()).results).toHaveLength(4);
      expect(result()).toMatchObject({ci: "passed", feedback: "recorded", next: "merge"});
      expect(result("c".repeat(64))).toMatchObject({ci: "incomplete", next: "ci"});
      now = at + 140_000;
      expect(result()).toMatchObject({ci: "incomplete", next: "ci"});

      const nextPolicy = "c".repeat(64);
      ledger.savePolicy(checkout, nextPolicy, {}, now);
      ledger.acceptPolicy(checkout, nextPolicy, "operator", now);
      now = at + 182_000;
      calls.length = 0;
      expect((await monitor.tick()).results).toHaveLength(1);
      expect(calls).toEqual([3]);
      expect(result(nextPolicy)).toMatchObject({ci: "incomplete", next: "ci"});
    } finally { monitor.close(); }
  } finally { Date.now = clock; store.close(); ledger.close?.(); rmSync(root, {recursive: true, force: true}); }
});
