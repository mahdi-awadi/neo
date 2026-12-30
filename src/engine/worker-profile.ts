// Fold a config worker profile into RunDeps for a launch path. Pure + deterministic: the ONLY
// place path→model/effort/skills/env routing happens, so no launch site hardcodes cost choices.
import { resolve } from "node:path";
import { parseWorkerToolOutputCfg } from "./worker-tool-output";
import type { NeoConfig, ModelsCfg, WorkerPathName } from "../config";
import type { RunDeps } from "./session-runner";
import { DEFAULT_MODELS, filterSdkEnv, governedClaudeModel, sdkProvider, supportsRunConfigField, withLongContext } from "./model-resolver";
import { DEFAULT_INGRESS, readImplementerCfg, readPlannerCfg, readWorkerContextCfg } from "../config";
import { LEADS_DEFAULTS, type LeadsCfg } from "./leads-cfg";
import { PLANNER_PACK_LINE } from "./context-pack";
import { implementerPrompt, plannerPrompt, searcherPrompt } from "./standing-rules";
import { agentCaps } from "./agent-teams";
import { effectiveWorkerProvider } from "./worker-network";
import { DEFAULT_INSTRUCTION_FILES_CFG, instructionGuardFor } from "./instruction-files";
import { codexCodebaseMemory } from "./codex-codebase-memory";

/** What a consult run may never use (ADR-0050 §6): it answers a question and never acts — no writes,
 *  no shell, no helper agents, no slash commands. The read tools and the consult `neo` server stay.
 *  The mutating codebase-memory tools are listed too (ruling R10), so a codebase-memory server that
 *  reaches the run some other way (a project's .mcp.json) still cannot change an index or an ADR. */
export const CONSULT_DISALLOWED_TOOLS: readonly string[] = [
  "Write", "Edit", "NotebookEdit", "Bash", "Task", "Agent", "KillShell", "SlashCommand",
  "mcp__codebase-memory__delete_project", "mcp__codebase-memory__index_repository", "mcp__codebase-memory__manage_adr", "mcp__codebase-memory__ingest_traces",
];

type WorkerProfileConfig = Pick<NeoConfig, "workers" | "workerEnv"> &
  Partial<Pick<NeoConfig, "workerContext" | "workerToolOutput" | "claudeAuth" | "neoEnv" | "providers" | "models" | "governor" | "workRoot" | "handoffNotesDir" | "planner" | "implementer" | "subagents" | "briefs" | "workerShell" | "ingress" | "codebaseMemoryBin">> & {
    /** Plan P2 2.2, 2.5, 2.13 and v2 M.1 (ADR-0122). Absent = the defaults (all off). */
    leads?: LeadsCfg;
    /** The environment this engine host runs in (registry `localEnv()`): `dev` or `staging`. Absent = `dev`. */
    localEnv?: string;
  };

/** The launch paths whose workers design and build, so they get the `planner` subagent (ADR-0063). */
const PLANNER_PATHS: ReadonlySet<WorkerPathName> = new Set(["dispatch", "project", "loop"]);

/** Shipped costs are immutable resolver fallbacks, never copied into configured path profiles. */
const SIZE_DEFAULTS = Object.freeze({
  quick: Object.freeze({ model: "sonnet", effort: "medium" as const }),
  standard: Object.freeze({ model: "sonnet", effort: "high" as const }),
  big: Object.freeze({ model: "opus", effort: "high" as const }),
});
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const effortValue = (value: RunDeps["effort"]): RunDeps["effort"] => value && VALID_EFFORTS.has(value) ? value : undefined;
const modelValue = (value: string | undefined): string | undefined => value?.trim() || undefined;

/** Which model this launch gets, in precedence order: the call site, then the path's profile, then
 *  the pinned default — and whichever wins, a tier alias is expanded to its real id so no
 *  release-dependent alias leaves the engine (ADR-0005).
 *
 *  Absence is the defect being fixed, so absence (unset, or blank/whitespace) lands on
 *  `models.default`. Anything the alias map does not recognise is forwarded as written: the SDK is
 *  the authority on whether an id is real and reports an unknown one precisely, whereas
 *  substituting the default would mask a typo as a working config. */
