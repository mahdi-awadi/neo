// W4 T5 (AC F.3): the §14 readers. Each returns its defaults for undefined and keeps the default for a bad value.
import { expect, test } from "bun:test";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { HARNESS_SECTIONS, applyCandidate, harnessCfgHash } from "../src/engine/efficiency-boot";
import {
  readSpendCfg, readBriefsCfg, readContextCfg, readTranscriptsCfg, readSubagentsCfg, readDocsAuditCfg, readReplayCfg,
  readChangeGateCfg, readWorkerEfficiency, SEARCHER_DEFAULTS, SPEND_DEFAULTS, BRIEFS_DEFAULTS, CONTEXT_DEFAULTS, DOCS_AUDIT_DEFAULTS,
} from "../src/engine/efficiency-cfg";

const NEO = "/neo";
const junk: unknown[] = [undefined, null, "x", 7, [], true];

test("defaults for undefined and non-objects", () => {
  for (const j of junk) {
    expect(readSpendCfg(j)).toEqual({ keepDays: 0, rateLimitSampleEveryMs: 900_000, windowGuard: "off", viewDays: 7, sinkFailureHold: 5, paceGuard: "off", paceSlack: 0.05 });
    expect(readBriefsCfg(j)).toEqual({ carrier: "brief", excludeDynamicSections: true, waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true });
    expect(readContextCfg(j)).toEqual({ live: false, compactFacts: false });
    expect(readTranscriptsCfg(j, NEO).cfg).toEqual({
      archive: { enabled: false, dir: "/neo/data/transcripts", keepDays: 30 }, localGc: false, factsDirtySample: 10, factsMaxChars: 1500,
    });
    expect(readTranscriptsCfg(j, NEO).refused).toBeUndefined();
    expect(readSubagentsCfg(j)).toEqual({
      planner: { maxTurns: 0, autoCompactWindow: 0 }, implementer: { maxTurns: 0, autoCompactWindow: 0 },
      backend: { maxTurns: 0, autoCompactWindow: 0 }, frontend: { maxTurns: 0, autoCompactWindow: 0 },
      searcher: { ...SEARCHER_DEFAULTS, tools: [...SEARCHER_DEFAULTS.tools] }, denyForks: false,
    });
    expect(readDocsAuditCfg(j)).toEqual({
      claudeMdMaxLines: 200, adrDir: "docs/adr", rulesDir: ".claude/rules",
      checkLinks: true, lookbackHours: 24, maxFiles: 0, maxFileBytes: 1_048_576,
    });
    expect(readReplayCfg(j)).toMatchObject({ enabled: false, worktreeRoot: join(tmpdir(), "neo-replay"), candidates: {} });
  }
  expect(SPEND_DEFAULTS.windowGuard).toBe("off");
  expect(BRIEFS_DEFAULTS.carrier).toBe("brief");
  expect(CONTEXT_DEFAULTS.live).toBe(false);
  expect(DOCS_AUDIT_DEFAULTS.maxFiles).toBe(0);
});

test("spend: good values kept, bad values keep the default", () => {
  expect(readSpendCfg({ keepDays: 14, rateLimitSampleEveryMs: 60_000, windowGuard: "enforce", viewDays: 14, sinkFailureHold: 3 })).toEqual({ keepDays: 14, rateLimitSampleEveryMs: 60_000, windowGuard: "enforce", viewDays: 14, sinkFailureHold: 3, paceGuard: "off", paceSlack: 0.05 });
  expect(readSpendCfg({})).toMatchObject({ viewDays: 7, sinkFailureHold: 5 });
  for (const bad of [0, -1, 2.5, "7", null]) expect(readSpendCfg({ viewDays: bad, sinkFailureHold: bad })).toMatchObject({ viewDays: 7, sinkFailureHold: 5 });
  expect(readSpendCfg({ windowGuard: "observe" }).windowGuard).toBe("observe");
  expect(readSpendCfg({ keepDays: 0 }).keepDays).toBe(0);
  for (const bad of [-1, 1.5, "3", Number.NaN, null]) expect(readSpendCfg({ keepDays: bad }).keepDays).toBe(0);
  for (const bad of [0, -5, "x", 2.5]) expect(readSpendCfg({ rateLimitSampleEveryMs: bad }).rateLimitSampleEveryMs).toBe(900_000);
  for (const bad of ["ON", "", 1, true, "Enforce"]) expect(readSpendCfg({ windowGuard: bad }).windowGuard).toBe("off");
});

