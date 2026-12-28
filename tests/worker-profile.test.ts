import { runConfig, runOrder } from "../src/engine/session-runner";
import { test, expect } from "bun:test";
import { profileDeps } from "../src/engine/worker-profile";
import { configureWorkerNetwork, DEFAULT_WORKER_NETWORK_CFG } from "../src/engine/worker-network";
import { DEFAULT_INSTRUCTION_FILES_CFG } from "../src/engine/instruction-files";
import { DEFAULT_GOVERNOR_CFG } from "../src/engine/governor";

const cfg = {
  providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
  workers: {
    company: { effort: "low" as const }, project: {}, dispatch: {},
    loop: { model: "sonnet", skills: [] as string[] },
    judge: { model: "haiku", effort: "low" as const },
    ingress: { effort: "low" as const }, handoff: { model: "haiku", effort: "low" as const }, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {},
  },
  workerEnv: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" },
};

test("profileDeps folds the path profile + workerEnv into RunDeps", () => {
  const d = profileDeps(cfg, "loop");
  expect(d.provider).toBe("subscription");
  expect(d.model).toBe("sonnet");
  expect(d.skills).toEqual([]);
  expect(d.env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" });
});

test("call-site base wins over the profile and keeps unrelated fields", () => {
  const d = profileDeps(cfg, "judge", { effort: "medium", disallowedTools: ["Write"] });
  expect(d.effort).toBe("medium");        // base beats profile
  expect(d.model).toBe("haiku");          // profile fills the gap
  expect(d.disallowedTools).toEqual(["Write"]);
});

test("empty profile + empty env adds only the planner and implementer subagents (ADR-0063, ADR-0083); a path without one adds nothing", () => {
  const d = profileDeps({ workers: cfg.workers, workerEnv: {} }, "dispatch");
  expect(Object.keys(d)).toEqual(["workerPath", "effort", "instructionFiles", "workerToolOutput", "contextTokens", "agents"]); // the guard is the fail-closed dispatch default (ADR-0094)
  expect((d.agents as Record<string, { model?: string; effort?: string }>).planner).toMatchObject({ model: "opus", effort: "max" });
  expect(Object.keys(d.agents as object)).toEqual(["planner", "implementer"]);
  expect(profileDeps({ workers: cfg.workers, workerEnv: {} }, "judge").agents).toBeUndefined();
});

test("profileDeps threads the configured own-work SDK provider into every launch path", () => {
  const d = profileDeps(
    { ...cfg, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } },
    "project",
  );
  expect(d.provider).toBe("codex");
});

test("codebase-memory profiles carry the configured binary on every operator coding path", () => {
  for (const codebaseMemoryBin of ["/tools/project-a-memory", "/tools/project-b-memory"]) {
    const configured = { ...cfg, codebaseMemoryBin, providers: { ...cfg.providers, ownWork: "codex" as const } };
    for (const path of ["dispatch", "project", "company", "loop"] as const) {
      expect(profileDeps(configured, path).codebaseMemoryBin).toBe(codebaseMemoryBin);
    }
  }
});

test("codebase-memory profiles omit an absent or blank binary rather than inheriting an old grant", () => {
  for (const codebaseMemoryBin of [undefined, "", "  \t"]) {
    expect(profileDeps({ ...cfg, codebaseMemoryBin }, "project", { codebaseMemoryBin: "/old-memory" }).codebaseMemoryBin).toBeUndefined();
  }
});