export function pinnedModel(models: ModelsCfg | undefined, chosen: string | undefined): string | undefined {
  const named = chosen?.trim() || models?.default?.trim();
  if (!named) return chosen;              // no pin configured at all → leave the launch as it was
  const key = named.toLowerCase();
  const direct = models?.aliases?.[key];
  if (direct) return direct;
  // A tier alias may carry the `[1m]` context-size tag (`opus[1m]`, which is what the operator's own
  // Claude Code settings use). Expand the tier and keep the tag, so asking for 1M still gets 1M.
  const tier = key.match(/^([a-z]+)\[1m\]$/)?.[1];
  const tagged = tier ? models?.aliases?.[tier] : undefined;
  return tagged ? withLongContext(tagged) : named;
}

let neoEnvWarned = false;
function warnNeoEnvOnce(): void {
  if (neoEnvWarned) return;
  neoEnvWarned = true;
  console.warn("workers: NEO_ENV in workerEnv or a launch env is ignored; the engine sets it from the registry (ADR-0095)");
}
/** Test hook: allow the once-per-process warning again. */
export function resetNeoEnvWarning(): void { neoEnvWarned = false; }

export function profileDeps(
  cfg: WorkerProfileConfig,
  path: WorkerPathName,
  base: RunDeps = {},
): RunDeps {
  const p = cfg.workers[path] ?? {};
  const d: RunDeps = { ...base };
  if (cfg.claudeAuth && d.claudeAuth === undefined) d.claudeAuth = { ...cfg.claudeAuth };
  if (cfg.providers?.ownWork && d.provider === undefined) d.provider = cfg.providers.ownWork;
  // Capability selection precedes provider-specific models, environment filtering and resumes.
  if (d.workerPath === undefined) d.workerPath = path;
  if (path === "ingress") d.restrictedWorkerNetwork = true;
  if (path === "consult" && d.disallowedTools === undefined) d.disallowedTools = [...CONSULT_DISALLOWED_TOOLS];
  const requested = d.requestedProvider ?? d.provider;
  const selected = effectiveWorkerProvider({ source: "neo" }, d);
  const sized = d.orderSize ? p.bySize?.[d.orderSize] : undefined;
  const leads = cfg.leads ?? LEADS_DEFAULTS;
  // Plan P2 2.13: `leads.ladder.bigLead: "sonnet"` makes the shipped big dispatch lead Sonnet; a configured model still wins.
  const ladderSonnet = path === "dispatch" && d.orderSize === "big" && leads.ladder.bigLead === "sonnet";
  const shipped = d.orderSize && PLANNER_PATHS.has(path) ? (ladderSonnet ? SIZE_DEFAULTS.standard : SIZE_DEFAULTS[d.orderSize]) : undefined;
  const roleModel = path === "review" ? "opus" : path === "tester" || path === "review-vote" ? "sonnet" : undefined;
  const roleEffort = path === "company" || path === "ingress" ? "low" : "high";
  const selectedModel = modelValue(base.model) ?? modelValue(sized?.model) ?? modelValue(p.model) ?? shipped?.model ?? roleModel;
  const selectedEffort = effortValue(base.effort) ?? effortValue(sized?.effort) ?? effortValue(p.effort) ?? shipped?.effort ?? roleEffort;
  const fallback = governedClaudeModel(pinnedModel(cfg.models, shipped?.model ?? roleModel), DEFAULT_MODELS.default);
  if (requested === "codex") {
    d.governedFallback = {
      model: governedClaudeModel(pinnedModel(cfg.models, selectedModel), fallback),
      env: { ...cfg.workerEnv, ...(base.env ?? {}) },
    };
  }
  const routed = d.provider === "codex" && selected === "subscription";
  if (routed) {
    d.requestedProvider = requested;
    d.provider = selected;
    d.model = d.governedFallback!.model;
    delete d.resume;
    delete d.forkSession;
  }
  delete d.env;
  // The customer/ingress path keeps bounds (its own config, fail-closed default); every operator path has none.
  if (d.workerShell === undefined) {
    const shell = path === "ingress" ? (cfg.ingress?.workerShell ?? DEFAULT_INGRESS.workerShell) : cfg.workerShell;
    if (shell) d.workerShell = shell;
  }
  // `models.*` names Claude ids, so it is applied on the Claude SDK only. Pinning one onto a Codex
  // run would just be dropped downstream as a foreign model, leaving the Codex default to apply
  // invisibly — the same bug one layer down. The Codex adapter keeps owning its own model.
  if (sdkProvider(d.provider) === "subscription") {
    const model = requested === "codex" ? d.governedFallback?.model : pinnedModel(cfg.models, selectedModel);
    if (model) d.model = model;
  } else if (supportsRunConfigField(d.provider, "model") && p.model && d.model === undefined) {
    d.model = p.model;
  }
  if (sdkProvider(d.provider) === "subscription") d.effort = selectedEffort;
  else if (supportsRunConfigField(d.provider, "effort") && d.effort === undefined) {
    d.effort = p.effort ?? (path === "company" || path === "ingress" ? "low" : undefined);
  }
  if (supportsRunConfigField(d.provider, "skills") && p.skills !== undefined && d.skills === undefined) d.skills = p.skills;
  if (supportsRunConfigField(d.provider, "maxTurns") && p.maxTurns && d.maxTurns === undefined) d.maxTurns = p.maxTurns;
  // The path names the profile this run came from, so the budget-stop line can name the `workers.<path>` knob.
  // W4: helper-agent controls are Claude SDK only; a Codex run drops them. Unset stays unset.
  if (sdkProvider(d.provider) === "subscription") {
    // Plan P2 2.7: tool schemas with no recorded use leave the prompt. Joined into the call site's list, never replacing
    // it (consult, ingress and read-only loops carry their own denies). Claude only: Codex has no such field.
    if (p.denyTools?.length) d.disallowedTools = [...new Set([...(d.disallowedTools ?? []), ...p.denyTools])];
    // Plan P2 2.3: the governor refuses a `fork` helper on this run (config `subagents.denyForks`).
    if (cfg.subagents?.denyForks === true && d.denyForks === undefined) d.denyForks = true;
    // Plan P2 2.1: with the per-SDK waiting rule, a hint on every Nth `sleep` poll in a row (0 = never).
    // Only the paths whose brief carries the waiting line (dispatch, preamble loops; the call site passes 0 otherwise).
    if ((path === "dispatch" || path === "loop") && cfg.briefs?.waitRule === "per-provider" && (cfg.briefs.sleepPollHintAfter ?? 0) > 0 && d.sleepPollHintAfter === undefined) {
      d.sleepPollHintAfter = cfg.briefs.sleepPollHintAfter;
    }
    if (p.subagentCacheTtl && d.subagentCacheTtl === undefined) d.subagentCacheTtl = p.subagentCacheTtl;
    if (p.maxConcurrentSubagents !== undefined && d.maxConcurrentSubagents === undefined) d.maxConcurrentSubagents = p.maxConcurrentSubagents;
  }
  // The task budget stays on a Codex run too (S.3): the Codex adapter cannot enforce it, and says so with a
  // `worker_compat_warning` instead of dropping the operator's setting without a trace.
  if (p.taskBudgetTokens && d.taskBudgetTokens === undefined) d.taskBudgetTokens = p.taskBudgetTokens;
  // The operator's standing out-of-folder write approval is own work only (ADR-0012): ingress runs
  // customer-driven briefs, so it keeps the fence.
  if (path !== "ingress" && cfg.governor && d.outOfFolderWrites === undefined) {
    d.outOfFolderWrites = cfg.governor.outOfFolderWrites;
  }
  // Instruction and memory files (ADR-0094): the operator's own sessions have no guard; a dispatch asks (a call site that
  // forgets is still protected); every other path denies. A value the call site gives (even null) wins.
  if (d.instructionFiles === undefined) {
    const files = cfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG;
    d.instructionFiles = instructionGuardFor({ path, workClass: "background", customer: false }, files);
  }
  // Dispatched, loop and consult workers stay in their project, helpers included (ADR-0031). Neo's
  // handoff notes are the one engine folder under the work root every worker writes.
  if ((path === "dispatch" || path === "loop" || path === "consult") && cfg.workRoot && d.projectFence === undefined) {
    d.projectFence = { root: cfg.workRoot, allow: cfg.handoffNotesDir ? [resolve(cfg.handoffNotesDir)] : [] };
  }
  if (sdkProvider(d.provider) === "subscription") d.workerToolOutput = parseWorkerToolOutputCfg(base.workerToolOutput ?? cfg.workerToolOutput);
  else delete d.workerToolOutput;
  const context = readWorkerContextCfg(cfg.workerContext);
  // Keep policy for a governed Claude fallback too; native Codex never receives Claude options.
  // A workflow may require big planning without authorizing a larger query. Callers may lower
  // capability, while a claimed 1M value can never upgrade ordinary/unknown work.
  // Plan P2 2.2 (ADR-0122, amending ADR-0108 §3): a big order flagged "1M for this order" at launch gets 1M even when
  // `workerContext.bigTokens` is 200k. The untrusted-size veto (`base.contextTokens: 200000`) still wins.
  const longFlag = base.longContext === true && leads.longContext.enabled;
  d.contextTokens = d.orderSize === "big" && base.contextTokens !== 200000 ? (longFlag ? 1000000 : context.bigTokens) : context.defaultTokens;
  if (!longFlag) delete d.longContext;
  const parentWindow = d.contextTokens;
  // The planner subagent (ADR-0063): the DESIGN phase and the final review run on the planning model at the
  // planning effort, from config; the main run keeps its own model. A caller's own agent of the same name wins.
  if (PLANNER_PATHS.has(path) && supportsRunConfigField(d.provider, "agents")) {
    const planner = readPlannerCfg(cfg.planner);
    const model = pinnedModel(cfg.models, planner.model) ?? planner.model;
    // ADR-0083 amended by ADR-0108: quick leads may build inline; their bounded helper stays
    // available. Standard/big leads delegate build steps and verify the results.
    const impl = readImplementerCfg(cfg.implementer);
    const implModel = pinnedModel(cfg.models, impl.model) ?? impl.model;
    d.agents = {
      planner: { description: PLANNER_DESCRIPTION, prompt: path === "dispatch" && leads.contextPack.enabled ? `${plannerPrompt()}\n${PLANNER_PACK_LINE}` : plannerPrompt(), model: parentWindow === 200000 ? model.replace(/\[1m\]$/i, "") : model, effort: plannerEffort(planner.effort, leads, base.plannerRisk), autoCompactWindow: Math.min(context.plannerTokens, parentWindow), ...agentCaps(cfg.subagents?.planner) },
      implementer: { description: d.orderSize === "quick" ? QUICK_IMPLEMENTER_DESCRIPTION : IMPLEMENTER_DESCRIPTION, prompt: implementerPrompt({ maxTurns: cfg.subagents?.implementer?.maxTurns, noSkills: cfg.subagents?.implementer?.noSkills }), model: implModel.replace(/\[1m\]$/i, ""), effort: impl.effort, autoCompactWindow: 200000, ...agentCaps(cfg.subagents?.implementer) },
      ...searcherAgent(cfg),
      ...(d.agents ?? {}),
    };
  }
  if (sdkProvider(d.provider) === "subscription" && d.agents) {
    d.agents = { ...d.agents };
    for (const [name, agent] of Object.entries(d.agents)) {
      const target = name === "planner" ? Math.min(context.plannerTokens, parentWindow) : 200000;
      const configured = typeof agent.autoCompactWindow === "number" && Number.isInteger(agent.autoCompactWindow) && agent.autoCompactWindow > 0 ? agent.autoCompactWindow : target;
      d.agents[name] = { ...agent, effort: agent.effort ?? (name === "planner" ? "max" : "high"), ...((parentWindow === 200000 || name !== "planner") && agent.model ? { model: agent.model.replace(/\[1m\]$/i, "") } : {}), autoCompactWindow: Math.min(configured, target) };
    }
  }
  // Plan v2 M.1 (P2 2.13): the advisor for a Sonnet dispatch lead. Off = nothing is passed, so the user settings apply.
  if (leads.advisor.enabled && path === "dispatch" && sdkProvider(d.provider) === "subscription" && /sonnet/i.test(d.model ?? "") && d.advisorModel === undefined) {
    d.advisorModel = (pinnedModel(cfg.models, leads.advisor.model) ?? leads.advisor.model).replace(/\[1m\]$/i, "");
    d.advisorMaxCalls = leads.advisor.maxCalls;
  }
  if (PLANNER_PATHS.has(path) && sdkProvider(d.provider) === "codex" && !d.codexPlanner) {
    const model = cfg.workerEnv.NEO_CODEX_PLANNER_MODEL?.trim();
    const configuredEffort = cfg.workerEnv.NEO_CODEX_PLANNER_EFFORT?.trim();
    const effort = configuredEffort && ["minimal", "low", "medium", "high", "xhigh"].includes(configuredEffort)
      ? configuredEffort as "minimal" | "low" | "medium" | "high" | "xhigh" : "high";
    if (model) d.codexPlanner = { model, effort, instructions: plannerPrompt() };
  }
  const env = filterSdkEnv(d.provider, { ...cfg.workerEnv, ...(base.env ?? {}) });
  // ADR-0095: with neoEnv on, NEO_ENV is the engine's own value, set after the merge so no config or call site wins.
  if (cfg.neoEnv?.enabled === true) {
    if ("NEO_ENV" in env) warnNeoEnvOnce();
    env.NEO_ENV = cfg.localEnv?.trim() || "dev";
  }
  if (d.governedFallback && cfg.neoEnv?.enabled === true) d.governedFallback.env!.NEO_ENV = cfg.localEnv?.trim() || "dev";
  if (Object.keys(env).length) d.env = env;
  // ADR-0168: this trusted grant comes from engine config, never an ambient MCP definition or
  // an inherited worker profile. The native resolver owns the shared authority exclusions.
  d.codebaseMemoryBin = cfg.codebaseMemoryBin?.trim() || undefined;
  if (!codexCodebaseMemory({ source: "neo" }, d)) delete d.codebaseMemoryBin;
  return d;
}

