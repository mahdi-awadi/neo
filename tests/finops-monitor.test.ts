import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import type { ConnectionTransport } from "../src/engine/connection-client";
import { openLedger } from "../src/engine/ledger";
import { finopsOpportunities } from "../src/engine/finops-opportunities";
import type { PlannerConfirmedFact } from "../src/engine/planner-types";
import { servicePlan } from "../src/engine/service-adapters";
import { openServiceMonitor } from "../src/engine/service-monitor";
import { portfolioScope } from "../src/engine/workspace-portfolio";

const originalNow = Date.now;
let cleanups: (() => void)[] = [];
afterEach(() => {
  Date.now = originalNow;
  cleanups.reverse().forEach(fn => fn());
  cleanups = [];
});

test("settled monitor samples qualify only under live exact dev pins and comparable quote evidence", async () => {
  const temp = mkdtempSync(join(tmpdir(), "neo-finops-monitor-"));
  cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
  const operator = join(temp, "operator"), workRoot = join(temp, "work"), root = join(workRoot, "alpha");
  mkdirSync(operator, { mode: 0o700 });
  mkdirSync(root, { recursive: true });
  function git(args: string[]) {
    const run = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: root });
    expect(run.exitCode).toBe(0);
    return run.stdout.toString().trim();
  }
  git(["init", "-q"]);
  git(["commit", "-qm", "fixture", "--allow-empty"]);
  const revision = git(["rev-parse", "HEAD"]);
  const { stamp } = portfolioScope("alpha", root)!;
  const ledgerPath = join(operator, "ledger.sqlite");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  const ledger = openLedger(ledgerPath);
  cleanups.push(() => ledger.close?.());
  const directory = join(operator, "connections");
  const store = openConnectionStore(directory);
  cleanups.push(() => store.close());

  let at = Date.UTC(2026, 8, 1, 0, 0, 20);
  Date.now = () => at;
  const step = 15 * 60_000;
  const pins = ["web", "jobs"].flatMap(resource => (["cpuPercent", "containerHealth"] as const).map(signal => {
    const selection = { project: "alpha", environment: "dev", name: resource + "-" + signal.toLowerCase(), account: "account",
      credentialRef: "MONITOR_" + resource.toUpperCase() + "_" + signal.toUpperCase(), revision, scope: "metrics:read",
      target: { service: "operations", host: "metrics.example.invalid", resource, signal,
        ...(signal === "cpuPercent" && { limit: 90 }) } };
    const plan = servicePlan(selection);
    expect(store.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
    expect(store.rotate(plan.identity, 1, { value: "simulated-only", scopes: ["metrics:read"], expiresAt: at + 86_400_000 })).toEqual({ ok: true, revision: 2 });
    return { task: "operations", selection, grantRevision: 2, intervalMs: 60_000 };
  }));
  const config = {
    version: 1, enabled: true, workerUids: [(process.geteuid?.() ?? 0) + 10_000],
    workRoot, operatorRoot: operator, directory, ledger: ledgerPath, maxPerPass: 4,
    incidents: { confirmations: 2, maxTasksPerDay: 0, topN: 1 },
    finops: { windowMs: 3600_000, minimumSpanMs: 1800_000, maximumGapMs: step, minimumSamples: 3,
      lowPeakPercent: 20, headroomPercent: 30, compatibleCpu: { "web-cpupercent": "pool-a", "jobs-cpupercent": "pool-a" } },
    groups: [pins.slice(0, 2), pins.slice(2)].map((selected, index) => ({
      root, project: "alpha", checkout: stamp, environment: "dev", revision, freshMs: step + 60_000,
      windowMs: 60_000 - index * 1000, correlate: false, pins: selected,
    })),
  };
  const manifest = join(operator, "monitor.json");
  writeFileSync(manifest, JSON.stringify(config), { mode: 0o600 });
  let sampledAt = at;
  const actual = [5.5, 0, 11, 12];
  let index = 0, calls = 0, incompatible = false;
  const transport: ConnectionTransport = async url => {
    calls++;
    const path = new URL(url).pathname;
    const pin = pins.find(row => path.endsWith("/" + row.selection.target.signal + "/" + row.selection.target.resource))!;
    const { signal, resource } = pin.selection.target;
    return Response.json({ status: "success", data: { resultType: "vector", result: [{
      metric: { __name__: "neo_" + signal, neo_project: "alpha", neo_env: "dev", neo_account: "account",
        neo_resource: incompatible && signal === "cpuPercent" && resource === "web" ? "wrong-resource" : resource, neo_revision: revision },
      value: [sampledAt / 1000, signal === "cpuPercent" ? String(actual[index]) : "1"],
    }] } });
  };
  const monitor = openServiceMonitor(manifest, { resolve: async () => ["8.8.8.8"], transport });
  cleanups.push(() => monitor.close());
  const projects = new Map([["alpha", { folder: root, stamp }]]);
  function read() {
    const reader = openServiceMonitor(manifest, { readOnly: true, ledgerPath });
    try { return reader.finops(at, projects); }
    finally { reader.close(); }
  }

  for (index = 0; index < 3; index++) {
    sampledAt = at;
    await monitor.tick();
    if (index < 2) at += step;
  }
  expect(calls).toBe(12);
  const observed = read();
  expect(calls).toBe(12);
  expect(observed.series).toHaveLength(4);
  expect(observed.eligible.has(stamp)).toBe(true);
  expect(observed.series.map(row => row.samples.length)).toEqual([3,3,3,3]);

  const scope = { kind: "project" as const, environment: "dev" as const, project: "alpha", stamp };
  const period = { start: "2026-09-01", end: "2026-10-01" };
  const cost: PlannerConfirmedFact = { id: "cost", scope, revision: 1, kind: "infrastructure-cost", resource: observed.series.find(row => row.resource === "web")!.resourceKey,
    money: { currency: "USD", minor: 5000, exponent: 2 }, sourceId: "source", sourceLine: "cost",
    observed: "2026-09-01", effective: "2026-09-01", period, confirmedAt: at, digest: "a".repeat(64) };
  const quote: PlannerConfirmedFact = { ...cost, id: "quote", kind: "alternative-quote", sourceLine: "quote",
    money: { ...cost.money, minor: 2000 }, fees: { ...cost.money, minor: 500 } };
  const result = finopsOpportunities(observed.series, [cost, quote], at, observed.policy);
  expect(result.resources.find(row => row.resource === "web")?.metrics[0]).toMatchObject({
    average: 5.5, peak: 11, unit: "percent", coverage: { count: 3, maxGapMs: step },
  });
  const webReview = (rows: typeof result.proposals) => rows.find(row => row.kind === "resize-down" && row.resources[0]?.resource === "web");
  expect(webReview(result.proposals)?.comparison?.netDifference.minor).toBe(2500);
  expect(result.proposals.find(row => row.kind === "consolidate")?.comparison).toBeNull();
  const attempts = [
    { ...quote, resource: "web" },
    { ...quote, resource: observed.series.find(row => row.resource === "jobs")!.resourceKey },
    { ...quote, period: { ...period, end: "2026-10-02" } },
    { ...quote, fees: undefined },
    { ...quote, money: { ...quote.money, currency: "EUR" } },
  ];
  for (const other of attempts) {
    expect(webReview(finopsOpportunities(observed.series, [cost, other], at, observed.policy).proposals)?.comparison).toBeNull();
  }
  for (const [currentCost, currentQuote] of [
    [cost, { ...quote, effective: "2028-04-04" }],
    [cost, { ...quote, effective: "2026-09-02" }],
    [{ ...cost, effective: "2026-09-02" }, quote],
    [cost, { ...quote, scope: { ...scope, stamp: "b".repeat(64) } }],
    [cost, { ...quote, confirmedAt: at + 1 }],
  ] as const) {
    expect(webReview(finopsOpportunities(observed.series, [currentCost, currentQuote], at, observed.policy).proposals)?.comparison).toBeNull();
  }
  expect(webReview(finopsOpportunities(observed.series, [cost, quote, { ...quote, id: "ambiguous" }], at, observed.policy).proposals)
    ?.comparison).toBeNull();
  const wider = { ...observed.policy!, windowMs: 120 * 60_000 };
  const shared = observed.series.map(row => {
    if (row.resource !== "web" || row.signal !== "cpuPercent") return row;
    const first = row.samples[0]!;
    return { ...row, samples: [
      { ...first, at: first.at - 2 * step, value: 82 },
      { ...first, at: first.at - step, value: 81 },
      ...row.samples,
    ] };
  });
  const forWeb = (rows: typeof result.proposals) => rows.filter(row => row.resources.some(resource => resource.resource === "web"));
  expect(forWeb(finopsOpportunities(shared, [cost, quote], at, wider).proposals)).toEqual([]);
  const high = shared.map(row => row.resource === "web" && row.signal === "cpuPercent" ? { ...row, samples: row.samples.map(
    (sample, i) => ({ ...sample, value: [99, 98, 79, 78, 4][i]! }),
  ) } : row);
  const review = forWeb(finopsOpportunities(high, [cost, quote], at, wider).proposals);
  expect(review).toHaveLength(1);
  expect(review[0]).toMatchObject({ kind: "resize-up", peaks: [79], window: { start: at - 2 * step, end: at } });
  const low = shared.map(row => row.resource === "web" && row.signal === "cpuPercent" ? { ...row, samples: row.samples.map(
    (sample, i) => ({ ...sample, value: [19, 18, 5, 3, 4][i]! }),
  ) } : row);
  const lowReview = forWeb(finopsOpportunities(low, [cost, quote], at, wider).proposals);
  expect(lowReview.find(proposal => proposal.kind === "resize-down")?.peaks).toEqual([5]);
  expect(lowReview.find(proposal => proposal.kind === "consolidate")?.peaks).toEqual([5, 11]);
  // The secondary health signal must remain current even when CPU and behavior are refreshed.
  const threeSignals = observed.series.flatMap(row => {
    const latest = row.samples.at(-1)!;
    const refreshed = { ...latest, at: latest.at + 60_000 };
    if (row.signal === "cpuPercent") return [{ ...row, samples: [...row.samples, refreshed] }];
    return [row, { ...row, signal: "behavior" as const, samples: [...row.samples, refreshed].map(sample => ({
      ...sample, signal: "behavior" as const,
    })) }];
  });
  const boundary = at + step;
  const lastCurrent = finopsOpportunities(threeSignals, [], boundary, observed.policy);
  expect(lastCurrent.resources.every(row => row.reasons.length === 0)).toBe(true);
  expect(lastCurrent.proposals.map(proposal => proposal.kind)).toEqual(["resize-down", "resize-down", "consolidate"]);
  expect(lastCurrent.proposals.every(proposal => proposal.expiresAt === boundary + 1)).toBe(true);
  const expired = finopsOpportunities(threeSignals, [], boundary + 1, observed.policy);
  expect(expired.resources.every(row => row.reasons.includes("insufficient-coverage"))).toBe(true);
  expect(expired.proposals).toEqual([]);

  const earlierDeadline = at + 1000;
  const revocable = threeSignals.map(row => row.signal === "containerHealth" ? { ...row, expiresAt: earlierDeadline }
    : { ...row, samples: row.samples.slice(0, -1) });
  expect(finopsOpportunities(revocable, [], earlierDeadline - 1, observed.policy).proposals).toHaveLength(3);
  expect(finopsOpportunities(revocable, [], earlierDeadline, observed.policy).proposals).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/example\.invalid|simulated-only|credential/);

  // The repeated timestamp cannot add proof and a failed latest polling result suppresses advice.
  at += 60_000;
  index = 2;
  incompatible = true;
  await monitor.tick();
  let after = read();
  expect(after.series.find(row => row.resource === "jobs" && row.signal === "cpuPercent")?.samples).toHaveLength(3);
  expect(after.eligible.has(stamp)).toBe(false);
  expect(webReview(finopsOpportunities(after.series, [cost, quote], at, after.policy).proposals)).toBeUndefined();
  expect(store.revoke(servicePlan(pins[2]!.selection).identity).ok).toBe(true);
  after = read();
  expect(after.series.find(row => row.resource === "jobs" && row.signal === "cpuPercent")?.samples).toEqual([]);

  at += 2 * step;
  expect(read().series.flatMap(row => row.samples)).toEqual([]);
  git(["commit", "-qm", "replacement", "--allow-empty"]);
  expect(read().series).toEqual([]);
});