test("codebase-memory profiles strip the grant from excluded worker paths and authority", () => {
  const configured = { ...cfg, codebaseMemoryBin: "/tools/memory", providers: { ...cfg.providers, ownWork: "codex" as const } };
  for (const path of ["ingress", "consult", "judge", "handoff", "secretary", "review", "tester", "review-vote"] as const) {
    expect(profileDeps(configured, path, { codebaseMemoryBin: "/old-memory" }).codebaseMemoryBin).toBeUndefined();
  }
  for (const restriction of [
    { restrictedWorkerNetwork: true },
    { codexSandboxMode: "read-only" as const },
    { disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"] },
    { lane: { kind: "read-only" as const, projectFolder: "/project" } },
    { lane: { kind: "code" as const, customer: true as const, projectFolder: "/project" } },
    { sandbox: { network: { deniedDomains: ["*"] } } },
  ]) {
    expect(profileDeps(configured, "project", { codebaseMemoryBin: "/old-memory", ...restriction }).codebaseMemoryBin).toBeUndefined();
  }
});

test("worker profiles capture Claude billing config without sharing the mutable selection", () => {
  const claudeAuth = { mode: "api" as "subscription" | "api", apiKeyEnv: "NEO_TEST_CREDITS_KEY" };
  const d = profileDeps({ ...cfg, claudeAuth }, "project");
  expect(d.claudeAuth).toEqual(claudeAuth);
  claudeAuth.mode = "subscription";
  expect(d.claudeAuth?.mode).toBe("api");
});

test("profileDeps preserves the launch path's explicitly selected Codex Docker opt-in", () => {
  const d = profileDeps(
    {
      ...cfg,
      providers: { ownWork: "codex" as const, customerWork: "gemini" as const },
    },
    "dispatch",
    { codexDockerSocket: "/run/docker-engine.sock" },
  );
  expect(d.codexDockerSocket).toBe("/run/docker-engine.sock");
});

test("Codex planner is configured for project work and stays out of company and read-only paths", () => {
  const codex = {
    ...cfg,
    providers: { ownWork: "codex" as const, customerWork: "gemini" as const },
    workerEnv: { NEO_CODEX_PLANNER_MODEL: "gpt-6-astra", NEO_CODEX_PLANNER_EFFORT: "high" },
  };
  for (const path of ["project", "dispatch", "loop"] as const) {
    expect(profileDeps(codex, path).codexPlanner).toMatchObject({ model: "gpt-6-astra", effort: "high" });
  }
  for (const path of ["company", "consult", "ingress", "judge"] as const) {
    expect(profileDeps(codex, path).codexPlanner).toBeUndefined();
  }
  expect(profileDeps({ ...codex, providers: cfg.providers }, "project").codexPlanner).toBeUndefined();
});

test("Codex planner is disabled without a configured model and defaults invalid effort safely", () => {
  const codex = { ...cfg, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } };
  expect(profileDeps(codex, "project").codexPlanner).toBeUndefined();
  const configured = { ...codex, workerEnv: { NEO_CODEX_PLANNER_MODEL: "gpt-6-astra", NEO_CODEX_PLANNER_EFFORT: "bad" } };
  expect(profileDeps(configured, "project").codexPlanner?.effort).toBe("high");
});

// A config that pins models (ADR-0005). `cfg` above deliberately has no `models` block, so the
// tests above keep asserting the pre-pin behaviour.
const pinned = {
  ...cfg,
  models: {
    default: "claude-opus-5-5[1m]",
    aliases: {
      opus: "claude-opus-5-5[1m]",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-4-5",
      fable: "claude-fable-5-1",
    },
  },
};

test("profileDeps: a path with no model of its own gets the PINNED default, not nothing", () => {
  // The defect: `dispatch: {}` meant RunDeps.model stayed undefined and the worker silently took
  // whatever the subscription defaulted to. Absence must now mean the pinned default.
  expect(profileDeps(pinned, "dispatch").model).toBe("claude-opus-5-5[1m]");
  expect(profileDeps(pinned, "project").model).toBe("claude-opus-5-5[1m]");
  expect(profileDeps(pinned, "secretary").model).toBe("claude-opus-5-5[1m]");
});

test("profileDeps: a tier alias in a profile expands to the real pinned 5.5 model id", () => {
  expect(profileDeps(pinned, "loop").model).toBe("claude-sonnet-5-5");   // profile says "sonnet"
  expect(profileDeps(pinned, "judge").model).toBe("claude-haiku-4-5");   // profile says "haiku"
});

test("profileDeps: a blank or whitespace profile model falls back to the pinned default", () => {
  const blank = { ...pinned, workers: { ...pinned.workers, dispatch: { model: "   " } } };
  expect(profileDeps(blank, "dispatch").model).toBe("claude-opus-5-5[1m]");
});

test("profileDeps: an id the alias map does not know passes through untouched", () => {
  // A wrong id must fail loudly at the SDK (classifyApiError → model_not_found), not be silently
  // replaced by the default — that would mask a typo and clobber provider-native ids.
  const exotic = { ...pinned, workers: { ...pinned.workers, dispatch: { model: "claude-opus-4-8" } } };
  expect(profileDeps(exotic, "dispatch").model).toBe("claude-opus-4-8");
});

test("profileDeps: a call-site model still wins over both the profile and the pinned default", () => {
  expect(profileDeps(pinned, "loop", { model: "claude-fable-5-1" }).model).toBe("claude-fable-5-1");
  expect(profileDeps(pinned, "loop", { model: "fable" }).model).toBe("claude-fable-5-1"); // alias too
});