/** Plan P2 2.5: the planner's effort. `leads.planner.effortUnlessRisk` applies only when the launch knows no risk rule fired
 *  (`plannerRisk === false`); an unknown risk keeps the configured effort. */
function plannerEffort(configured: RunDeps["effort"], leads: LeadsCfg, risk: boolean | undefined): RunDeps["effort"] {
  return leads.planner.effortUnlessRisk && risk === false ? leads.planner.effortUnlessRisk : configured;
}

/** True when a run on this path and SDK gets the `searcher` helper, so its brief may name it (plan P2 2.3). The one
 *  predicate both `profileDeps` and the brief builders use: the rule never names a helper the run does not have. */
export function searcherOn(cfg: Pick<WorkerProfileConfig, "subagents">, path: WorkerPathName, provider: "claude" | "codex"): boolean {
  return provider === "claude" && PLANNER_PATHS.has(path) && cfg.subagents?.searcher?.enabled === true;
}

/** Plan P2 2.3 (v2 M.2): the cheap read-only `searcher` helper, when `subagents.searcher.enabled`. Its tools never include
 *  a write, shell, helper or index-changing tool (the consult deny list), whatever the config says. */
function searcherAgent(cfg: WorkerProfileConfig): Record<string, NonNullable<RunDeps["agents"]>[string]> {
  const s = cfg.subagents?.searcher;
  if (!s?.enabled) return {};
  const model = (pinnedModel(cfg.models, s.model) ?? s.model).replace(/\[1m\]$/i, "");
  return {
    searcher: {
      description: SEARCHER_DESCRIPTION, prompt: searcherPrompt({ noSkills: s.noSkills }), model, effort: s.effort, omitClaudeMd: true,
      autoCompactWindow: s.autoCompactWindow, tools: s.tools.filter((t) => !CONSULT_DISALLOWED_TOOLS.includes(t) && !(s.noSkills && t === "Skill")),
      // Plan P2 2.4: no Skill tool, even if a future default lists it.
      ...(s.noSkills ? { disallowedTools: ["Skill"] } : {}),
    },
  };
}

/** What the lead reads to decide when to use the searcher. */
const SEARCHER_DESCRIPTION =
  "Cheap, fast, read-only search on a small model: give it one question and the paths; it returns `path:line` items. Use it for every broad search, in place of Explore or a fork.";

/** What the main worker reads to decide when to hand a build step to the implementer (ADR-0083). */
const IMPLEMENTER_DESCRIPTION =
  "Builds ONE small, self-contained step on a cheaper model: the code and its tests for a brief that names the files, the change and the tests to make pass. Use it for every implementation step; you plan, verify and commit.";

/** Quick work avoids paying for a mandatory helper while retaining one for a separate bounded step. */
const QUICK_IMPLEMENTER_DESCRIPTION =
  "Optional helper for ONE small, self-contained build step: the code and its tests for a brief that names the files, the change and the tests to make pass. Quick orders may implement and verify inline; use this helper only for a separately bounded step. You review its diff and tests, and commit.";

/** What the main worker reads to decide when to hand off to the planner. */
const PLANNER_DESCRIPTION =
  "Design, spec, plan and review on the strongest model at the highest effort. Use it for the DESIGN phase (spec and plan) and for the final review of the change.";
