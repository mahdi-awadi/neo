import { profileDeps } from "../src/engine/worker-profile";
import { AUTO_MEMORY_DEFAULTS, CORRECTIONS_DEFAULTS } from "../src/engine/learn-cfg";
import { HISTORY_DEFAULTS } from "../src/engine/history/defaults";
import { BACKUP_DEFAULTS } from "../src/engine/backup/cfg";
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, recordConfigRefusals } from "../src/config";
import { DEFAULT_DECISION_SETTLE } from "../src/engine/decision-settle";
import { readProjectsCfg } from "../src/engine/producers/git";

const dir = () => mkdtempSync(join(tmpdir(), "neo-cfg-"));

test("Codex own-work permissions load defaults and explicit settings", () => {
  expect(loadConfig(dir()).codexOwnWork).toEqual({ enabled: true, dockerSocket: "/var/run/docker.sock" });
  for (const codexOwnWork of [{ enabled: false }, { enabled: true, dockerSocket: "/run/local-dev.sock" }]) {
    const root = dir();
    writeFileSync(join(root, "config.json"), JSON.stringify({ codexOwnWork }));
    expect(loadConfig(root).codexOwnWork).toEqual({ dockerSocket: "/var/run/docker.sock", ...codexOwnWork });
  }
});

test("malformed Codex own-work settings fail closed without echoing values", () => {
  const saved = console.warn; const warnings: string[] = [];
  console.warn = message => warnings.push(String(message));
  try {
    for (const codexOwnWork of [null, {}, true, { enabled: "sensitive-value" }, { enabled: true, dockerSocket: "tcp://sensitive-value" }]) {
      const root = dir();
      writeFileSync(join(root, "config.json"), JSON.stringify({ codexOwnWork }));
      expect(loadConfig(root).codexOwnWork?.enabled).toBe(false);
    }
    expect(warnings).toHaveLength(5);
    expect(warnings.every(message => message.includes("codexOwnWork"))).toBe(true);
    expect(warnings.join(" ")).not.toContain("sensitive-value");
  } finally { console.warn = saved; }
});

test("project Docker false and malformed restrictions never enable global defaults", () => {
  for (const value of [false, "relative.sock", true, null, "/run/unsafe\nsocket"]) {
    expect(readProjectsCfg({ project: { trackedBranches: ["dev"], codexDockerSocket: value } })).toEqual({ project: { trackedBranches: ["dev"], codexDockerSocket: false } });
  }
  expect(readProjectsCfg({ project: { codexNetworkDomains: ["*"] } })).toEqual({ project: { codexDockerSocket: false } });
});

test("own-work networking defaults to public and can be disabled in config", () => {
  expect(loadConfig(dir()).workerNetwork).toEqual({ ownWork: "public" });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workerNetwork: { ownWork: "disabled" } }));
  expect(loadConfig(d).workerNetwork).toEqual({ ownWork: "disabled" });
});

test("a supplied malformed worker network setting fails closed and warns without echoing its value", () => {
  const saved = console.warn;
  const warnings: string[] = [];
  console.warn = (message) => warnings.push(String(message));
  try {
    for (const workerNetwork of [null, {}, "public", { ownWork: "accidental-public-secret" }, { ownWork: true }]) {
      const d = dir();
      writeFileSync(join(d, "config.json"), JSON.stringify({ workerNetwork }));
      expect(loadConfig(d).workerNetwork).toEqual({ ownWork: "disabled" });
    }
    expect(warnings).toHaveLength(5);
    expect(warnings.every((message) => message.includes("workerNetwork"))).toBe(true);
    expect(warnings.join(" ")).not.toContain("accidental-public-secret");
  } finally { console.warn = saved; }
});

test("idleCloseMs defaults to 24h", () => {
  expect(loadConfig(dir()).idleCloseMs).toBe(24 * 60 * 60 * 1000);
});

test("config.json overrides idleCloseMs", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ idleCloseMs: 1000 }));
  expect(loadConfig(d).idleCloseMs).toBe(1000);
});

test("codebaseMemoryIndexTimeoutMs defaults to 300000 (engine guard)", () => {
  expect(loadConfig(dir()).codebaseMemoryIndexTimeoutMs).toBe(300_000);
});

test("config.json overrides codebaseMemoryIndexTimeoutMs", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ codebaseMemoryIndexTimeoutMs: 1000 }));
  expect(loadConfig(d).codebaseMemoryIndexTimeoutMs).toBe(1000);
});

test("telegram plan-card retry delay is configurable and invalid values fail closed to the dev-safe default", () => {
  expect(loadConfig(dir()).telegramPlanEditRetryMs).toBe(250);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ telegramPlanEditRetryMs: 750 }));
  expect(loadConfig(d).telegramPlanEditRetryMs).toBe(750);
  writeFileSync(join(d, "config.json"), JSON.stringify({ telegramPlanEditRetryMs: 0 }));
  expect(loadConfig(d).telegramPlanEditRetryMs).toBe(250);
});

test("stitchApiKey reads STITCH_API_KEY from env (empty when unset)", () => {
  // Hermetic: control the var directly (Bun auto-loads the repo .env into process.env).
  const saved = process.env.STITCH_API_KEY;
  try {
    delete process.env.STITCH_API_KEY;
    expect(loadConfig(dir()).stitchApiKey).toBe("");
    process.env.STITCH_API_KEY = "stitch-test-key";
    expect(loadConfig(dir()).stitchApiKey).toBe("stitch-test-key");
  } finally {
    if (saved === undefined) delete process.env.STITCH_API_KEY;
    else process.env.STITCH_API_KEY = saved;
  }
});

test("loopSchedulerEnabled defaults to true; NEO_LOOP_SCHEDULER=0 disables it", () => {
  const saved = process.env.NEO_LOOP_SCHEDULER;
  try {
    delete process.env.NEO_LOOP_SCHEDULER;
    expect(loadConfig(dir()).loopSchedulerEnabled).toBe(true);
    process.env.NEO_LOOP_SCHEDULER = "0";
    expect(loadConfig(dir()).loopSchedulerEnabled).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.NEO_LOOP_SCHEDULER;
    else process.env.NEO_LOOP_SCHEDULER = saved;
  }
});

test("dispatch has no wall-clock ceiling knob (ADR-0007)", () => {
  const c = loadConfig("/nonexistent-dir") as unknown as Record<string, unknown>;
  expect(c.dispatchTimeoutMs).toBeUndefined();
  expect(c.dispatchTimeoutMaxMs).toBeUndefined();
});