test("profileDeps: Codex gets NO Claude pin — the Codex adapter keeps owning its own model", () => {
  // models.* names Claude ids; injecting one into a Codex run would only be dropped downstream as
  // a foreign model, re-creating the invisible-default bug one layer down.
  const d = profileDeps({ ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } }, "dispatch");
  expect(d.provider).toBe("codex");
  expect(d.model).toBeUndefined();
});

test("profileDeps applies the SDK table: Codex keeps model/effort but drops Claude-only profile env", () => {
  const d = profileDeps(
    {
      ...cfg,
      providers: { ownWork: "codex" as const, customerWork: "gemini" as const },
      workers: {
        ...cfg.workers,
        loop: { model: "sonnet", effort: "high" as const, skills: [] as string[], maxTurns: 4 },
      },
      workerEnv: {
        ANTHROPIC_API_KEY: "anthropic",
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70",
        CLAUDE_CODE_SUBAGENT_MODEL: "opus",
        CODEX_API_KEY: "codex",
        MAX_MCP_OUTPUT_TOKENS: "12000",
        NEO_TEST_FLAG: "1",
      },
    },
    "loop",
    { env: { CLAUDE_CODE_EXTRA: "drop", OPENAI_API_KEY: "openai" } },
  );

  expect(d.provider).toBe("codex");
  expect(d.model).toBe("sonnet");
  expect(d.effort).toBe("high");
  expect(d.skills).toBeUndefined();
  expect(d.maxTurns).toBeUndefined();
  expect(d.env).toEqual({
    CODEX_API_KEY: "codex",
    NEO_TEST_FLAG: "1",
    OPENAI_API_KEY: "openai",
  });
});

test("profileDeps: a [1m] tier alias expands and keeps the 1M tag on the pinned id", () => {
  const tagged = { ...pinned, workers: { ...pinned.workers, dispatch: { model: "sonnet[1m]" } } };
  expect(profileDeps(tagged, "dispatch").model).toBe("claude-sonnet-5-5[1m]");
});

test("profileDeps: an alias key is matched case-insensitively", () => {
  const upper = { ...pinned, workers: { ...pinned.workers, dispatch: { model: "Opus" } } };
  expect(profileDeps(upper, "dispatch").model).toBe("claude-opus-5-5[1m]");
});

// ADR-0094 (IF.11): each launch path carries its instruction-file guard; operator paths none.
test("IF.11 profileDeps gives the unattended paths a deny guard, the operator paths none, dispatch ask", () => {
  for (const p of ["loop", "secretary", "judge", "ingress", "handoff", "consult", "review"] as const) {
    expect(profileDeps(cfg, p).instructionFiles?.mode).toBe("deny");
  }
  expect(profileDeps(cfg, "company").instructionFiles).toBeNull();
  expect(profileDeps(cfg, "project").instructionFiles).toBeNull();
  expect(profileDeps(cfg, "dispatch").instructionFiles?.mode).toBe("ask");
  expect(profileDeps(cfg, "dispatch", { instructionFiles: null }).instructionFiles).toBeNull();
  const given = { mode: "deny" as const, cfg: DEFAULT_INSTRUCTION_FILES_CFG };
  expect(profileDeps(cfg, "dispatch", { instructionFiles: given }).instructionFiles).toBe(given);
});

test("IF.11 the guard takes its set from governor.instructionFiles; enabled:false gives none", () => {
  const custom = { ...DEFAULT_INSTRUCTION_FILES_CFG, names: ["NOTES.md"] };
  const withGov = (instructionFiles: typeof custom) => ({ ...cfg, governor: { ...DEFAULT_GOVERNOR_CFG, instructionFiles } });
  expect(profileDeps(withGov(custom), "loop").instructionFiles?.cfg.names).toEqual(["NOTES.md"]);
  expect(profileDeps(withGov({ ...custom, enabled: false }), "loop").instructionFiles).toBeNull();
});

// ---- T16: helper-agent caps and the profile pass-through (AC S.1, S.4) ----
import { implementerPrompt, plannerPrompt, RETURN_CONTRACT } from "../src/engine/standing-rules";

test("T16: absent subagent caps use policy context targets without turn caps", () => {
  const d = profileDeps(cfg, "dispatch");
  for (const n of ["planner", "implementer"] as const) {
    expect("maxTurns" in d.agents![n]).toBe(false);
    expect(d.agents![n].autoCompactWindow).toBe(200000);
  }
});