test("briefs: carrier enum and flag", () => {
  expect(readBriefsCfg({ carrier: "system", excludeDynamicSections: false })).toEqual({ carrier: "system", excludeDynamicSections: false, waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true });
  for (const bad of ["SYSTEM", "x", 1, null]) expect(readBriefsCfg({ carrier: bad }).carrier).toBe("brief");
  for (const bad of ["false", 0, null]) expect(readBriefsCfg({ excludeDynamicSections: bad }).excludeDynamicSections).toBe(true);
});

test("context: flags are booleans only", () => {
  expect(readContextCfg({ live: true, compactFacts: true })).toEqual({ live: true, compactFacts: true });
  for (const bad of ["true", 1, null]) expect(readContextCfg({ live: bad, compactFacts: bad })).toEqual({ live: false, compactFacts: false });
});

test("transcripts: archive, dir resolution, keepDays, samples", () => {
  const t = readTranscriptsCfg({ archive: { enabled: true, dir: "var/t", keepDays: 0 }, factsDirtySample: 3, factsMaxChars: 0 }, NEO).cfg;
  expect(t.archive).toEqual({ enabled: true, dir: "/neo/var/t", keepDays: 0 });
  expect(t.factsDirtySample).toBe(3);
  expect(t.factsMaxChars).toBe(0); // 0 = none
  expect(readTranscriptsCfg({ archive: { dir: "/abs/t" } }, NEO).cfg.archive.dir).toBe("/abs/t");
  for (const bad of ["", 5, null]) expect(readTranscriptsCfg({ archive: { dir: bad } }, NEO).cfg.archive.dir).toBe("/neo/data/transcripts");
  for (const bad of [-1, 1.5, "x"]) {
    expect(readTranscriptsCfg({ archive: { keepDays: bad }, factsMaxChars: bad }, NEO).cfg.archive.keepDays).toBe(30);
    expect(readTranscriptsCfg({ factsMaxChars: bad }, NEO).cfg.factsMaxChars).toBe(1500);
  }
  for (const bad of [0, -1, "x"]) expect(readTranscriptsCfg({ factsDirtySample: bad }, NEO).cfg.factsDirtySample).toBe(10);
  for (const bad of ["yes", 1, null, []]) expect(readTranscriptsCfg({ archive: { enabled: bad } }, NEO).cfg.archive.enabled).toBe(false);
});

test("transcripts.localGc is refused without the archive, with a note", () => {
  const r = readTranscriptsCfg({ localGc: true }, NEO);
  expect(r.cfg.localGc).toBe(false);
  expect(r.refused).toContain("transcripts.localGc");
  const off = readTranscriptsCfg({ localGc: true, archive: { enabled: false } }, NEO);
  expect(off.cfg.localGc).toBe(false);
  expect(off.refused).toBeDefined();
  const ok = readTranscriptsCfg({ localGc: true, archive: { enabled: true } }, NEO);
  expect(ok.cfg.localGc).toBe(true);
  expect(ok.refused).toBeUndefined();
  expect(readTranscriptsCfg({ localGc: false }, NEO).refused).toBeUndefined();
  expect(readTranscriptsCfg({ localGc: "true", archive: { enabled: true } }, NEO).cfg.localGc).toBe(false);
});

