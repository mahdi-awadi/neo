// W5 T22 (spec 8.11; AC 5.1.1, 5.1.2, 5.1.8, I.2, I.3): per-environment probes and environment-aware W2 facts.
// No network: the probes use an injected fetch; hosts are never contacted.
import { test, expect, describe, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createGitRead, git } from "../src/engine/git-read";
import { runScan, type ScanDeps } from "../src/engine/producers/scan";
import { readAttentionCfg } from "../src/engine/producers/engine";
import type { Fetcher } from "../src/engine/producers/probe";
import type { DeployTarget, Environment } from "../src/engine/deploy-types";
import { createIncidentTick } from "../src/engine/incident-tick";
import { DEFAULT_INCIDENTS_CFG } from "../src/engine/diagnose-cfg";
import type { NeoConfig } from "../src/config";
import { DEFAULT_WHAT_CHANGED_CFG } from "../src/engine/diagnose-cfg";
import { whatChanged } from "../src/engine/what-changed";
import { deployEnvFacts, projectView, renderProject } from "../src/engine/project-view";

const root = mkdtempSync(join(tmpdir(), "deploy-probes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const H = 3_600_000;
const NOW = Date.now();

const g = (cwd: string, env: Record<string, string>, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8", env: { ...process.env, ...env },
  }).trim();

/** Repo `gold` with three commits dated 200h, 100h and 1h before NOW. */
function repo(): { work: string; dir: string; shas: string[] } {
  const work = mkdtempSync(join(root, "w-"));
  const dir = join(work, "gold");
  mkdirSync(dir);
  g(dir, {}, "init", "-q", "-b", "main");
  const shas: string[] = [];
  for (const [f, ago] of [["a", 200], ["b", 100], ["c", 1]] as const) {
    writeFileSync(join(dir, f), f);
    const iso = new Date(NOW - ago * H).toISOString();
    g(dir, { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso }, "add", f);
    g(dir, { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso }, "commit", "-q", "-m", f);
    shas.push(g(dir, {}, "rev-parse", "HEAD"));
  }
  return { work, dir, shas };
}

const target = (env: Environment, over: Partial<DeployTarget> = {}): DeployTarget => ({
  project: "gold", folder: "/x", env, host: `${env}-host`, owner: "external", primary: env === "prod", domains: [],
  deployedVersionUrl: `http://${env}.test/version`, deployedVersionPath: "version", healthUrl: `http://${env}.test/health`,
  imageTag: "{sha}", identity: "label", prodConfigGlobs: [], ...over,
});

/** A fake fetch: version answers per host, health per host; a host in `down` answers 503. */
function fakeFetch(versions: Record<string, string>, down: string[] = []): { fetch: Fetcher; calls: string[] } {
  const calls: string[] = [];
  const fetch: Fetcher = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const env = u.hostname.split(".")[0]!;
    if (u.pathname !== "/version" && down.includes(env)) return new Response("", { status: 503 });
    if (u.pathname === "/version") return new Response(JSON.stringify({ version: versions[env] }));
    return new Response("ok");
  };
  return { fetch, calls };
}

function scanDeps(work: string, over: Partial<ScanDeps>): ScanDeps {
  const ledger = openLedger(":memory:");
  const dir = join(work, "gold");
  ledger.recordOrder({ id: crypto.randomUUID(), source: "neo", folder: dir, task: "t", chatId: 1, createdAt: 1 });
  return {
    ledger, registry: createRegistry(), read: createGitRead({ timeoutMs: 10_000 }), workRoot: work, neoFolder: join(work, "neo"),
    attention: readAttentionCfg(undefined), projects: { gold: { deployBranch: "main" } }, now: () => NOW, probeTimeoutMs: 5_000, ...over,
  };
}
const meta = (l: Ledger, k: string) => l.getMeta(k)?.value as Record<string, unknown> | undefined;

