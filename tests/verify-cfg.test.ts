import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { tmpdir, homedir } from "node:os";
import {
  DEFAULT_VERIFY_CFG,
  DEFAULT_NO_PROGRESS_CFG,
  DEFAULT_VERBATIM_ORDER_CFG,
  readVerifyCfg,
  readNoProgressCfg,
  readVerbatimOrderCfg,
  verifyModeFor,
  projectVerifyCfg,
} from "../src/engine/verify-cfg";
import { loadConfig } from "../src/config";

const NEO = "/opt/neo";

test("defaults match spec section 10", () => {
  const c = readVerifyCfg(undefined, NEO);
  expect(c.mode).toBe("off");
  expect(c.checkRetries).toBe(2);
  expect(c.reportFinish).toBe(true);
  expect(c.stopHook).toEqual({ enabled: false, maxContinues: 8 });
  expect(c.staleRetries).toBe(1);
  expect(c.worktreeRoot).toBe(join(tmpdir(), "neo-verify"));
  expect(c.maxConcurrent).toBe(1);
  expect(c.checkTimeoutMs).toBe(1_800_000);
  expect(c.totalTimeoutMs).toBe(3_600_000);
  expect([c.maxOutputChars, c.excerptChars, c.excerptKeepDays]).toEqual([200_000, 4000, 90]);
  expect(c.failFast).toBe(false);
  expect(c.policyFiles).toContain("bunfig.toml");
  expect(c.policyFileMaxBytes).toBe(262_144);
  expect(c.env).toEqual({ CI: "1", NEO_VERIFY: "1" });
  expect(c.scratchGlobs).toEqual([".neo/evidence/**", ".neo/scratch/**"]);
  expect(c.evidenceDir).toBe(join(NEO, "data/evidence"));
  expect(c.captures).toEqual({ maxFiles: 24, maxBytes: 10_485_760 });
  expect(c.review).toEqual({
    enabled: true, minSize: "standard", maxDeficiencies: 10, maxTurns: 40,
    timeoutMs: 900_000, diffMaxChars: 60_000, attempts: 2, loadProjectRules: false,
  });
  expect(c.securitySignals).toEqual({ enabled: true, scanPath: join(homedir(), ".claude/security/scan.sh"), timeoutMs: 300_000 });
  expect(c.heldOut.root).toBe(join(NEO, "company/heldout"));
  expect(c.pathKinds.docs).toContain("docs/**");
  expect(c.projects).toEqual({});
  expect(DEFAULT_VERIFY_CFG.mode).toBe("off");
});

test("non-object input gives defaults", () => {
  expect(readVerifyCfg("x", NEO)).toEqual(readVerifyCfg({}, NEO));
  expect(readVerifyCfg(null, NEO)).toEqual(readVerifyCfg(undefined, NEO));
});

test("each bad value keeps its default", () => {
  const d = readVerifyCfg(undefined, NEO);
  const c = readVerifyCfg(
    {
      mode: "loud", checkRetries: -1, reportFinish: "yes", staleRetries: 1.5,
      worktreeRoot: "relative/dir", maxConcurrent: 0, checkTimeoutMs: "5",
      totalTimeoutMs: Infinity, maxOutputChars: NaN, failFast: 1,
      policyFiles: ["ok", 3], scratchGlobs: "x", env: { CI: 1 }, evidenceDir: "",
      stopHook: { enabled: "on", maxContinues: -2 },
      captures: { maxFiles: "a" }, review: { minSize: "huge", attempts: 0 },
      securitySignals: { scanPath: 5 }, heldOut: { root: 7 }, pathKinds: { docs: [1] },
      projects: { a: "nope", b: null },
    },
    NEO,
  );
  expect(c).toEqual(d);
});