test("subagents: caps, 0 = none, bad keeps 0, partial merges per agent", () => {
  const s = readSubagentsCfg({ planner: { maxTurns: 40, autoCompactWindow: 120000 }, backend: { maxTurns: -1, autoCompactWindow: 1.5 }, frontend: "x", other: { maxTurns: 9 } });
  expect(s.planner).toEqual({ maxTurns: 40, autoCompactWindow: 120000 });
  expect(s.backend).toEqual({ maxTurns: 0, autoCompactWindow: 0 });
  expect(s.frontend).toEqual({ maxTurns: 0, autoCompactWindow: 0 });
  expect(s.implementer).toEqual({ maxTurns: 0, autoCompactWindow: 0 });
  expect(Object.keys(s)).toEqual(["planner", "implementer", "backend", "frontend", "searcher", "denyForks"]);
  expect(readSubagentsCfg({ implementer: { maxTurns: 5 } }).implementer).toEqual({ maxTurns: 5, autoCompactWindow: 0 });
});

test("subagents.<name>.denyAgent (plan P2 2.6): set only when exactly true", () => {
  expect(readSubagentsCfg({ implementer: { denyAgent: true, maxTurns: 30 } }).implementer).toEqual({ maxTurns: 30, autoCompactWindow: 0, denyAgent: true });
  for (const bad of [false, "yes", 1, null]) expect("denyAgent" in readSubagentsCfg({ implementer: { denyAgent: bad } }).implementer).toBe(false);
});

test("docsAudit: good kept, bad keeps default, 0 = none for the caps", () => {
  const d = readDocsAuditCfg({ claudeMdMaxLines: 150, adrDir: "adr", rulesDir: "rules", checkLinks: false, lookbackHours: 48, maxFiles: 500, maxFileBytes: 0 });
  expect(d).toMatchObject({ claudeMdMaxLines: 150, adrDir: "adr", rulesDir: "rules", checkLinks: false, lookbackHours: 48, maxFiles: 500, maxFileBytes: 0 });
  for (const bad of [-1, 0, 1.5, "x"]) {
    expect(readDocsAuditCfg({ claudeMdMaxLines: bad, lookbackHours: bad })).toMatchObject({ claudeMdMaxLines: 200, lookbackHours: 24 });
  }
  for (const bad of [-1, 1.5, "x"]) expect(readDocsAuditCfg({ maxFiles: bad, maxFileBytes: bad })).toMatchObject({ maxFiles: 0, maxFileBytes: 1_048_576 });
  for (const bad of ["", 3, null]) expect(readDocsAuditCfg({ adrDir: bad, rulesDir: bad })).toMatchObject({ adrDir: "docs/adr", rulesDir: ".claude/rules" });
  expect(readDocsAuditCfg({ checkLinks: "no" }).checkLinks).toBe(true);
});

test("replay: enabled flag, absolute worktreeRoot kept, relative or bad = tmpdir default", () => {
  expect(readReplayCfg({ enabled: true, worktreeRoot: "/var/r" })).toMatchObject({ enabled: true, worktreeRoot: "/var/r" });
  for (const bad of ["rel/r", "", 4, null]) expect(isAbsolute(readReplayCfg({ worktreeRoot: bad }).worktreeRoot)).toBe(true);
  expect(readReplayCfg({ worktreeRoot: "rel" }).worktreeRoot).toBe(join(tmpdir(), "neo-replay"));
  expect(readReplayCfg({ enabled: "yes" }).enabled).toBe(false);
});

test("worker efficiency fields: subagentCacheTtl, maxConcurrentSubagents, taskBudgetTokens", () => {
  expect(readWorkerEfficiency(undefined)).toEqual({});
  expect(readWorkerEfficiency({ subagentCacheTtl: "1h", maxConcurrentSubagents: 0, taskBudgetTokens: 1 })).toEqual({ subagentCacheTtl: "1h", maxConcurrentSubagents: 0, taskBudgetTokens: 1 });
  expect(readWorkerEfficiency({ subagentCacheTtl: "5m", maxConcurrentSubagents: 4, taskBudgetTokens: 50000 })).toEqual({ subagentCacheTtl: "5m", maxConcurrentSubagents: 4, taskBudgetTokens: 50000 });
  for (const bad of ["2h", "", 5, null]) expect(readWorkerEfficiency({ subagentCacheTtl: bad })).toEqual({});
  for (const bad of [-1, 1.5, "3", null]) expect(readWorkerEfficiency({ maxConcurrentSubagents: bad })).toEqual({});
  for (const bad of [0, -1, 1.5, "3", null]) expect(readWorkerEfficiency({ taskBudgetTokens: bad })).toEqual({});
});

