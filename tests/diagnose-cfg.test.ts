import { test, expect } from "bun:test";
import {
  DEFAULT_WHAT_CHANGED_CFG, readWhatChangedCfg, DEFAULT_INCIDENTS_CFG, readIncidentsCfg, incidentSweepCfg,
  DEFAULT_OBSERVABILITY_CFG, readObservabilityCfg, DEFAULT_BISECT_CFG, readBisectCfg,
} from "../src/engine/diagnose-cfg";

test("whatChanged: defaults and bad values", () => {
  const d = readWhatChangedCfg(undefined);
  expect(d).toEqual(DEFAULT_WHAT_CHANGED_CFG);
  expect(d).toMatchObject({ enabled: false, maxCommits: 50, maxEvents: 30, maxChars: 6000, gitTimeoutMs: 10_000, maxFileBytes: 262_144 });
  expect(d.dependencyFiles).toContain("package.json");
  expect(d.migrationGlobs).toEqual(["**/migrations/**", "**/migrate/**", "**/*.sql"]);
  const bad = readWhatChangedCfg({ enabled: "y", maxCommits: -1, maxEvents: "x", maxChars: 0, dependencyFiles: [], configGlobs: [1], migrationGlobs: "no" });
  expect(bad).toEqual(DEFAULT_WHAT_CHANGED_CFG);
  expect(readWhatChangedCfg({ enabled: true, maxCommits: 5, dependencyFiles: ["a.lock"] })).toMatchObject({ enabled: true, maxCommits: 5, dependencyFiles: ["a.lock"] });
});

test("incidents: defaults", () => {
  const d = readIncidentsCfg(undefined);
  expect(d).toEqual(DEFAULT_INCIDENTS_CFG);
  expect(d).toMatchObject({ enabled: false, readEveryMs: 3_600_000, observeDays: 7, reopenGraceMs: 600_000, actionGraceDays: 3, sources: [], projects: {} });
  expect(d.engineFaults).toEqual({ excludeComponents: ["ingress", "inbox"], lookbackDays: 7 });
  expect(d.sweep).toEqual({ topN: 3, maxTodosPerDay: 3, halfLifeDays: 2, retryAfterDays: 7, maxAttempts: 2, size: "standard" });
});

test("incidents: bad scalars keep defaults", () => {
  const c = readIncidentsCfg({ enabled: 1, readEveryMs: -5, observeDays: "x", sweep: { topN: 0, size: "huge", maxAttempts: -1 }, engineFaults: { lookbackDays: -1, excludeComponents: [3] } });
  expect(c).toEqual(DEFAULT_INCIDENTS_CFG);
});

test("incidents: sources are validated; a bad one is dropped and warned", () => {
  const warns: string[] = [];
  const c = readIncidentsCfg({
    sources: [
      { project: "a", kind: "engine-faults", env: "dev" },
      { project: "a", kind: "command", env: "prod", command: ["sh", "-c", "x"], timeoutMs: 5000, maxItems: 10 },
      { project: "a", kind: "tracker2", env: "dev" },
      { project: "a", kind: "command", env: "staging", command: ["x"] },
      { project: "a", kind: "command", env: "dev" },
      { project: "a", kind: "command", env: "dev", command: [] },
      { kind: "engine-faults", env: "dev" },
      "junk",
    ],
  }, (m) => warns.push(m));
  expect(c.sources).toEqual([
    { project: "a", kind: "engine-faults", env: "dev", timeoutMs: 60_000, maxItems: 200 },
    { project: "a", kind: "command", env: "prod", command: ["sh", "-c", "x"], timeoutMs: 5000, maxItems: 10 },
  ]);
  expect(warns.length).toBe(6);
  expect(readIncidentsCfg({ sources: "nope" }).sources).toEqual([]);
});

test("incidents: sweep and per-project sweep merge field by field", () => {
  const c = readIncidentsCfg({ sweep: { topN: 5 }, projects: { p: { sweep: { maxTodosPerDay: 1, size: "big" } }, q: "bad" } });
  expect(c.sweep).toEqual({ ...DEFAULT_INCIDENTS_CFG.sweep, topN: 5 });
  expect(incidentSweepCfg(c, "p")).toEqual({ ...c.sweep, maxTodosPerDay: 1, size: "big" });
  expect(incidentSweepCfg(c, "other")).toEqual(c.sweep);
  expect(incidentSweepCfg(c, "q")).toEqual(c.sweep);
});

test("observability: prodTelemetry defaults to never; only never/redacted accepted", () => {
  expect(readObservabilityCfg(undefined)).toEqual(DEFAULT_OBSERVABILITY_CFG);
  expect(DEFAULT_OBSERVABILITY_CFG.enabled).toBe(false);
  expect(DEFAULT_OBSERVABILITY_CFG.prodTelemetry).toBe("never");
  expect(readObservabilityCfg({ prodTelemetry: "always" }).prodTelemetry).toBe("never");
  expect(readObservabilityCfg({ prodTelemetry: true }).prodTelemetry).toBe("never");
  expect(readObservabilityCfg({ prodTelemetry: "redacted" }).prodTelemetry).toBe("redacted");
});

test("bisect: defaults and bad values", () => {
  expect(readBisectCfg(undefined)).toEqual({ guard: false, oracleMaxBytes: 65_536 });
  expect(readBisectCfg({ guard: "x", oracleMaxBytes: -1 })).toEqual(DEFAULT_BISECT_CFG);
  expect(readBisectCfg({ guard: true, oracleMaxBytes: 10 })).toEqual({ guard: true, oracleMaxBytes: 10 });
});

test("whatChanged: diff, manifest and label limits are config (W2 T16 review)", () => {
  const c = readWhatChangedCfg({});
  expect([c.maxDiffLines, c.maxManifestReads, c.maxLabels, c.maxLabelChars]).toEqual([20_000, 40, 3, 60]);
  const bad = readWhatChangedCfg({ maxDiffLines: -1, maxManifestReads: "x", maxLabels: 0, maxLabelChars: 1.5 });
  expect([bad.maxDiffLines, bad.maxManifestReads, bad.maxLabels, bad.maxLabelChars]).toEqual([20_000, 40, 3, 60]);
  expect(readWhatChangedCfg({ maxLabels: 5 }).maxLabels).toBe(5);
});

test("incidents: a tracker source needs url, org, trackerProject and tokenEnv; bad ones are dropped", () => {
  const warns: string[] = [];
  const ok = { project: "a", kind: "tracker", env: "dev", url: "https://trk.example.org/", org: "acme", trackerProject: "shop", tokenEnv: "TRK_READ_VAR" };
  const c = readIncidentsCfg({ sources: [ok, { ...ok, url: "ftp://x" }, { ...ok, org: "a/b" }, { ...ok, trackerProject: undefined }, { ...ok, tokenEnv: "bad name" }] }, (m) => warns.push(m));
  expect(c.sources).toHaveLength(1);
  expect(c.sources[0]).toMatchObject({ kind: "tracker", url: "https://trk.example.org", org: "acme", trackerProject: "shop", tokenEnv: "TRK_READ_VAR" });
  expect(warns).toHaveLength(4);
});