test("good values are honoured; 0 retries allowed", () => {
  const c = readVerifyCfg(
    { mode: "enforce", checkRetries: 0, worktreeRoot: "/var/v", evidenceDir: "ev", failFast: true,
      stopHook: { enabled: true, maxContinues: 3 }, heldOut: { root: "/abs/h" },
      env: { A: "b" }, review: { minSize: "big" }, securitySignals: { scanPath: "~/x/scan.sh" } },
    NEO,
  );
  expect(c.mode).toBe("enforce");
  expect(c.checkRetries).toBe(0);
  expect(c.worktreeRoot).toBe("/var/v");
  expect(c.evidenceDir).toBe(join(NEO, "ev"));
  expect(c.heldOut.root).toBe("/abs/h");
  expect(c.stopHook).toEqual({ enabled: true, maxContinues: 3 });
  expect(c.env).toEqual({ A: "b" });
  expect(c.review.minSize).toBe("big");
  expect(c.securitySignals.scanPath).toBe(join(homedir(), "x/scan.sh"));
  expect(isAbsolute(c.worktreeRoot)).toBe(true);
});

test("project mode wins over global; unknown project mode falls back", () => {
  const c = readVerifyCfg(
    { mode: "observe", projects: { a: { mode: "enforce", checkRetries: 5, stopHook: true }, b: { mode: "bogus" }, c: { checkRetries: -3 } } },
    NEO,
  );
  expect(verifyModeFor(c, "a")).toBe("enforce");
  expect(verifyModeFor(c, "b")).toBe("observe");
  expect(verifyModeFor(c, "zzz")).toBe("observe");
  expect(projectVerifyCfg(c, "a")).toEqual({ mode: "enforce", checkRetries: 5, stopHook: true });
  expect(projectVerifyCfg(c, "c")).toEqual({ mode: "observe", checkRetries: 2, stopHook: false });
  expect(projectVerifyCfg(c, "none")).toEqual({ mode: "observe", checkRetries: 2, stopHook: false });
});

test("project can turn a global mode off", () => {
  const c = readVerifyCfg({ mode: "enforce", projects: { x: { mode: "off" } } }, NEO);
  expect(verifyModeFor(c, "x")).toBe("off");
});

test("noProgress defaults, overrides, bad regex", () => {
  expect(readNoProgressCfg(undefined)).toEqual(DEFAULT_NO_PROGRESS_CFG);
  expect(DEFAULT_NO_PROGRESS_CFG).toMatchObject({ enabled: false, repeat: 3, consult: true, maxPerRun: 2, noteMaxChars: 1500 });
  expect(new RegExp(DEFAULT_NO_PROGRESS_CFG.commandPattern).test("bun test x")).toBe(true);
  const c = readNoProgressCfg({ enabled: true, repeat: 5, commandPattern: "(" , maxPerRun: -1 });
  expect(c.enabled).toBe(true);
  expect(c.repeat).toBe(5);
  expect(c.commandPattern).toBe(DEFAULT_NO_PROGRESS_CFG.commandPattern);
  expect(c.maxPerRun).toBe(2);
  expect(readNoProgressCfg({ commandPattern: "^make " }).commandPattern).toBe("^make ");
});

test("verbatimOrder defaults and overrides", () => {
  expect(readVerbatimOrderCfg(undefined)).toEqual({ enabled: false, maxChars: 4000 });
  expect(DEFAULT_VERBATIM_ORDER_CFG.maxChars).toBe(4000);
  expect(readVerbatimOrderCfg({ enabled: true, maxChars: 100 })).toEqual({ enabled: true, maxChars: 100 });
  expect(readVerbatimOrderCfg({ enabled: "y", maxChars: 0 })).toEqual({ enabled: false, maxChars: 4000 });
});

test("loadConfig fills verify, noProgress, verbatimOrder, workers.review", () => {
  const d = mkdtempSync(join(tmpdir(), "neo-vcfg-"));
  const c0 = loadConfig(d);
  expect(c0.verify?.mode).toBe("off");
  expect(c0.verify?.evidenceDir).toBe(join(d, "data/evidence"));
  expect(c0.noProgress?.enabled).toBe(false);
  expect(c0.verbatimOrder?.enabled).toBe(false);
  expect(c0.workers.review).toEqual({});
  writeFileSync(join(d, "config.json"), JSON.stringify({
    verify: { mode: "observe", projects: { p: { mode: "enforce" } } },
    noProgress: { enabled: true },
    verbatimOrder: { enabled: true, maxChars: 10 },
    workers: { review: { model: "claude-sonnet-5-5" } },
  }));
  const c = loadConfig(d);
  expect(c.verify?.mode).toBe("observe");
  expect(verifyModeFor(c.verify!, "p")).toBe("enforce");
  expect(c.noProgress?.enabled).toBe(true);
  expect(c.verbatimOrder).toEqual({ enabled: true, maxChars: 10 });
  expect(c.workers.review.model).toBe("claude-sonnet-5-5");
});