test("golden defaults keep golden runs off (caps 0, enabled false)", () => {
  const g = readReplayCfg({}).golden;
  expect(g).toMatchObject({
    enabled: false, cohort: "golden-v1", cron: "15 2 * * *", runsPerEntry: 3, entriesPerNight: 4, nightTokens: 0, weekTokens: 0,
    paceSource: "pace", proofRuns: 2, maxOverlayFiles: 10, maxDiffLines: 2000, projectChecks: true, allowUnnamedSymbols: false,
  });
  expect(g.candidate).toBeUndefined();
  expect(g.symbolPatterns.length).toBeGreaterThan(0);
  expect("Export named 'foo' not found in module".match(g.symbolPatterns[0]!)?.[1]).toBe("foo");
  expect(g.symbolPatterns.some((re) => re.exec("Cannot find module './x'")?.[1] === "./x")).toBe(true);
});

test("a bad golden value keeps its default", () => {
  const g = readReplayCfg({ golden: { enabled: "yes", runsPerEntry: 0, nightTokens: -1, paceSource: "x", cohort: "", candidate: 4, cron: 3 } }).golden;
  expect(g).toMatchObject({ enabled: false, runsPerEntry: 3, nightTokens: 0, paceSource: "pace", cohort: "golden-v1", cron: "15 2 * * *" });
  expect(g.candidate).toBeUndefined();
  const ok = readReplayCfg({ golden: { enabled: true, nightTokens: 5, paceSource: "guard", candidate: "c1" } }).golden;
  expect(ok).toMatchObject({ enabled: true, nightTokens: 5, paceSource: "guard", candidate: "c1" });
});

test("symbolPatterns drops a bad regex", () => {
  const g = readReplayCfg({ golden: { symbolPatterns: ["(unclosed", "No (\\w+) here", 5] } }).golden;
  expect(g.symbolPatterns.map((r) => r.source)).toEqual(["No (\\w+) here"]);
});

test("readChangeGateCfg defaults to auto", () => {
  expect(readChangeGateCfg(undefined)).toEqual({ mode: "auto" });
  expect(readChangeGateCfg({ mode: "bad" })).toEqual({ mode: "auto" });
  expect(readChangeGateCfg({ mode: "warn" })).toEqual({ mode: "warn" });
  expect(readChangeGateCfg({ mode: "off" })).toEqual({ mode: "off" });
});

test("harnessCfgHash changes when workerContext changes", () => {
  for (const k of ["workerContext", "sizes", "workerToolOutput"]) {
    expect(HARNESS_SECTIONS as readonly string[]).toContain(k);
    expect(harnessCfgHash({ [k]: { a: 1 } })).not.toBe(harnessCfgHash({ [k]: { a: 2 } }));
  }
});

test("applyCandidate refuses a key outside the harness sections", () => {
  const cfg = { port: 1, workerContext: { a: 1, b: { x: 1, y: 2 } }, replay: { candidates: { ok: { workerContext: { b: { x: 9 } } }, bad: { port: 2 } } } };
  const before = JSON.stringify(cfg);
  const r = applyCandidate(cfg, "ok") as Record<string, unknown>;
  expect(r.workerContext).toEqual({ a: 1, b: { x: 9, y: 2 } });
  expect(r.port).toBe(1);
  expect(JSON.stringify(cfg)).toBe(before);
  expect(applyCandidate(cfg, "bad")).toHaveProperty("error");
  expect(applyCandidate(cfg, "nope")).toHaveProperty("error");
});
