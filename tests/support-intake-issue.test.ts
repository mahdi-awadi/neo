import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import { openInbox } from "../src/engine/inbox";
import { openLedger } from "../src/engine/ledger";
import { servicePlan } from "../src/engine/service-adapters";
import { openServiceMonitor } from "../src/engine/service-monitor";
import { loadMonitorScope } from "../src/engine/service-monitor-scope";
import { serviceMonitorState } from "../src/engine/service-monitor-state";
import { importSupportIssue } from "../src/engine/support-issue";
import { portfolioScope } from "../src/engine/workspace-portfolio";

const cleanups: (() => void)[] = [];
const clock = Date.now;
afterEach(() => {
  Date.now = clock;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("protected GitHub issue import sees only settled exact dev facts and dedupes refreshes without resolving the case", async () => {
  let now = clock();
  Date.now = () => now;
  const temp = mkdtempSync(join(tmpdir(), "neo-support-issue-"));
  cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
  const operatorRoot = join(temp, "operator"), workRoot = join(temp, "projects");
  const project = "fixture", root = join(workRoot, project), directory = join(operatorRoot, "connections");
  mkdirSync(operatorRoot, { mode: 0o700 });
  mkdirSync(root, { recursive: true });
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", root, ...args]);
    expect(run.exitCode).toBe(0);
    return run.stdout.toString().trim();
  };
  git("init", "-q");
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture", "--allow-empty");
  commit();
  const revision = git("rev-parse", "HEAD");
  const checkout = portfolioScope(project, root)!.stamp;
  const ledgerPath = join(operatorRoot, "ledger.sqlite");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  const ledger = openLedger(ledgerPath);
  cleanups.push(() => ledger.close?.());
  const inboxPath = join(operatorRoot, "inbox.db");
  const inbox = openInbox(inboxPath, { supportEnabled: true });
  cleanups.push(() => inbox.close());
  const store = openConnectionStore(directory);
  cleanups.push(() => store.close());
  const repository = "demo/fixture", number = 42, account = "fixture-account", scope = "issues:read", name = "fixture-issue";
  const selection = { project, environment: "dev", name, account, credentialRef: "FIXTURE_ISSUE",
    revision, scope, target: { service: "githubIssue", repository, number } };
  const plan = servicePlan(selection);
  expect(store.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
  expect(store.rotate(plan.identity, 1, { value: "synthetic-issue-fixture", scopes: [scope],
    expiresAt: now + 86_400_000 })).toEqual({ ok: true, revision: 2 });

  const manifestPath = join(operatorRoot, "monitor.json");
  const manifest = { version: 1, enabled: true, workerUids: [(process.geteuid?.() ?? 0) + 10_000],
    workRoot, operatorRoot, directory, ledger: ledgerPath, maxPerPass: 1,
    groups: [{ root, project, checkout, environment: "dev", revision, freshMs: 90_000, windowMs: 60_000,
      correlate: false, pins: [{ task: "issue", selection, grantRevision: 2, intervalMs: 60_000 }] }] };
  const save = () => writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  save();
  const importer = () => importSupportIssue(manifestPath, name, inboxPath);

  let payload: Record<string, unknown> = { repository_url: "https://api.github.com/repos/wrong/repo", number,
    state: "open", body: "synthetic private issue body" };
  let reads = 0;
  const monitor = openServiceMonitor(manifestPath, { resolve: async () => ["8.8.8.8"],
    transport: async () => { reads++; return Response.json(payload); } });
  cleanups.push(() => monitor.close());
  expect(() => importer()).toThrow("held");
  expect((await monitor.tick()).results[0]?.outcome).toBe("unavailable");
  expect(() => importer()).toThrow("held");
  now += 60_001;
  payload.repository_url = "https://api.github.com/repos/" + repository;
  payload.pull_request = { url: "https://api.github.com/repos/demo/fixture/pulls/42" };
  expect((await monitor.tick()).results[0]?.outcome).toBe("unavailable");
  expect(() => importer()).toThrow("held");
  now += 120_001;
  delete payload.pull_request;
  expect((await monitor.tick()).results[0]?.outcome).toBe("changed");
  const receipt = importer();
  expect(receipt.status).toBe("new");
  expect(inbox.support.get(receipt.caseId)).toMatchObject({ scope: { project, folder: root, checkout, customerId: null }, acceptance: null });
  const detail = inbox.support.sources(receipt.caseId).items[0]!;
  expect(detail).toMatchObject({ channel: "github", item: null, issue: { account, repository, number, revision } });
  expect(JSON.stringify(detail)).not.toContain("synthetic private issue body");
  expect(reads).toBe(3);

  now += 60_001;
  payload.state = "closed";
  expect((await monitor.tick()).results[0]?.outcome).toBe("changed");
  expect(importer()).toEqual({ ...receipt, status: "replay" });
  expect(inbox.support.get(receipt.caseId)?.acceptance).toBeNull();

  const loaded = loadMonitorScope(manifestPath);
  const pin = loaded.pins[0]!;
  const state = serviceMonitorState(ledger, loaded.id, new Set([pin.ref]));
  now += 60_001;
  expect(state.reserve(pin, now, now + 1000, () => true)).toBeTruthy();
  expect(() => importer()).toThrow("held");
  now += 90_001;
  expect(() => importer()).toThrow("held");
  expect((await monitor.tick()).results[0]?.outcome).toBe("unavailable");
  now += 60_001;
  expect((await monitor.tick()).results[0]?.outcome).toBe("changed");
  commit();
  expect(() => importer()).toThrow("held");
  git("reset", "--hard", revision);
  manifest.enabled = false;
  save();
  expect(() => importer()).toThrow("held");
  manifest.enabled = true;
  save();
  expect(importer()).toEqual({ ...receipt, status: "replay" });
  expect(store.revoke(plan.identity, 2)).toEqual({ ok: true, revision: 3 });
  expect(() => importer()).toThrow("held");
});