test("dispatch liveness + reporting knobs default per spec (stall off, grace 75s, digest 10m, recovery 24h)", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.dispatchStallMs).toBe(0);
  expect(c.dispatchGraceMs).toBe(75_000);
  expect(c.dispatchProgressMs).toBe(600_000);
  expect(c.dispatchRecoverWindowMs).toBe(86_400_000);
});

test("watchdog thresholds default per spec", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.stuckAfterMs).toBe(600_000);
  expect(c.longTurnAlertMs).toBe(1_200_000);
  expect(c.alertRepeatMs).toBe(900_000);
});

test("API retry policy defaults (ladder 30s/2m/8m, jitter 0.2, cooldown 60s)", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.apiRetryLadderMs).toEqual([30_000, 120_000, 480_000]);
  expect(c.apiRetryJitterFrac).toBe(0.2);
  expect(c.apiCooldownMs).toBe(60_000);
});

test("config.json overrides the API retry policy (ladder length = retry count)", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ apiRetryLadderMs: [1000, 2000], apiRetryJitterFrac: 0, apiCooldownMs: 5000 }));
  const c = loadConfig(d);
  expect(c.apiRetryLadderMs).toEqual([1000, 2000]);
  expect(c.apiRetryJitterFrac).toBe(0);
  expect(c.apiCooldownMs).toBe(5000);
});

test("retention + list knobs default per spec and read config.json", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.routeKeep).toBe(20_000);
  expect(c.eventsKeep).toBe(50_000);
  expect(c.decisionsKeep).toBe(5_000);
  expect(c.toolActionsKeep).toBe(100_000);
  expect(c.codebaseMemoryListTimeoutMs).toBe(15_000);
  expect(c.inboxListDefault).toBe(100);
  expect(c.webFeedWindow).toBe(500);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ routeKeep: 5, eventsKeep: 7, codebaseMemoryListTimeoutMs: 9, inboxListDefault: 11, webFeedWindow: 13 }));
  const o = loadConfig(d);
  expect(o.routeKeep).toBe(5);
  expect(o.eventsKeep).toBe(7);
  expect(o.codebaseMemoryListTimeoutMs).toBe(9);
  expect(o.inboxListDefault).toBe(11);
  expect(o.webFeedWindow).toBe(13);
});

test("decisionsChatId is undefined by default, reads config.json, and env wins", () => {
  withEnv("DECISIONS_CHAT_ID", undefined, () => {
    expect(loadConfig("/nonexistent-dir").decisionsChatId).toBeUndefined();
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ decisionsChatId: -100123 }));
    expect(loadConfig(d).decisionsChatId).toBe(-100123);
  });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ decisionsChatId: -100123 }));
  withEnv("DECISIONS_CHAT_ID", "-100999", () => {
    expect(loadConfig(d).decisionsChatId).toBe(-100999); // env over file
  });
});

test("contextPolicy defaults per spec", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.contextPolicy).toEqual({
    sweetSpotPct: 0.4,
    checkpointPct: 0.6,
    checkpointTokens: 200000,
    emergencyPct: 0.9,
    handoffNoteMaxChars: 20_000,
    handoffOrientationMaxSteps: 70,
    maxTurns: 100,
    maxAgeMs: 604_800_000,
    handoffTimeoutMs: 180_000,
    handoffFailureLimit: 2,
    handoffFailureWindowMs: 1_800_000,
    staleResumePct: 0.35,
    cacheTtlFallbackMs: 3_600_000,
    cacheTtlMinObservations: 5,
    cacheObsWindow: 50,
  });
});

test("messageRoutesCacheCap + contextPolicy.cacheObsWindow default and read config.json", () => {
  const c = loadConfig("/nonexistent-dir");
  expect(c.messageRoutesCacheCap).toBe(2_000);
  expect(c.contextPolicy.cacheObsWindow).toBe(50);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ messageRoutesCacheCap: 42, contextPolicy: { cacheObsWindow: 8 } }));
  const o = loadConfig(d);
  expect(o.messageRoutesCacheCap).toBe(42);
  expect(o.contextPolicy.cacheObsWindow).toBe(8);
  expect(o.contextPolicy.sweetSpotPct).toBe(0.4); // unset contextPolicy fields keep defaults
});

/** Run `fn` with `key` forced to `value` (or unset when undefined), restoring the prior value after. */
function withEnv(key: string, value: string | undefined, fn: () => void): void {
  const saved = process.env[key];
  try {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    fn();
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
}

test("web console host/port default to localhost:3003 and read env", () => {
  withEnv("WEB_HOST", undefined, () =>
    withEnv("WEB_PORT", undefined, () => {
      const c = loadConfig("/nonexistent-dir");
      expect(c.webHost).toBe("127.0.0.1");
      expect(c.webPort).toBe(3003);
    }),
  );
  withEnv("WEB_HOST", "172.20.0.1", () =>
    withEnv("WEB_PORT", "4000", () => {
      const c = loadConfig("/nonexistent-dir");
      expect(c.webHost).toBe("172.20.0.1");
      expect(c.webPort).toBe(4000);
    }),
  );
});

test("publicUrl / gatewaySendUrl / botUsername are empty by default and read env", () => {
  withEnv("PUBLIC_URL", undefined, () =>
    withEnv("GATEWAY_SEND_URL", undefined, () =>
      withEnv("BOT_USERNAME", undefined, () => {
        const c = loadConfig("/nonexistent-dir");
        expect(c.publicUrl).toBe("");
        expect(c.gatewaySendUrl).toBe("");
        expect(c.botUsername).toBe("");
      }),
    ),
  );
  withEnv("PUBLIC_URL", "https://neo.example.com", () =>
    withEnv("BOT_USERNAME", "my_bot", () => {
      const c = loadConfig("/nonexistent-dir");
      expect(c.publicUrl).toBe("https://neo.example.com");
      expect(c.botUsername).toBe("my_bot");
    }),
  );
});

test("workRoot defaults to /home and reads WORK_ROOT; companyFolder defaults under cwd", () => {
  withEnv("WORK_ROOT", undefined, () =>
    withEnv("COMPANY_FOLDER", undefined, () => {
      const c = loadConfig("/nonexistent-dir");
      expect(c.workRoot).toBe("/home");
      expect(c.companyFolder).toBe(join(process.cwd(), "agent"));
    }),
  );
  withEnv("WORK_ROOT", "/srv/projects", () =>
    withEnv("COMPANY_FOLDER", "/srv/company", () => {
      const c = loadConfig("/nonexistent-dir");
      expect(c.workRoot).toBe("/srv/projects");
      expect(c.companyFolder).toBe("/srv/company");
    }),
  );
});

test("optional MCP add-on bin is OFF by default (no hardcoded personal paths)", () => {
  withEnv("CODEBASE_MEMORY_BIN", undefined, () => {
    expect(loadConfig("/nonexistent-dir").codebaseMemoryBin).toBe("");
  });
  withEnv("CODEBASE_MEMORY_BIN", "/usr/bin/codebase-memory-mcp", () => {
    expect(loadConfig("/nonexistent-dir").codebaseMemoryBin).toBe("/usr/bin/codebase-memory-mcp");
  });
});

test("worker profiles: per-path overrides merge from config.json over inherit-everything defaults", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workers: { handoff: { model: "haiku", effort: "low" } }, workerEnv: { MAX_MCP_OUTPUT_TOKENS: "12000" } }));
  const cfg = loadConfig(d);
  expect(cfg.workers.handoff.model).toBe("haiku");      // file override wins for that path
  expect(cfg.workers.company.effort).toBeUndefined(); // shipped role effort is resolved separately
  expect(cfg.workers.dispatch).toEqual({});             // code-writing paths inherit everything
  expect(cfg.workerEnv.MAX_MCP_OUTPUT_TOKENS).toBe("12000");
});