test("T16: subagents caps > 0 land on the planner and implementer definitions", () => {
  const subagents = {
    planner: { maxTurns: 12, autoCompactWindow: 120000 }, implementer: { maxTurns: 40, autoCompactWindow: 0 },
    backend: { maxTurns: 0, autoCompactWindow: 0 }, frontend: { maxTurns: 0, autoCompactWindow: 0 },
  };
  const d = profileDeps({ ...cfg, subagents }, "project");
  expect(d.agents!.planner.maxTurns).toBe(12);
  expect(d.agents!.planner.autoCompactWindow).toBe(120000);
  expect(d.agents!.implementer.maxTurns).toBe(40);
  expect(d.agents!.implementer.autoCompactWindow).toBe(200000);
});

test("T16: the engine-shipped planner and implementer prompts end with the return contract exactly once", () => {
  const d = profileDeps(cfg, "dispatch");
  for (const p of [d.agents!.planner.prompt, d.agents!.implementer.prompt, plannerPrompt(), implementerPrompt()]) {
    expect(p.endsWith(RETURN_CONTRACT)).toBe(true);
    expect(p.split(RETURN_CONTRACT).length - 1).toBe(1);
  }
});

test("T16: subagentCacheTtl, maxConcurrentSubagents and taskBudgetTokens pass through when set, and not when unset", () => {
  const set = { ...cfg, workers: { ...cfg.workers, dispatch: { subagentCacheTtl: "1h" as const, maxConcurrentSubagents: 2, taskBudgetTokens: 500000 } } };
  const d = profileDeps(set, "dispatch");
  expect(d.subagentCacheTtl).toBe("1h");
  expect(d.maxConcurrentSubagents).toBe(2);
  expect(d.taskBudgetTokens).toBe(500000);
  const none = profileDeps(cfg, "dispatch");
  expect("subagentCacheTtl" in none).toBe(false);
  expect("maxConcurrentSubagents" in none).toBe(false);
  expect("taskBudgetTokens" in none).toBe(false);
});

test("T16: maxConcurrentSubagents 0 (no limit) still passes through; a caller's value wins", () => {
  const set = { ...cfg, workers: { ...cfg.workers, dispatch: { maxConcurrentSubagents: 0 } } };
  expect(profileDeps(set, "dispatch").maxConcurrentSubagents).toBe(0);
  expect(profileDeps(set, "dispatch", { maxConcurrentSubagents: 3 }).maxConcurrentSubagents).toBe(3);
});

test("T16: the pass-through fields are dropped for a provider that does not support them (Codex)", () => {
  const set = { ...cfg, workers: { ...cfg.workers, dispatch: { subagentCacheTtl: "1h" as const, maxConcurrentSubagents: 2, taskBudgetTokens: 500000 } } };
  const d = profileDeps({ ...set, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } }, "dispatch");
  expect("subagentCacheTtl" in d).toBe(false);
  expect("maxConcurrentSubagents" in d).toBe(false);
  // The task budget stays so the Codex adapter can warn that it cannot enforce it (S.3).
  expect(d.taskBudgetTokens).toBe(500000);
});

test("profileDeps names the worker path in workerPath; a caller's value wins", () => {
  expect(profileDeps(cfg, "dispatch").workerPath).toBe("dispatch");
  expect(profileDeps(cfg, "loop").workerPath).toBe("loop");
  expect(profileDeps(cfg, "loop", { workerPath: "x" }).workerPath).toBe("x");
});


test("ingress network provenance is sticky when another worker profile is applied", () => {
  const ingress = profileDeps(cfg, "ingress", { restrictedWorkerNetwork: false });
  expect(ingress.restrictedWorkerNetwork).toBe(true);
  expect(profileDeps(cfg, "handoff", ingress).restrictedWorkerNetwork).toBe(true);
});

test("public read-only Codex profiles select governed Claude before model and environment filtering", () => {
  const codex = { ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const }, workers: { ...pinned.workers, consult: { model: "gpt-6-sol" } }, workerEnv: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "71", OPENAI_API_KEY: "fixture-key" } };
  const d = profileDeps(codex, "consult", { resume: "codex-id", forkSession: true });
  expect(d.provider).toBe("subscription");
  expect(d.model).toBe(pinned.models.default);
  expect(d.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("71");
  expect(d.resume).toBeUndefined();
  expect(d.forkSession).toBeUndefined();
  expect(d.disallowedTools).toContain("Bash");
  const late = profileDeps(codex, "project");
  expect(late.provider).toBe("codex");
  expect(late.governedFallback?.model).toBe(pinned.models.default);
  expect(late.governedFallback?.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("71");
});