test("verify: git read limits and the failure brief tail are config, not constants", () => {
  const c = readVerifyCfg({}, "/n");
  expect([c.gitTimeoutMs, c.gitMaxBytes, c.briefTailChars]).toEqual([60_000, 268_435_456, 1500]);
  const bad = readVerifyCfg({ gitTimeoutMs: -1, gitMaxBytes: "x", briefTailChars: 0 }, "/n");
  expect([bad.gitTimeoutMs, bad.gitMaxBytes, bad.briefTailChars]).toEqual([60_000, 268_435_456, 1500]);
  expect(readVerifyCfg({ briefTailChars: 800 }, "/n").briefTailChars).toBe(800);
});

test("verify.lintLineMax: how many lint findings the result line names (default 3)", () => {
  expect(readVerifyCfg({}, "/n").lintLineMax).toBe(3);
  expect(readVerifyCfg({ lintLineMax: -2 }, "/n").lintLineMax).toBe(3);
  expect(readVerifyCfg({ lintLineMax: 5 }, "/n").lintLineMax).toBe(5);
});

import { bugFor, DEFAULT_VERIFY_CFG as W2_DEFAULTS } from "../src/engine/verify-cfg";

test("verify.bug: defaults (spec §11)", () => {
  const b = readVerifyCfg(undefined, "/n").bug;
  expect(b).toMatchObject({ enabled: false, causeGate: true, reproRuns: 2, controlRun: true, maxTestFiles: 10, failExit: [1], junitMaxBytes: 1_048_576, causeFileMaxBytes: 2_097_152 });
  expect(b.testGlobs).toContain("**/*_test.go");
  expect(b.setupPatterns).toContain("Cannot find module");
  expect(b.assertionPatterns).toContain("AssertionError");
  expect(b).toEqual(W2_DEFAULTS.bug);
  for (const p of [...b.setupPatterns, ...b.assertionPatterns]) expect(() => new RegExp(p)).not.toThrow();
});

test("verify.bug: bad values keep their defaults", () => {
  const d = W2_DEFAULTS.bug;
  const b = readVerifyCfg({ bug: { enabled: "y", causeGate: 0, reproRuns: -1, controlRun: "n", maxTestFiles: 0, failExit: [0], junitMaxBytes: "x", causeFileMaxBytes: -2, setupPatterns: ["("], assertionPatterns: ["a".repeat(201)], testGlobs: [] } }, "/n").bug;
  expect(b).toEqual(d);
  expect(readVerifyCfg({ bug: { failExit: [256] } }, "/n").bug.failExit).toEqual([1]);
  expect(readVerifyCfg({ bug: { failExit: [1.5] } }, "/n").bug.failExit).toEqual([1]);
  expect(readVerifyCfg({ bug: "x" }, "/n").bug).toEqual(d);
});

test("verify.bug: good values are read", () => {
  const b = readVerifyCfg({ bug: { enabled: true, reproRuns: 3, failExit: [1, 2], setupPatterns: ["boom"] } }, "/n").bug;
  expect([b.enabled, b.reproRuns, b.failExit, b.setupPatterns]).toEqual([true, 3, [1, 2], ["boom"]]);
});

test("bugFor: the project's value over the global one", () => {
  const c = readVerifyCfg({ bug: { enabled: true }, projects: { a: { bug: false }, b: { bug: true }, c: { bug: "x" } } }, "/n");
  expect(bugFor(c, "a")).toBe(false);
  expect(bugFor(c, "c")).toBe(true);
  const off = readVerifyCfg({ projects: { b: { bug: true } } }, "/n");
  expect(bugFor(off, "b")).toBe(true);
  expect(bugFor(off, "z")).toBe(false);
});