test("worker profiles: shipped cost defaults stay out of explicit configured overrides", () => {
  const cfg = loadConfig(dir());
  // Cost defaults belong to the resolver so they cannot masquerade as configured path overrides.
  expect(cfg.workers).toEqual({
    company: {}, project: {}, dispatch: {}, loop: {},
    judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {},
  });
  expect(cfg.workerEnv).toEqual({});
});

test("models: tiers follow the SDK family alias, so the latest model is used without an edit (operator 2026-12-23)", () => {
  const m = loadConfig(dir()).models;
  // The defect this fixes: no model key anywhere meant every worker took whatever the
  // subscription happened to default to, with no config change and no record (ADR-0005).
  expect(m.default).toBe("opus");
  expect(m.aliases).toEqual({
    opus: "opus",
    sonnet: "sonnet",
    haiku: "haiku",
    fable: "fable",
  });
});

test("models: config.json overrides the pinned default and merges a single alias", () => {
  const d = dir();
  writeFileSync(
    join(d, "config.json"),
    JSON.stringify({ models: { default: "claude-sonnet-5-5", aliases: { opus: "claude-opus-5" } } }),
  );
  const m = loadConfig(d).models;
  expect(m.default).toBe("claude-sonnet-5-5");
  expect(m.aliases.opus).toBe("claude-opus-5");          // file override wins for that tier
  expect(m.aliases.sonnet).toBe("sonnet");    // untouched tiers keep the pinned default
});

test("models: NEO_WORKER_MODEL env beats config.json (env > file > defaults)", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ models: { default: "claude-sonnet-5-5" } }));
  withEnv("NEO_WORKER_MODEL", "claude-fable-5-1", () => {
    expect(loadConfig(d).models.default).toBe("claude-fable-5-1");
  });
  expect(loadConfig(d).models.default).toBe("claude-sonnet-5-5"); // env unset → file again
});

test("memory is retired (ADR-0100): no memory config is read, and the keys config.json sets are listed", () => {
  expect("memory" in loadConfig(dir())).toBe(false);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ memory: { scopes: ["company"], snapshotMaxPct: 0.01 } }));
  const cfg = loadConfig(d);
  expect("memory" in cfg).toBe(false);
  expect(cfg.retiredMemoryKeys).toEqual(["memory.scopes", "memory.snapshotMaxPct"]);
});

test("models: alias KEYS from config.json are normalised, so capitalisation cannot silently miss", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ models: { aliases: { Opus: "claude-opus-5" } } }));
  expect(loadConfig(d).models.aliases.opus).toBe("claude-opus-5");
});

test("updates: defaults — daily, auto-apply on for every category, breaking updates held (ADR-0009)", () => {
  const u = loadConfig(dir()).updates;
  expect(u.enabled).toBe(true);
  expect(u.everyMs).toBe(24 * 60 * 60 * 1000);
  expect(u.autoApply).toEqual({ sdk: true, plugins: true, mcp: true });
  expect(u.holdBreaking).toBe(true);
  expect(u.baseBranch).toBe("main");
  expect(u.npmGlobals["playwright-mcp"]).toBe("@playwright/mcp");
  expect(u.codebaseMemory.repo).toBe("DeusData/codebase-memory-mcp");
});

test("updates: config.json merges per key — one autoApply category off keeps the others", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ updates: { everyMs: 1000, autoApply: { mcp: false }, baseBranch: "dev" } }));
  const u = loadConfig(d).updates;
  expect(u.everyMs).toBe(1000);
  expect(u.baseBranch).toBe("dev");
  expect(u.autoApply).toEqual({ sdk: true, plugins: true, mcp: false });
  expect(u.holdBreaking).toBe(true);
});

test("trustNewProjects defaults to true (operator choice, 2026-10-02)", () => {
  expect(loadConfig(dir()).trustNewProjects).toBe(true);
});

test("config.json can turn trustNewProjects off", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ trustNewProjects: false }));
  expect(loadConfig(d).trustNewProjects).toBe(false);
});

test("error containment knobs: defaults, and config.json merges per key (ADR-0010)", () => {
  const c = loadConfig(dir());
  expect(c.faults).toEqual({ dedupeMs: 15 * 60_000, maxAlertsPerHour: 6, companyHandoff: true, maxHandoffsPerHour: 3 });
  expect(c.health).toEqual({ everyMs: 60_000, lagWarnMs: 2_000, rssWarnMb: 2_048, lagSustainSamples: 3, lagRecoverSamples: 3, lagAlertCooldownMs: 30 * 60_000, lagDigestSpikes: 10 });
  expect(c.sqliteBusyTimeoutMs).toBe(5_000);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ faults: { companyHandoff: false }, health: { everyMs: 0 }, sqliteBusyTimeoutMs: 100 }));
  const o = loadConfig(d);
  expect(o.faults).toEqual({ dedupeMs: 15 * 60_000, maxAlertsPerHour: 6, companyHandoff: false, maxHandoffsPerHour: 3 });
  expect(o.health.everyMs).toBe(0);
  expect(o.health.lagWarnMs).toBe(2_000);
  const bad = dir();
  writeFileSync(join(bad, "config.json"), JSON.stringify({ health: { lagSustainSamples: 0, lagAlertCooldownMs: -5, lagDigestSpikes: "x" } }));
  expect(loadConfig(bad).health).toMatchObject({ lagSustainSamples: 3, lagAlertCooldownMs: 30 * 60_000, lagDigestSpikes: 10 });
  expect(o.sqliteBusyTimeoutMs).toBe(100);
});