test("reapplying a governed Claude profile preserves its own resume and fork identity", () => {
  const codex = { ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } };
  const first = profileDeps(codex, "consult", { resume: "foreign-codex-id", forkSession: true });
  expect(first.provider).toBe("subscription");
  expect(first.resume).toBeUndefined();
  const continuation = profileDeps(codex, "consult", { ...first, resume: "claude-continuation-id", forkSession: true });
  expect(continuation.provider).toBe("subscription");
  expect(continuation.resume).toBe("claude-continuation-id");
  expect(continuation.forkSession).toBe(true);
});

test("governed side profiles retain budgets, effort, tool restrictions and configured Claude capabilities", () => {
  const codex = {
    ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const },
    workers: { ...pinned.workers, dispatch: { model: "gpt-provider-native", effort: "high" as const, maxTurns: 8, taskBudgetTokens: 12_000, subagentCacheTtl: "1h" as const, maxConcurrentSubagents: 2 } },
    workerEnv: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "72", NEO_PROFILE_SETTING: "config" },
  };
  const d = profileDeps(codex, "dispatch", {
    lane: { kind: "read-only", projectFolder: "/project" },
    env: { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet", NEO_PROFILE_SETTING: "call" },
  });
  expect(d).toMatchObject({
    provider: "subscription", requestedProvider: "codex", model: pinned.models.default,
    effort: "high", maxTurns: 8, taskBudgetTokens: 12_000, subagentCacheTtl: "1h", maxConcurrentSubagents: 2,
    lane: { kind: "read-only", projectFolder: "/project" },
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "72", CLAUDE_CODE_SUBAGENT_MODEL: "sonnet", NEO_PROFILE_SETTING: "call" },
  });
});

test("a compatible Claude alias survives routing while a foreign model falls back to configured Claude", () => {
  const codex = { ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } };
  expect(profileDeps(codex, "consult", { model: "sonnet" }).model).toBe(pinned.models.aliases.sonnet);
  expect(profileDeps(codex, "consult", { model: "arbitrary-provider-model" }).model).toBe(pinned.models.default);
});

test("restricted ingress and disabled read-only work keep Codex and compatible resume identities", () => {
  const codex = { ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } };
  expect(profileDeps(codex, "ingress", { codexSandboxMode: "read-only", resume: "codex-customer" })).toMatchObject({
    provider: "codex", resume: "codex-customer", restrictedWorkerNetwork: true,
  });
  configureWorkerNetwork({ ownWork: "disabled" });
  try {
    expect(profileDeps(codex, "consult", { resume: "codex-offline", forkSession: true })).toMatchObject({
      provider: "codex", resume: "codex-offline", forkSession: true,
    });
  } finally { configureWorkerNetwork(DEFAULT_WORKER_NETWORK_CFG); }
});

test("context policy selects explicit big capability and bounds helper windows by their parent", () => {
  const contextCfg = { ...cfg, workerContext: { defaultTokens: 200_000 as const, bigTokens: 1_000_000 as const, plannerTokens: 1_000_000 as const } };
  const ordinary = profileDeps(contextCfg, "dispatch");
  expect(ordinary.contextTokens).toBe(200_000);
  expect(ordinary.agents?.planner?.autoCompactWindow).toBe(200_000);
  const big = profileDeps(contextCfg, "dispatch", { orderSize: "big" });
  expect(big.contextTokens).toBe(1_000_000);
  expect(big.agents?.planner?.autoCompactWindow).toBe(1_000_000);
  expect(big.agents?.implementer?.autoCompactWindow).toBe(200_000);
  for (const orderSize of [undefined, "quick", "standard"] as const) {
    expect(profileDeps(contextCfg, "dispatch", { orderSize }).contextTokens).toBe(200_000);
  }
});