describe("the scan probes each environment", () => {
  test("writes deploy:<p>:<env> and probe:<p>:<env>, mirrors the primary to the old keys", async () => {
    const { work, shas } = repo();
    const { fetch } = fakeFetch({ prod: shas[0]!, dev: shas[1]! }, ["dev"]);
    const d = scanDeps(work, { fetch, deployTargets: (p) => (p === "gold" ? [target("prod"), target("dev")] : []) });
    await runScan(d);
    expect(meta(d.ledger, "deploy:gold:prod")).toMatchObject({ sha: shas[0], undeployed: 2, branch: "main" });
    expect(meta(d.ledger, "deploy:gold:dev")).toMatchObject({ sha: shas[1], undeployed: 1 });
    expect(meta(d.ledger, "probe:gold:prod")).toMatchObject({ ok: true });
    expect(meta(d.ledger, "probe:gold:dev")).toMatchObject({ ok: false });
    expect(meta(d.ledger, "deploy:gold")).toEqual(meta(d.ledger, "deploy:gold:prod")!);
    expect(meta(d.ledger, "probe:gold")).toEqual(meta(d.ledger, "probe:gold:prod")!);
  });

  test("a new sha in one environment is one deploy_seen with env and by probe; the same sha again is none", async () => {
    const { work, shas } = repo();
    const versions: Record<string, string> = { prod: shas[0]!, dev: shas[2]! };
    const { fetch } = fakeFetch(versions);
    const d = scanDeps(work, { fetch, deployTargets: () => [target("prod"), target("dev")] });
    await runScan(d);
    await runScan(d);
    versions.dev = shas[1]!;
    await runScan(d);
    const seen = d.ledger.listEvents({ kind: "deploy_seen" }).map((e) => e.data as Record<string, unknown>);
    expect(seen.filter((e) => e.env === "prod")).toHaveLength(1);
    expect(seen.filter((e) => e.env === "dev").map((e) => e.to)).toEqual([shas[1], shas[2]]);
    expect(seen.every((e) => e.by === "probe")).toBe(true);
    expect(seen.find((e) => e.env === "dev" && e.to === shas[1])).toMatchObject({ from: shas[2] });
  });

  test("a project without environments writes exactly today's rows", async () => {
    const { work, shas } = repo();
    const { fetch } = fakeFetch({ prod: shas[0]! });
    const d = scanDeps(work, {
      fetch, projects: { gold: { deployBranch: "main", deployedVersionUrl: "http://prod.test/version", healthUrl: "http://prod.test/health" } },
      deployTargets: () => [],
    });
    await runScan(d);
    expect(meta(d.ledger, "deploy:gold")).toMatchObject({ sha: shas[0], undeployed: 2 });
    expect(meta(d.ledger, "probe:gold")).toMatchObject({ ok: true });
    expect(meta(d.ledger, "deploy:gold:prod")).toBeUndefined();
    const seen = d.ledger.listEvents({ kind: "deploy_seen" }).map((e) => e.data as Record<string, unknown>);
    expect(seen).toHaveLength(1);
    expect("env" in seen[0]!).toBe(false);
    expect("by" in seen[0]!).toBe(false);
  });

  test("a removed environment loses its rows; no primary leaves the old keys empty", async () => {
    const { work, shas } = repo();
    const { fetch } = fakeFetch({ prod: shas[0]!, dev: shas[0]! });
    let ts = [target("prod"), target("dev")];
    const d = scanDeps(work, { fetch, deployTargets: () => ts });
    await runScan(d);
    ts = [target("dev")]; // dev is the only one, so primary by the registry's rule (kept as given here)
    ts = [target("dev", { primary: false })];
    await runScan(d);
    expect(meta(d.ledger, "deploy:gold:prod")).toBeUndefined();
    expect(meta(d.ledger, "probe:gold:prod")).toBeUndefined();
    expect(meta(d.ledger, "deploy:gold:dev")).toBeDefined();
    expect(meta(d.ledger, "deploy:gold")).toBeUndefined();
    expect(meta(d.ledger, "probe:gold")).toBeUndefined();
  });
});

describe("undeployed housekeeping", () => {
  const rows = (l: Ledger) => l.attentionRows("gold", "deploy").filter((r) => r.kind === "undeployed");
  test("raised per environment after undeployedNoticeHours, resolved by a newer deploy, never with 0", async () => {
    const { work, shas } = repo();
    const versions: Record<string, string> = { prod: shas[0]!, dev: shas[2]! };
    const { fetch } = fakeFetch(versions);
    let hours = 72;
    const d = scanDeps(work, { fetch, deployTargets: () => [target("prod"), target("dev")], undeployedNoticeHours: () => hours });
    await runScan(d);
    // prod: oldest undeployed commit is 100h old (> 72h); dev has nothing undeployed
    expect(rows(d.ledger).map((r) => [r.key, r.severity, r.resolvedAt])).toEqual([["prod", "low", undefined]]);
    hours = 200;
    await runScan(d);
    expect(rows(d.ledger).every((r) => r.resolvedAt !== undefined)).toBe(true);
    hours = 72;
    await runScan(d);
    expect(rows(d.ledger).filter((r) => r.resolvedAt === undefined)).toHaveLength(1);
    versions.prod = shas[2]!;
    await runScan(d);
    expect(rows(d.ledger).every((r) => r.resolvedAt !== undefined)).toBe(true);
    versions.prod = shas[0]!;
    hours = 0;
    await runScan(d);
    expect(rows(d.ledger).filter((r) => r.resolvedAt === undefined)).toHaveLength(0);
  });

  test("0 raises nothing on a fresh ledger", async () => {
    const { work, shas } = repo();
    const { fetch } = fakeFetch({ prod: shas[0]! });
    const d = scanDeps(work, { fetch, deployTargets: () => [target("prod")], undeployedNoticeHours: () => 0 });
    await runScan(d);
    expect(rows(d.ledger)).toEqual([]);
  });
});