// ADR-0021: the sweet-spot band comes from transcript data (31,585 Opus turns), not a guess.
const withCfg = (json: unknown) => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify(json));
  return loadConfig(d);
};

test("the context band defaults to sweet spot 0.40, checkpoint 0.60, emergency 0.90", () => {
  const cp = loadConfig(dir()).contextPolicy;
  expect([cp.sweetSpotPct, cp.checkpointPct, cp.emergencyPct]).toEqual([0.4, 0.6, 0.9]);
  expect([cp.handoffNoteMaxChars, cp.handoffOrientationMaxSteps]).toEqual([20_000, 70]);
});

test("a legacy contextPolicy.handoffPct is honoured as sweetSpotPct; sweetSpotPct wins when both are set", () => {
  expect(withCfg({ contextPolicy: { handoffPct: 0.5 } }).contextPolicy.sweetSpotPct).toBe(0.5);
  expect(withCfg({ contextPolicy: { handoffPct: 0.5, sweetSpotPct: 0.3 } }).contextPolicy.sweetSpotPct).toBe(0.3);
});

test("trace.showRefs defaults to auto; config.json can turn it off", () => {
  expect(loadConfig(dir()).trace).toEqual({ showRefs: "auto" });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ trace: { showRefs: "off" } }));
  expect(loadConfig(d).trace?.showRefs).toBe("off");
});

test("attention thresholds default, and config.json overrides them (P4, ADR-0018)", () => {
  expect(loadConfig(dir()).attention).toEqual({ queuePausedHours: 6, waitingHours: 12, decisionStaleHours: 24, failedLookbackHours: 72, keepResolvedDays: 30, snoozeHours: 24, listLines: 30, listButtons: 10, staleBranchDays: 21, worktreeIdleHours: 12, digestAt: "0 8 * * *" });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ attention: { waitingHours: 4 } }));
  expect(loadConfig(d).attention?.waitingHours).toBe(4);
});

test("spin guards default (3 digests, policy alert, tool loop 8); a bad value keeps the default", () => {
  expect(loadConfig(dir())).toMatchObject({ dispatchSpinDigests: 3, dispatchSpinPolicy: "alert", toolLoopLimit: 8 });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ dispatchSpinDigests: 4, dispatchSpinPolicy: "wrapup", toolLoopLimit: 0 }));
  expect(loadConfig(d)).toMatchObject({ dispatchSpinDigests: 4, dispatchSpinPolicy: "wrapup", toolLoopLimit: 8 });
});

test("restart.branchPrefixes defaults to fix/ feat/ chore/; a bad list keeps the default", () => {
  expect(loadConfig(dir()).restart).toEqual({ branchPrefixes: ["fix/", "feat/", "chore/"], integrationBranch: "dev", maxUndeployedDays: 2 });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ restart: { branchPrefixes: [""] } }));
  expect(loadConfig(d).restart?.branchPrefixes).toEqual(["fix/", "feat/", "chore/"]);
});

test("ADR-0054: restart.integrationBranch and maxUndeployedDays read from config; an option-like branch keeps the default", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ restart: { integrationBranch: "staging", maxUndeployedDays: 5 } }));
  expect(loadConfig(d).restart).toMatchObject({ integrationBranch: "staging", maxUndeployedDays: 5 });
  const e = dir();
  writeFileSync(join(e, "config.json"), JSON.stringify({ restart: { integrationBranch: "--output=x", maxUndeployedDays: -1 } }));
  expect(loadConfig(e).restart).toMatchObject({ integrationBranch: "dev", maxUndeployedDays: 2 });
});

test("github scan defaults and per-project settings from config.json (bad fields drop)", () => {
  expect(loadConfig(dir()).github).toEqual({ scanEveryMs: 1_800_000, callTimeoutMs: 20_000 });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ github: { scanEveryMs: 600_000 }, projects: { gold: { trackedBranches: ["main", "dev"], driftPairs: [["dev", "main"]], issueLabel: 7, ignoreKinds: ["dirty"], codexDockerSocket: "/run/docker.sock", depsBranch: "deps/gold" }, bad: { codexDockerSocket: "relative.sock", depsBranch: 5 } } }));
  const c = loadConfig(d);
  expect(c.github).toEqual({ scanEveryMs: 600_000, callTimeoutMs: 20_000 });
  expect(c.projects).toEqual({ gold: { trackedBranches: ["main", "dev"], driftPairs: [["dev", "main"]], ignoreKinds: ["dirty"], codexDockerSocket: "/run/docker.sock", depsBranch: "deps/gold" }, bad: { codexDockerSocket: false } });
});

test("project Codex network domains are exact normalized hosts and stay project-scoped", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ projects: {
    neo: { codexNetworkDomains: ["GitHub.COM", "github.com", "API.GitHub.com"] },
    other: {}, empty: { codexNetworkDomains: [] },
  } }));
  expect(loadConfig(d).projects).toEqual({
    neo: { codexNetworkDomains: ["github.com", "api.github.com"] },
    other: {}, empty: { codexNetworkDomains: [] },
  });
});