test("Claude size defaults are resolved per field without becoming configured path overrides", () => {
  const empty = { ...pinned, workers: { ...pinned.workers, dispatch: {}, project: {}, loop: {} } };
  for (const path of ["dispatch", "project", "loop"] as const) {
    for (const [orderSize, tier, effort] of [["quick", "sonnet", "medium"], ["standard", "sonnet", "high"], ["big", "opus", "high"]] as const) {
      const d = profileDeps(empty, path, { orderSize });
      expect(d).toMatchObject({ model: pinned.models.aliases[tier], effort });
    }
  }
  expect(profileDeps(empty, "dispatch")).toMatchObject({ model: pinned.models.default, effort: "high" });
  const configured = { ...empty, workers: { ...empty.workers, dispatch: { model: "haiku", effort: "low" as const, bySize: { quick: { model: "sonnet", effort: "medium" as const } } } } };
  expect(profileDeps(configured, "dispatch", { orderSize: "quick" })).toMatchObject({ model: pinned.models.aliases.sonnet, effort: "medium" });
  expect(profileDeps(configured, "dispatch", { orderSize: "standard" })).toMatchObject({ model: pinned.models.aliases.haiku, effort: "low" });
  expect(profileDeps(configured, "dispatch", { orderSize: "quick", model: "opus", effort: "max" })).toMatchObject({ model: pinned.models.aliases.opus, effort: "max" });
  const modelOnly = { ...empty, workers: { ...empty.workers, dispatch: { model: "haiku" } } };
  expect(profileDeps(modelOnly, "dispatch", { orderSize: "quick" })).toMatchObject({ model: pinned.models.aliases.haiku, effort: "medium" });
  const effortOnly = { ...empty, workers: { ...empty.workers, dispatch: { effort: "max" as const } } };
  expect(profileDeps(effortOnly, "dispatch", { orderSize: "quick" })).toMatchObject({ model: pinned.models.aliases.sonnet, effort: "max" });
});

test("all Claude paths receive explicit role effort and review keeps Opus", () => {
  const empty = { ...pinned, workers: Object.fromEntries(Object.keys(pinned.workers).map((path) => [path, {}])) as typeof pinned.workers };
  for (const path of Object.keys(empty.workers) as Array<keyof typeof empty.workers>) {
    expect(profileDeps(empty, path).effort).toBe(path === "company" || path === "ingress" ? "low" : "high");
  }
  const d = profileDeps({ ...empty, models: { ...pinned.models, default: pinned.models.aliases.sonnet } }, "review");
  expect(d).toMatchObject({ model: pinned.models.aliases.opus, effort: "high" });
  expect(profileDeps(empty, "dispatch", { orderSize: "big" }).agents?.planner).toMatchObject({ model: pinned.models.aliases.opus, effort: "max" });
});


test("native Codex ignores Claude size costs while governed Claude fallback receives them", () => {
  const empty = { ...pinned, providers: { ownWork: "codex" as const, customerWork: "gemini" as const }, workers: { ...pinned.workers, project: {}, dispatch: {}, consult: {} } };
  const native = profileDeps(empty, "project", { orderSize: "quick" });
  expect(native.provider).toBe("codex");
  expect(native.model).toBeUndefined();
  expect(native.effort).toBeUndefined();
  const governed = profileDeps(empty, "dispatch", { orderSize: "quick", lane: { kind: "read-only", projectFolder: "/tmp" } });
  expect(governed).toMatchObject({ provider: "subscription", model: pinned.models.aliases.sonnet, effort: "medium" });
});