describe("what_changed last-deploy:<env>", () => {
  test("uses that environment's deploy; plain last-deploy keeps today's meaning", async () => {
    const { dir, shas } = repo();
    const led = openLedger(":memory:");
    led.recordDeploySeen("gold", dir, undefined, shas[0]!, NOW - 50 * H, "main", { env: "prod", by: "probe" });
    led.recordDeploySeen("gold", dir, undefined, shas[1]!, NOW - 10 * H, "main", { env: "dev", by: "probe" });
    led.setMeta("deploy:gold:prod", { at: NOW - H, sha: shas[0] }, NOW);
    led.setMeta("deploy:gold:dev", { at: NOW - H, sha: shas[1] }, NOW);
    led.setMeta("deploy:gold", { at: NOW - H, sha: shas[0] }, NOW);
    const deps = { read: createGitRead({ timeoutMs: 10_000 }), ledger: led, cfg: DEFAULT_WHAT_CHANGED_CFG, now: () => NOW };
    const prod = await whatChanged({ project: "gold", folder: dir, since: "last-deploy:prod" }, deps);
    const dev = await whatChanged({ project: "gold", folder: dir, since: "last-deploy:dev" }, deps);
    const plain = await whatChanged({ project: "gold", folder: dir, since: "last-deploy" }, deps);
    expect(prod).toMatchObject({ window: { from: { label: `deployed ${shas[0]!.slice(0, 7)}` } } });
    expect(dev).toMatchObject({ window: { from: { label: `deployed ${shas[1]!.slice(0, 7)}` } } });
    expect(plain).toMatchObject({ window: { from: { label: `deployed ${shas[0]!.slice(0, 7)}` } } }); // deploy:<p> meta, as today
    const none = await whatChanged({ project: "gold", folder: dir, since: "last-deploy:staging" }, deps);
    expect(none).toEqual({ error: "no deploy recorded for gold in staging" });
    expect(await whatChanged({ project: "gold", folder: dir, since: "last-deploy:qa" }, deps)).toMatchObject({ error: expect.stringContaining("since must be") });
  });
});