test("a malformed Codex network domain list is rejected in full with a warning", () => {
  const invalid: unknown[] = ["github.com", null, {}, ["github.com", 3], ["github.com", "*.example.com"],
    ["https://github.com"], ["github.com:443"], ["github.com/path"], ["127.0.0.1"], ["::1"], ["localhost"],
    ["github.com."], ["0x7f.0x1"], ["127.1"], ["api.localhost"], ["API.local"], ["-bad.example"], ["bad-.example"], ["bad..example"], ["bad_host.example"],
    ["x".repeat(64) + ".example"], [" github.com"], ["github.com\n"], ["a.123"]];
  for (const codexNetworkDomains of invalid) {
    const warnings: string[] = [];
    expect(readProjectsCfg({ neo: { codexNetworkDomains } }, (message) => warnings.push(message))).toEqual({ neo: { codexDockerSocket: false } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("projects.neo.codexNetworkDomains");
  }
});

test("Codex domain label and total length limits are enforced at their exact boundaries", () => {
  const label = "a".repeat(63);
  const maxHost = [label, label, label, "b".repeat(61)].join(".");
  expect(maxHost).toHaveLength(253);
  expect(readProjectsCfg({ neo: { codexNetworkDomains: [maxHost] } })).toEqual({ neo: { codexNetworkDomains: [maxHost] } });
  for (const host of [maxHost + "b", "a".repeat(64) + ".example"]) {
    expect(readProjectsCfg({ neo: { codexNetworkDomains: ["github.com", host] } })).toEqual({ neo: { codexDockerSocket: false } });
  }
});

test("an invalid domain restriction cannot fall back to configured direct Docker networking", () => {
  const warnings: string[] = [];
  expect(readProjectsCfg({ neo: { trackedBranches: ["dev"], codexDockerSocket: "/run/docker.sock", codexNetworkDomains: ["github.com", "*"] } },
    (message) => warnings.push(message))).toEqual({ neo: { trackedBranches: ["dev"], codexDockerSocket: false } });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("codexDockerSocket");
  expect(readProjectsCfg({ neo: { codexDockerSocket: "/run/docker.sock", codexNetworkDomains: [] } })).toEqual({
    neo: { codexDockerSocket: "/run/docker.sock", codexNetworkDomains: [] },
  });
  expect(readProjectsCfg({ neo: { codexDockerSocket: "/run/docker.sock", codexNetworkDomains: ["github.com"] } })).toEqual({
    neo: { codexDockerSocket: "/run/docker.sock", codexNetworkDomains: ["github.com"] },
  });
});

test("valid legacy Codex domains warn that global worker networking supersedes them without echoing input", () => {
  const warnings: string[] = [];
  expect(readProjectsCfg({ privateProject: { codexNetworkDomains: ["private-domain.example"] } },
    (message) => warnings.push(message))).toEqual({ privateProject: { codexNetworkDomains: ["private-domain.example"] } });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("codexNetworkDomains");
  expect(warnings[0]).toContain("deprecated");
  expect(warnings[0]).toContain("workerNetwork");
  expect(warnings[0]).not.toContain("private-domain.example");
  expect(warnings[0]).not.toContain("privateProject");
});

test("AC6: commitFinish defaults on with the handoff notes ignored; config.json can turn it off; bad values fail closed", () => {
  expect(loadConfig(dir()).commitFinish).toEqual({ enabled: true, ignore: ["HANDOFF.md", "**/HANDOFF.md", "data/handoffs/**", ".neo/evidence/**", ".neo/scratch/**"], holdMaxMs: 1_800_000 });
  const off = dir();
  writeFileSync(join(off, "config.json"), JSON.stringify({ commitFinish: { enabled: false, ignore: ["dist/**"], holdMaxMs: 60_000 } }));
  expect(loadConfig(off).commitFinish).toEqual({ enabled: false, ignore: ["dist/**"], holdMaxMs: 60_000 });
  const bad = dir();
  writeFileSync(join(bad, "config.json"), JSON.stringify({ commitFinish: { enabled: "no", ignore: 5, holdMaxMs: -1 } }));
  expect(loadConfig(bad).commitFinish).toEqual(loadConfig(dir()).commitFinish);
});

test("ADR-0038: decisionSettle defaults on; config.json can turn it off; a bad value keeps the default", () => {
  expect(loadConfig(dir()).decisionSettle).toEqual(DEFAULT_DECISION_SETTLE);
  const off = dir();
  writeFileSync(join(off, "config.json"), JSON.stringify({ decisionSettle: { enabled: false } }));
  expect(loadConfig(off).decisionSettle).toEqual({ ...DEFAULT_DECISION_SETTLE, enabled: false });
  const bad = dir();
  writeFileSync(join(bad, "config.json"), JSON.stringify({ decisionSettle: { enabled: "no", expireAfterDays: -1, keepPatterns: ["(unclosed"] } }));
  expect(loadConfig(bad).decisionSettle).toEqual(DEFAULT_DECISION_SETTLE);
});

test("ADR-0053: decisionSettle.expireAfterDays and keepPatterns come from config.json", () => {
  const set = dir();
  writeFileSync(join(set, "config.json"), JSON.stringify({ decisionSettle: { expireAfterDays: 0, keepPatterns: ["\\bprod\\b"] } }));
  expect(loadConfig(set).decisionSettle).toEqual({ enabled: true, expireAfterDays: 0, keepPatterns: ["\\bprod\\b"] });
});

test("project notes limits default, config.json overrides them, a bad value keeps the default (ADR-0043)", () => {
  expect(loadConfig(dir()).notes).toEqual({
    maxTitleChars: 120, maxBodyChars: 4000, maxRefs: 10, maxRefChars: 200, maxReasonChars: 500,
    maxPerSenderPerDay: 30, maxOpenPerPair: 50, blockMax: 8, blockMaxChars: 1500, sentLookbackDays: 14,
    listMax: 30, keepResolvedDays: 180, gitTimeoutMs: 10000,
    questions: {
      enabled: true, answerWaitMs: 240000, consultMaxTurns: 12, forkMaxOccupancyPct: 60, maxOpenPerPair: 1,
      maxPerOrderPerHour: 6, backgroundMaxPerOrder: 2, maxConcurrentConsults: 2, questionMaxChars: 1500, answerMaxChars: 4000,
    },
    live: { deliverMaxChars: 6000, holdMaxMs: 86400000 },
  });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ notes: { maxBodyChars: 2000, blockMax: -1, listMax: "x" } }));
  expect(loadConfig(d).notes).toMatchObject({ maxBodyChars: 2000, blockMax: 8, listMax: 30 });
});

test("ADR-0060: early limit wake defaults on with a 30 s jitter; config sets both; bad values keep the defaults", () => {
  const c = loadConfig(dir());
  expect(c.apiLimitWakeEarly).toBe(true);
  expect(c.apiLimitWakeJitterMs).toBe(30_000);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ apiLimitWakeEarly: false, apiLimitWakeJitterMs: 0 }));
  expect(loadConfig(d)).toMatchObject({ apiLimitWakeEarly: false, apiLimitWakeJitterMs: 0 });
  const e = dir();
  writeFileSync(join(e, "config.json"), JSON.stringify({ apiLimitWakeEarly: "no", apiLimitWakeJitterMs: -5 }));
  expect(loadConfig(e)).toMatchObject({ apiLimitWakeEarly: true, apiLimitWakeJitterMs: 30_000 });
});

test("ADR-0063: planner defaults to opus at max effort; config sets it; a bad value keeps the default", () => {
  expect(loadConfig(dir()).planner).toEqual({ model: "opus", effort: "max" });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ planner: { model: "fable", effort: "xhigh" } }));
  expect(loadConfig(d).planner).toEqual({ model: "fable", effort: "xhigh" });
  const e = dir();
  writeFileSync(join(e, "config.json"), JSON.stringify({ planner: { model: " ", effort: "ultra" } }));
  expect(loadConfig(e).planner).toEqual({ model: "opus", effort: "max" });
});