test("effective big workflow may lower its query capability without losing the big model policy", () => {
  const empty = { ...pinned, workers: { ...pinned.workers, dispatch: {} } };
  const lowered = profileDeps(empty, "dispatch", { orderSize: "big", contextTokens: 200000 });
  expect(lowered).toMatchObject({ model: pinned.models.aliases.opus, effort: "high", contextTokens: 200000 });
  expect(lowered.agents?.planner.autoCompactWindow).toBe(200000);
  const options = runConfig(lowered);
  expect(options.model).toBe(pinned.models.aliases.opus.replace(/\[1m\]$/i, ""));
  expect(options.effort).toBe("high");
  expect((options.env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
  expect(profileDeps(empty, "dispatch", { orderSize: "big" }).contextTokens).toBe(1000000);
  for (const orderSize of [undefined, "quick", "standard"] as const) {
    expect(profileDeps(empty, "dispatch", { orderSize, contextTokens: 1000000 }).contextTokens).toBe(200000);
  }
});


test("quick SDK launches keep the implementer optional in both brief carriers", async () => {
  const { assembleBrief } = await import("../src/engine/brief-sections");
  const { LEAD_RULE, PUBLICATION_REVOCATION_RULE } = await import("../src/engine/standing-rules");
  for (const carrier of ["brief", "system"] as const) {
    const brief = assembleBrief({ size: "quick", task: "Rename the local label and test it." }, carrier, "claude");
    let captured: Record<string, unknown> | undefined;
    const deps = profileDeps(pinned, "dispatch", {
      orderSize: "quick",
      ...(brief.systemAppend ? { systemPrompt: { append: brief.systemAppend, excludeDynamicSections: true } } : {}),
    });
    await runOrder({ id: `quick-${carrier}`, source: "neo", folder: "/tmp", task: brief.prompt, chatId: 1, createdAt: 0 },
      { onMessage() {}, onEscalation: async () => "deny" }, {
        ...deps,
        query: ((args: { options: Record<string, unknown> }) => {
          captured = args.options;
          return (async function* () { yield { type: "result", subtype: "success", session_id: "quick-session", result: "done", total_cost_usd: 0 }; })();
        }) as never,
      });
    const agents = captured?.agents as Record<string, { description: string; model?: string; effort?: string }>;
    expect(agents.implementer.description.toLowerCase()).toContain("optional");
    expect(agents.implementer.description).toContain("implement and verify inline");
    expect(agents.implementer.description).not.toContain("Use it for every implementation step");
    expect(agents.implementer.model).toBe(pinned.models.aliases.sonnet);
    expect(agents.planner).toMatchObject({ model: pinned.models.aliases.opus.replace(/\[1m\]$/i, ""), effort: "max" });
    const instructions = brief.prompt + "\n" + ((captured?.systemPrompt as { append?: string } | undefined)?.append ?? "");
    expect(instructions).not.toContain(LEAD_RULE);
    expect(instructions).toContain(PUBLICATION_REVOCATION_RULE);
    expect(instructions).toContain("Never `--no-verify`");
  }
});

test("standard, big and unsized worker profiles retain mandatory step delegation", () => {
  for (const orderSize of [undefined, "standard", "big"] as const) {
    const deps = profileDeps(pinned, "dispatch", { ...(orderSize ? { orderSize } : {}) });
    expect(deps.agents?.implementer?.description).toContain("Use it for every implementation step");
    expect(deps.agents?.planner?.model?.replace(/\[1m\]$/i, "")).toBe(pinned.models.aliases.opus.replace(/\[1m\]$/i, ""));
    expect(deps.agents?.planner?.effort).toBe("max");
  }
});

test("profileDeps carries configured output bounds to Claude and its governed fallback, while native Codex stays untouched", () => {
  const workerToolOutput = { enabled: false, maxChars: 12000, testSuccessLines: true, artifactDir: ".neo/scratch/output" };
  for (const path of ["dispatch", "project", "loop", "company", "handoff"] as const) {
    expect(profileDeps({ ...cfg, workerToolOutput }, path).workerToolOutput).toEqual(workerToolOutput);
  }
  const codex = { ...cfg, workerToolOutput, providers: { ownWork: "codex" as const, customerWork: "gemini" as const } };
  // Public own-work consult is routed through the existing governed Claude fallback.
  expect(profileDeps(codex, "consult").workerToolOutput).toEqual(workerToolOutput);
  configureWorkerNetwork({ ownWork: "disabled" });
  try {
    expect(profileDeps(codex, "dispatch").workerToolOutput).toBeUndefined();
  } finally { configureWorkerNetwork(DEFAULT_WORKER_NETWORK_CFG); }
  expect(profileDeps({ ...cfg, workerToolOutput }, "dispatch", { workerToolOutput: { ...workerToolOutput, enabled: true } }).workerToolOutput?.enabled).toBe(true);
});

test("big profile helpers preserve lower targets but cannot inherit the parent's 1M or ambient effort", () => {
  const deps = profileDeps({ ...pinned, workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 1000000 } }, "dispatch", {
    orderSize: "big", agents: {
      custom: { description: "custom", prompt: "work" },
      frontend: { description: "frontend", prompt: "work", autoCompactWindow: 900000 },
      backend: { description: "backend", prompt: "work", autoCompactWindow: 100000, effort: "medium" },
    },
  });
  expect(deps.agents?.planner).toMatchObject({ autoCompactWindow: 1000000, effort: "max" });
  expect(deps.agents?.custom).toMatchObject({ autoCompactWindow: 200000, effort: "high" });
  expect(deps.agents?.frontend).toMatchObject({ autoCompactWindow: 200000, effort: "high" });
  expect(deps.agents?.backend).toMatchObject({ autoCompactWindow: 100000, effort: "medium" });
});

test("tester and review-vote resolve to sonnet, high; a configured model wins", () => {
  const empty = { ...pinned, workers: Object.fromEntries(Object.keys(pinned.workers).map((path) => [path, {}])) as typeof pinned.workers };
  for (const path of ["tester", "review-vote"] as const) {
    expect(profileDeps(empty, path)).toMatchObject({ model: pinned.models.aliases.sonnet, effort: "high" });
    const set = { ...empty, workers: { ...empty.workers, [path]: { model: "opus" } } };
    expect(profileDeps(set, path).model).toBe(pinned.models.aliases.opus);
  }
});

// ---- Plan P2 2.7: fewer tool schemas (workers.<path>.denyTools) ----
test("2.7: no denyTools = disallowedTools untouched (today's behaviour)", () => {
  expect(profileDeps(cfg, "dispatch").disallowedTools).toBeUndefined();
  expect(profileDeps(cfg, "consult").disallowedTools).toEqual(profileDeps(cfg, "consult").disallowedTools);
});

test("2.7: workers.<path>.denyTools joins disallowedTools on a Claude run, never replacing a call site's list", () => {
  const withDeny = { ...cfg, workers: { ...cfg.workers, dispatch: { denyTools: ["Workflow", "ReportFindings"] }, consult: { denyTools: ["Workflow"] } } };
  expect(profileDeps(withDeny, "dispatch").disallowedTools).toEqual(["Workflow", "ReportFindings"]);
  expect(profileDeps(withDeny, "dispatch", { disallowedTools: ["Write"] }).disallowedTools).toEqual(["Write", "Workflow", "ReportFindings"]);
  const consult = profileDeps(withDeny, "consult").disallowedTools!;
  expect(consult).toContain("Bash");
  expect(consult).toContain("Workflow");
  // Another path is not touched.
  expect(profileDeps(withDeny, "loop").disallowedTools).toBeUndefined();
});

test("2.7: a Codex run never gets denyTools (the field is Claude-only)", () => {
  const codex = { ...cfg, providers: { ownWork: "codex" as const, customerWork: "gemini" as const }, workers: { ...cfg.workers, dispatch: { denyTools: ["Workflow"] } } };
  const d = profileDeps(codex, "dispatch");
  if (d.provider === "codex") expect(d.disallowedTools).toBeUndefined();
});

// ---- Plan P2 2.6: implementer limits ----
import { agentCaps } from "../src/engine/agent-teams";

test("2.6: agentCaps turns denyAgent into a definition that cannot start helpers; unset adds nothing", () => {
  expect(agentCaps({ maxTurns: 0, autoCompactWindow: 0 })).toEqual({});
  expect(agentCaps({ maxTurns: 0, autoCompactWindow: 0, denyAgent: true })).toEqual({ disallowedTools: ["Agent", "Task"] });
});

test("2.6: subagents.implementer.denyAgent removes the implementer's Agent tool; the planner keeps its own", () => {
  const subagents = {
    planner: { maxTurns: 0, autoCompactWindow: 0 }, implementer: { maxTurns: 0, autoCompactWindow: 0, denyAgent: true },
    backend: { maxTurns: 0, autoCompactWindow: 0 }, frontend: { maxTurns: 0, autoCompactWindow: 0 },
  };
  const d = profileDeps({ ...cfg, subagents }, "dispatch");
  expect(d.agents!.implementer.disallowedTools).toEqual(["Agent", "Task"]);
  expect(d.agents!.planner.disallowedTools).toBeUndefined();
  expect(profileDeps(cfg, "dispatch").agents!.implementer.disallowedTools).toBeUndefined();
});

test("2.6: with a turn cap the implementer is told to return what is still open; without one its prompt is unchanged", () => {
  expect(profileDeps(cfg, "dispatch").agents!.implementer.prompt).toBe(implementerPrompt());
  const subagents = {
    planner: { maxTurns: 0, autoCompactWindow: 0 }, implementer: { maxTurns: 40, autoCompactWindow: 0 },
    backend: { maxTurns: 0, autoCompactWindow: 0 }, frontend: { maxTurns: 0, autoCompactWindow: 0 },
  };
  const p = profileDeps({ ...cfg, subagents }, "dispatch").agents!.implementer.prompt;
  expect(p).toBe(implementerPrompt({ maxTurns: 40 }));
  expect(p).toContain("at most 40 turns");
  expect(p).toContain("what is still open");
  expect(p.endsWith(RETURN_CONTRACT)).toBe(true);
  expect(implementerPrompt({ maxTurns: 0 })).toBe(implementerPrompt());
});