describe("the incident tick follows the environment", () => {
  const cfg = { incidents: { ...DEFAULT_INCIDENTS_CFG, enabled: true, sources: [] }, observability: { prodTelemetry: "never" } } as unknown as NeoConfig;
  const mk = (led: Ledger, workRoot: string) => createIncidentTick({
    ledger: led, cfg: () => cfg, run: (async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 })) as never,
    neoFolder: join(root, "neo"), workRoot, now: () => NOW, git,
  });

  test("a dev deploy never marks a prod incident deployed; the prod one does", async () => {
    const { work, dir, shas } = repo();
    const led = openLedger(":memory:");
    const row = led.upsertIncidentFromSource(
      { fingerprint: "f", title: "Boom", count: 3, firstSeen: NOW - 5 * H, lastSeen: NOW - H, project: "gold", folder: dir, source: "command", env: "prod" }, NOW - 5 * H,
    ).row;
    led.updateIncident(row.id, { state: "fix_verified", fixSha: shas[1], fixVerifiedAt: NOW - 3 * H }, NOW - 3 * H);
    led.setMeta("deploy:gold:dev", { at: NOW, sha: shas[2], branch: "main", undeployed: 0 }, NOW); // holds the fix
    led.setMeta("deploy:gold:prod", { at: NOW, sha: shas[0], branch: "main", undeployed: 2 }, NOW); // does not
    const tick = mk(led, work);
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("fix_verified");
    led.setMeta("deploy:gold:prod", { at: NOW, sha: shas[2], branch: "main", undeployed: 0 }, NOW);
    await tick();
    expect(led.incidentById(row.id)).toMatchObject({ state: "deployed", deployedSha: shas[2] });
  });

  test("without per-environment rows the old deploy:<p> key still decides", async () => {
    const { work, dir, shas } = repo();
    const led = openLedger(":memory:");
    const row = led.upsertIncidentFromSource(
      { fingerprint: "f", title: "Boom", count: 3, firstSeen: NOW - 5 * H, lastSeen: NOW - H, project: "gold", folder: dir, source: "command", env: "prod" }, NOW - 5 * H,
    ).row;
    led.updateIncident(row.id, { state: "fix_verified", fixSha: shas[1], fixVerifiedAt: NOW - 3 * H }, NOW - 3 * H);
    led.setMeta("deploy:gold", { at: NOW, sha: shas[2], branch: "main", undeployed: 0 }, NOW);
    await mk(led, work)();
    expect(led.incidentById(row.id)!.state).toBe("deployed");
  });

  test("a dev incident takes the deploys around its first sighting from dev and env-less rows only", async () => {
    const { work, dir } = repo();
    const led = openLedger(":memory:");
    led.recordDeploySeen("gold", dir, undefined, "legacy", NOW - 9 * H);
    led.recordDeploySeen("gold", dir, "legacy", "prodsha", NOW - 8 * H, "main", { env: "prod", by: "probe" });
    const src = { project: "gold", kind: "command", env: "dev", command: ["errs"], timeoutMs: 1000, maxItems: 50 };
    const c = { incidents: { ...DEFAULT_INCIDENTS_CFG, enabled: true, sources: [src] }, observability: { prodTelemetry: "never" } } as unknown as NeoConfig;
    const out = JSON.stringify({ fingerprint: "f1", title: "Boom", count: 3, firstSeen: NOW - H, lastSeen: NOW - 60_000 });
    const tick = createIncidentTick({
      ledger: led, cfg: () => c, run: (async () => ({ exit: 0, stdout: out, stderr: "", timedOut: false, truncated: false, durationMs: 1 })) as never,
      neoFolder: join(root, "neo"), workRoot: work, now: () => NOW, git,
    });
    await tick();
    expect(led.listIncidents({ limit: 1 })[0]).toMatchObject({ whatChangedTo: "legacy" });
  });
});

describe("deployFacts per environment for the project view", () => {
  test("fresh rows give undeployed facts per environment; stale or missing give none; errors name why", () => {
    const led = openLedger(":memory:");
    led.setMeta("deploy:gold:prod", { at: NOW, sha: "a".repeat(40), branch: "main", undeployed: 3 }, NOW);
    led.setMeta("deploy:gold:dev", { at: NOW, error: "HTTP 503" }, NOW);
    led.setMeta("deploy:gold:staging", { at: NOW - 10 * H, sha: "b".repeat(40), branch: "main", undeployed: 1 }, NOW);
    const f = deployEnvFacts(led, "gold", ["prod", "dev", "staging"], NOW, H);
    expect(f).toEqual({ prod: { undeployed: 3, deployBranch: "main", deployedSha: "aaaaaaa" }, dev: { deployError: "HTTP 503" } });
    expect(deployEnvFacts(led, "gold", [], NOW, H)).toEqual({});
  });

  test("projectView carries deployEnvs only with targets, renders one line per environment, and health uses the primary's healthUrl", async () => {
    const { work, dir, shas } = repo();
    const led = openLedger(":memory:");
    led.recordOrder({ id: "o1", source: "neo", folder: dir, task: "t", chatId: 1, createdAt: 1 });
    led.setMeta("deploy:gold:prod", { at: NOW, sha: shas[0], branch: "main", undeployed: 2 }, NOW);
    led.setMeta("probe:gold", { at: NOW, ok: false, error: "HTTP 503" }, NOW);
    const base = { ledger: led, registry: createRegistry(), read: createGitRead({ timeoutMs: 10_000 }), projects: {}, neoFolder: join(work, "neo") };
    const plain = (await projectView(base, "gold", NOW))!;
    expect("deployEnvs" in plain.git).toBe(false);
    const withT = (await projectView({ ...base, deployTargets: () => [target("prod")] }, "gold", NOW))!;
    expect(withT.git.deployEnvs).toEqual({ prod: { undeployed: 2, deployBranch: "main", deployedSha: shas[0]!.slice(0, 7) } });
    expect(withT.health).toBe("down");
    expect(renderProject(withT, NOW, { maxLines: 40 })).toContain(`deploy (prod): 2 commits not deployed (main @ ${shas[0]!.slice(0, 7)} live)`);
  });
});