test("ADR-0083: implementer defaults to sonnet at medium effort; config sets it; a bad value keeps the default", () => {
  expect(loadConfig(dir()).implementer).toEqual({ model: "sonnet", effort: "medium" });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ implementer: { model: "haiku", effort: "low" } }));
  expect(loadConfig(d).implementer).toEqual({ model: "haiku", effort: "low" });
  const e = dir();
  writeFileSync(join(e, "config.json"), JSON.stringify({ implementer: { model: "", effort: "ultra" } }));
  expect(loadConfig(e).implementer).toEqual({ model: "sonnet", effort: "medium" });
});

test("ADR-0059: todoSummary defaults on, haiku at low effort, 30 s; bad values keep the defaults", () => {
  expect(loadConfig(dir()).todoSummary).toEqual({ ai: true, model: "haiku", effort: "low", timeoutMs: 30_000, maxTurns: 1 });
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ todoSummary: { ai: false, model: "sonnet", effort: "nope", timeoutMs: -1 } }));
  expect(loadConfig(d).todoSummary).toEqual({ ai: false, model: "sonnet", effort: "low", timeoutMs: 30_000, maxTurns: 1 });
});

test("ADR-0067: history defaults on; config.json sets it through readHistoryCfg; a bad value keeps the default", () => {
  expect(loadConfig(dir()).history).toEqual(HISTORY_DEFAULTS);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ history: { enabled: false, feedKeep: 1000, vectors: { allowedCollections: ["shared"] } } }));
  expect(loadConfig(d).history).toMatchObject({ enabled: false, feedKeep: 1000, vectors: { allowedCollections: ["neo_history"] } });
});

test("ADR-0067 Decision 8: backup defaults (history.db only); config.json sets it through readBackupCfg; a bad value keeps the default", () => {
  expect(loadConfig(dir()).backup).toEqual(BACKUP_DEFAULTS);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ backup: { keepRecent: 3, dir: "relative", databases: [{ path: "data/history.db", cron: "0 */6 * * *" }] } }));
  expect(loadConfig(d).backup).toMatchObject({ keepRecent: 3, dir: "/var/backups/neo", databases: [{ path: "data/history.db", cron: "0 */6 * * *" }] });
});

// ADR-0068: the disk guard is on by default and points at the installed disk kit.
test("diskGuard: on by default with the installed kit folder; NEO_DISK_GUARD=0 turns it off", () => {
  const { loadConfig: load } = require("../src/config") as typeof import("../src/config");
  const dir = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "neo-cfg-dg-"));
  const prev = process.env.NEO_DISK_GUARD;
  try {
    delete process.env.NEO_DISK_GUARD;
    const c = load(dir);
    expect(c.diskGuard).toEqual({ enabled: true, kitDir: require("node:path").join(require("node:os").homedir(), ".local/share/neo/disk") });
    process.env.NEO_DISK_GUARD = "0";
    expect(load(dir).diskGuard?.enabled).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.NEO_DISK_GUARD;
    else process.env.NEO_DISK_GUARD = prev;
  }
});

// ADR-0072: order sizes — `cfg.sizes` always holds the defaults when config.json has no `sizes`.
test("sizes: the defaults when config.json has none; a configured field is read", () => {
  const { DEFAULT_SIZES_CFG } = require("../src/engine/order-size") as typeof import("../src/engine/order-size");
  expect(loadConfig(dir()).sizes).toEqual(DEFAULT_SIZES_CFG);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ sizes: { default: "standard", quick: { maxFiles: 0 } } }));
  expect(loadConfig(d).sizes).toEqual({ ...DEFAULT_SIZES_CFG, default: "standard" });
});

test("W2 config: loadConfig without the keys exposes the defaults", () => {
  const c = loadConfig(dir());
  expect(c.loops?.observeNewLoops).toBe(true);
  expect(c.loops?.silentToken).toBe("");
  expect(c.observability?.prodTelemetry).toBe("never");
  expect(c.whatChanged?.enabled).toBe(false);
  expect(c.incidents?.sources).toEqual([]);
  expect(c.bisect?.guard).toBe(false);
  expect(c.verify?.bug.enabled).toBe(false);
});

test("W2 config: config.json values are read", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ loops: { observeNewLoops: false }, observability: { prodTelemetry: "redacted" }, bisect: { guard: true } }));
  const c = loadConfig(d);
  expect([c.loops?.observeNewLoops, c.observability?.prodTelemetry, c.bisect?.guard]).toEqual([false, "redacted", true]);
});

test("F.6 pr config: loadConfig exposes the defaults; config.json values are read", () => {
  const c = loadConfig(dir());
  expect(c.pr?.links.enabled).toBe(false);
  expect(c.pr?.reactions.maxRounds).toBe(0);
  expect(c.pr?.deps.enabled).toBe(false);
  expect(c.pr?.notice.priority).toBe("result");
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ pr: { links: { enabled: true }, deps: { snoozeDays: 3 } } }));
  const r = loadConfig(d);
  expect([r.pr?.links.enabled, r.pr?.deps.snoozeDays]).toEqual([true, 3]);
});

// W7 (ADR-0099/0100, spec §15): autoMemory and corrections through their readers; memory.* is retired.
test("W7: autoMemory and corrections default; config.json sets them through their readers; a bad value keeps the default", () => {
  const c0 = loadConfig(dir());
  expect(c0.autoMemory).toEqual(AUTO_MEMORY_DEFAULTS);
  expect(c0.corrections).toEqual(CORRECTIONS_DEFAULTS);
  expect(c0.retiredMemoryKeys).toEqual([]);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ autoMemory: { indexMaxLines: 150, nearRatio: 7 }, corrections: { minRepeats: 4, kinds: ["nope"] } }));
  const c = loadConfig(d);
  expect(c.autoMemory).toEqual({ ...AUTO_MEMORY_DEFAULTS, indexMaxLines: 150 });
  expect(c.corrections).toEqual({ ...CORRECTIONS_DEFAULTS, minRepeats: 4 });
});

test("W7: a memory.* key in config.json is listed as retired", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ memory: { scopes: ["/a"], dreamMaxOps: 3 } }));
  expect(loadConfig(d).retiredMemoryKeys).toEqual(["memory.scopes", "memory.dreamMaxOps"]);
});

// W4 T5 (AC F.3, F.4)
test("W4 sections default when config.json is absent", () => {
  const c = loadConfig(dir());
  expect(c.spend).toEqual({ keepDays: 0, rateLimitSampleEveryMs: 900_000, windowGuard: "off", viewDays: 7, sinkFailureHold: 5, paceGuard: "off", paceSlack: 0.05 });
  expect(c.briefs).toEqual({ carrier: "brief", excludeDynamicSections: true, waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true });
  expect(c.context).toEqual({ live: false, compactFacts: false });
  expect(c.transcripts?.archive.enabled).toBe(false);
  expect(c.transcripts?.localGc).toBe(false);
  expect(c.subagents?.planner).toEqual({ maxTurns: 0, autoCompactWindow: 0 });
  expect(c.docsAudit?.claudeMdMaxLines).toBe(200);
  expect(c.replay?.enabled).toBe(false);
  expect(c.engineTimeouts).toMatchObject({ contextUsageMs: 5000, archiveHookMs: 60_000 });
});

test("W4 sections: config.json values are read, bad ones keep defaults, relative archive dir is under the engine folder", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({
    spend: { windowGuard: "observe", keepDays: -3 }, briefs: { carrier: "system" }, context: { live: true },
    transcripts: { archive: { enabled: true, dir: "t" }, localGc: true }, subagents: { planner: { maxTurns: 30 } },
    docsAudit: { maxFiles: 10 }, replay: { enabled: true },
  }));
  const c = loadConfig(d);
  expect(c.spend).toMatchObject({ windowGuard: "observe", keepDays: 0 });
  expect(c.briefs?.carrier).toBe("system");
  expect(c.context?.live).toBe(true);
  expect(c.transcripts?.archive.dir).toBe(join(d, "t"));
  expect(c.transcripts?.localGc).toBe(true);
  expect(c.subagents?.planner.maxTurns).toBe(30);
  expect(c.docsAudit?.maxFiles).toBe(10);
  expect(c.replay?.enabled).toBe(true);
});

test("transcripts.localGc without the archive reads false and is noted once per load", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ transcripts: { localGc: true } }));
  const seen: string[] = [];
  const orig = console.warn;
  console.warn = (m: unknown) => { seen.push(String(m)); };
  try {
    const c = loadConfig(d);
    expect(c.transcripts?.localGc).toBe(false);
  } finally { console.warn = orig; }
  expect(seen.filter((m) => m.includes("transcripts.localGc")).length).toBe(1);
});

test("F.3 the localGc refusal is returned by loadConfig and recorded as one config_warning event by the boot helper", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ transcripts: { localGc: true } }));
  const orig = console.warn;
  console.warn = () => {};
  let c: ReturnType<typeof loadConfig>;
  try { c = loadConfig(d); } finally { console.warn = orig; }
  expect(c.configRefusals).toHaveLength(1);
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  recordConfigRefusals(c, { recordEvent: (kind, input) => { events.push({ kind, data: input?.data }); } });
  expect(events).toHaveLength(1);
  expect(events[0]!.kind).toBe("config_warning");
  expect(events[0]!.data).toMatchObject({ key: "transcripts.localGc" });
  expect(String(events[0]!.data?.detail)).toContain("archive.enabled");
  // a clean config records nothing
  const clean = loadConfig(dir());
  recordConfigRefusals(clean, { recordEvent: () => { throw new Error("no event expected"); } });
});

test("workers: the new profile fields are validated, other fields pass through", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workers: {
    dispatch: { model: "opus", subagentCacheTtl: "1h", maxConcurrentSubagents: 0, taskBudgetTokens: 5000 },
    loop: { subagentCacheTtl: "2h", maxConcurrentSubagents: -1, taskBudgetTokens: 0 },
  } }));
  const w = loadConfig(d).workers;
  expect(w.dispatch).toEqual({ model: "opus", subagentCacheTtl: "1h", maxConcurrentSubagents: 0, taskBudgetTokens: 5000 });
  expect(w.loop).toEqual({});
  expect(w.company).toEqual({});
});

test("workers.<path>.denyTools (plan P2 2.7): a list of tool names; bad entries dropped, a non-list ignored", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workers: {
    dispatch: { denyTools: ["Workflow", "ReportFindings", "", 7, "Workflow"] },
    loop: { denyTools: "Workflow" },
  } }));
  const w = loadConfig(d).workers;
  expect(w.dispatch).toEqual({ denyTools: ["Workflow", "ReportFindings"] });
  expect(w.loop).toEqual({});
});

test("workers.company.alwaysLoadNeoTools (plan P2 2.11) reaches the loaded config; workerToolOutput.reads loads too", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workers: { company: { model: "sonnet", alwaysLoadNeoTools: true } }, workerToolOutput: { reads: { enabled: true } } }));
  const c = loadConfig(d);
  expect(c.workers.company).toEqual({ model: "sonnet", alwaysLoadNeoTools: true });
  expect(c.workerToolOutput.reads?.enabled).toBe(true);
  expect(loadConfig(dir()).workerToolOutput.reads).toBeUndefined();
});

test("contextPolicy.maxTurns defaults to 100 (it counts responses); an explicit 200 is kept", () => {
  expect(loadConfig(dir()).contextPolicy.maxTurns).toBe(100);
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ contextPolicy: { maxTurns: 200 } }));
  expect(loadConfig(d).contextPolicy.maxTurns).toBe(200);
});

// W5 T4 (AC F.4): the deploy, policy, neoEnv, hosts and project environments sections
test("W5 sections default off when config.json is absent", () => {
  const c = loadConfig(dir());
  expect(c.deploy?.enabled).toBe(false);
  expect(c.policy?.prodRules).toBe("off");
  expect(c.neoEnv).toEqual({ enabled: false });
  expect(c.hosts).toEqual({});
});

test("W5 sections: values are read, a bad key keeps its default and warns, environments parse", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({
    deploy: { enabled: true, jobPollMs: -1 }, policy: { prodRules: "enforce" }, neoEnv: { enabled: true },
    hosts: { "this-host": { env: "dev", local: true } },
    projects: { shop: { healthUrl: "https://x.example.com/h", environments: { prod: { host: "h" } } } },
  }));
  const seen: string[] = [];
  const orig = console.warn;
  console.warn = (m: unknown) => { seen.push(String(m)); };
  let c;
  try { c = loadConfig(d); } finally { console.warn = orig; }
  expect(c.deploy).toMatchObject({ enabled: true, jobPollMs: 10_000 });
  expect(c.policy?.prodRules).toBe("enforce");
  expect(c.neoEnv?.enabled).toBe(true);
  expect(c.hosts?.["this-host"]?.local).toBe(true);
  expect(c.projects?.shop?.environments?.prod?.owner).toBe("external");
  // Spec §4 rule 9: a project with environments ignores its top-level probe fields; they are dropped at read, with a warning.
  expect(c.projects?.shop?.healthUrl).toBeUndefined();
  expect(seen.some((m) => m.includes("healthUrl"))).toBe(true);
  expect(seen.filter((m) => m.includes("deploy.jobPollMs")).length).toBe(1);
});


test("workerContext validates capability choices and keeps ordinary work at 200k", () => {
  expect(loadConfig(dir()).workerContext).toEqual({ defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 });
  for (const invalid of [0, -1, 200001, "1000000", null, false]) {
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ workerContext: { defaultTokens: 1000000, bigTokens: invalid, plannerTokens: invalid } }));
    expect(loadConfig(d).workerContext).toEqual({ defaultTokens: 200000, bigTokens: 200000, plannerTokens: 200000 });
  }
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workerContext: { bigTokens: 200000, plannerTokens: 1000000 } }));
  expect(loadConfig(d).workerContext).toEqual({ defaultTokens: 200000, bigTokens: 200000, plannerTokens: 1000000 });
});

test("malformed provided workerContext shapes fail closed while absence keeps shipped big capability", () => {
  for (const workerContext of [null, "invalid", true, false, [], [1000000], 1000000]) {
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ workerContext }));
    expect(loadConfig(d).workerContext).toEqual({ defaultTokens: 200000, bigTokens: 200000, plannerTokens: 200000 });
  }
  expect(loadConfig(dir()).workerContext.bigTokens).toBe(1000000);
});

test("worker bySize validates size model and effort independently while preserving W4 fields", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ workers: { dispatch: { model: "haiku", effort: "ultra", maxConcurrentSubagents: 2, subagentCacheTtl: "1h", bySize: { quick: { model: "sonnet", effort: "medium" }, standard: { model: "  ", effort: "ultra" }, big: { effort: "max" }, giant: { model: "haiku" } } } } }));
  expect(loadConfig(d).workers.dispatch).toEqual({ model: "haiku", maxConcurrentSubagents: 2, subagentCacheTtl: "1h", bySize: { quick: { model: "sonnet", effort: "medium" }, standard: {}, big: { effort: "max" } } });
});


test("loaded profile overrides preserve per-field size precedence and unrelated worker controls", () => {
  const cases = [
    { override: {}, tier: "sonnet", effort: "medium" },
    { override: { model: "haiku" }, tier: "haiku", effort: "medium" },
    { override: { effort: "max" }, tier: "sonnet", effort: "max" },
    { override: { model: "haiku", effort: "low", bySize: { quick: { effort: "high" } } }, tier: "haiku", effort: "high" },
    { override: { model: "haiku", effort: "low", bySize: { quick: { model: "opus" } } }, tier: "opus", effort: "low" },
  ];
  for (const { override, tier, effort } of cases) {
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ workers: { dispatch: { ...override, skills: [], maxTurns: 9, subagentCacheTtl: "1h", maxConcurrentSubagents: 2, taskBudgetTokens: 50000 } } }));
    const cfg = loadConfig(d);
    const selected = profileDeps(cfg, "dispatch", { orderSize: "quick" });
    expect(selected).toMatchObject({ model: cfg.models.aliases[tier], effort, skills: [], maxTurns: 9, subagentCacheTtl: "1h", maxConcurrentSubagents: 2, taskBudgetTokens: 50000 });
  }
});

test("absolute context checkpoint defaults safely, validates integers, and accepts zero independently of ratios", () => {
  expect(loadConfig(dir()).contextPolicy.checkpointTokens).toBe(200000);
  for (const checkpointTokens of [-1, .5, "200000", null, false, "NaN", "Infinity"]) {
    expect(withCfg({ contextPolicy: { checkpointTokens } }).contextPolicy.checkpointTokens).toBe(200000);
  }
  expect(withCfg({ contextPolicy: { checkpointTokens: 0 } }).contextPolicy.checkpointTokens).toBe(0);
  expect(withCfg({ contextPolicy: { checkpointTokens: 300000 } }).contextPolicy.checkpointTokens).toBe(300000);
  expect(withCfg({ contextPolicy: { checkpointTokens: 0 } }).contextPolicy.checkpointPct).toBe(.6);
});

test("workerToolOutput has safe defaults and loads configurable limits and opt-out", () => {
  expect(loadConfig(dir()).workerToolOutput).toEqual({ enabled: true, maxChars: 8000, testSuccessLines: false, artifactDir: ".neo/scratch/tool-results" });
  const d = dir();
  const workerToolOutput = { enabled: false, maxChars: 12000, testSuccessLines: true, artifactDir: ".neo/scratch/test-output" };
  writeFileSync(join(d, "config.json"), JSON.stringify({ workerToolOutput }));
  expect(loadConfig(d).workerToolOutput).toEqual(workerToolOutput);
});

test("workerToolOutput refuses malformed policy instead of silently weakening output or artifact controls", () => {
  for (const workerToolOutput of [null, [], false, { maxChars: 3999 }, { maxChars: 128001 }, { maxChars: 4000.5 }, { enabled: "false" }, { testSuccessLines: 0 }, { artifactDir: "../outside" }]) {
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ workerToolOutput }));
    expect(() => loadConfig(d)).toThrow("workerToolOutput");
  }
});

test("changeGate is read from config.json", () => {
  const d = mkdtempSync(join(tmpdir(), "neo-cg-"));
  expect(loadConfig(d).changeGate).toEqual({ mode: "auto" });
  writeFileSync(join(d, "config.json"), JSON.stringify({ changeGate: { mode: "warn" } }));
  expect(loadConfig(d).changeGate).toEqual({ mode: "warn" });
});

test("workers.tester and workers.review-vote exist and are empty", () => {
  const cfg = loadConfig(dir());
  expect(cfg.workers.tester).toEqual({});
  expect(cfg.workers["review-vote"]).toEqual({});
});

test("queueHungHolderMs: absent is an hour, 0 means alert only, a negative or text value keeps the default", () => {
  expect(loadConfig("/nonexistent-dir").queueHungHolderMs).toBe(3_600_000);
  for (const [value, want] of [[0, 0], [5_000, 5_000], [-1, 3_600_000], ["30", 3_600_000]] as const) {
    const d = dir();
    writeFileSync(join(d, "config.json"), JSON.stringify({ queueHungHolderMs: value }));
    expect(loadConfig(d).queueHungHolderMs).toBe(want);
  }
});
