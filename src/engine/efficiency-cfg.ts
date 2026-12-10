// Config readers for WCCA W4 (efficiency, ADR-0090, spec §14): `spend`, `briefs`, `context`, `transcripts`,
// `subagents`, `docsAudit`, `replay` and the three new worker-profile fields. Pure, key by key: a value of the right
// type and range is kept, anything else is its default, so one bad key never turns a guard off and a bad switch
// never turns a feature on. Switches default off; a cap defaults to 0 (no limit) unless spec §2.2 keeps it.
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { MAX_COUNT, nonNegCount } from "./limits";

type Raw = Record<string, unknown>;

const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
/** A whole number at least 1, else the default (0 would turn a period or a threshold into nonsense). */
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_COUNT) : d);
const str = (v: unknown, d: string): string => (typeof v === "string" && v.trim() !== "" ? v : d);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);

// ---- spend ----------------------------------------------------------------------------------------------------
export const WINDOW_GUARD_MODES = ["off", "observe", "enforce"] as const;
export type WindowGuardMode = (typeof WINDOW_GUARD_MODES)[number];

export interface SpendCfg {
  /** Retention of journal rows; 0 = keep. */
  keepDays: number;
  rateLimitSampleEveryMs: number;
  windowGuard: WindowGuardMode;
  /** The span in days of the cache figures and the guard count in `/usage` and the console (default: the 7-day limit window). */
  viewDays: number;
  /** Booking failures in a row after which the meter holds background work (fail closed) and reports. */
  sinkFailureHold: number;
  /** The weekly pace rule (ADR-0113 §7): holds background work while a window in `usage.pace.windows` is over pace. */
  paceGuard: WindowGuardMode;
  /** The share above the elapsed part of a window that is still on pace (0 to 1). */
  paceSlack: number;
}

export const SPEND_DEFAULTS: Readonly<SpendCfg> = {
  keepDays: 0, rateLimitSampleEveryMs: 900_000, windowGuard: "off", viewDays: 7, sinkFailureHold: 5, paceGuard: "off", paceSlack: 0.05,
};

export function readSpendCfg(raw: unknown): SpendCfg {
  const r = obj(raw);
  return {
    keepDays: nonNegCount(r.keepDays, SPEND_DEFAULTS.keepDays),
    rateLimitSampleEveryMs: posInt(r.rateLimitSampleEveryMs, SPEND_DEFAULTS.rateLimitSampleEveryMs),
    windowGuard: oneOf(r.windowGuard, WINDOW_GUARD_MODES, SPEND_DEFAULTS.windowGuard),
    viewDays: posInt(r.viewDays, SPEND_DEFAULTS.viewDays),
    sinkFailureHold: posInt(r.sinkFailureHold, SPEND_DEFAULTS.sinkFailureHold),
    paceGuard: oneOf(r.paceGuard, WINDOW_GUARD_MODES, SPEND_DEFAULTS.paceGuard),
    paceSlack: typeof r.paceSlack === "number" && Number.isFinite(r.paceSlack) && r.paceSlack >= 0 && r.paceSlack <= 1 ? r.paceSlack : SPEND_DEFAULTS.paceSlack,
  };
}

// ---- briefs ---------------------------------------------------------------------------------------------------
export const BRIEF_CARRIERS = ["brief", "system"] as const;
export type BriefCarrier = (typeof BRIEF_CARRIERS)[number];

/** Plan P2 2.1: `poll` = today's one waiting sentence for both SDKs; `per-provider` = the shared block holds none and
 *  each SDK gets its own line (Claude ends the turn and is woken, Codex keeps the bounded poll). */
export const WAIT_RULES = ["poll", "per-provider"] as const;
export type WaitRule = (typeof WAIT_RULES)[number];

/** ADR-0126 C: `full` = today's rules text; `lean` = the goal-first text (Claude own-work dispatch and loop briefs only). */
export const RULES_MODES = ["full", "lean"] as const;
export type RulesMode = (typeof RULES_MODES)[number];

export interface BriefsCfg {
  carrier: BriefCarrier;
  /** Used with `carrier: "system"` only. */
  excludeDynamicSections: boolean;
  /** Optional so a caller may pass the carrier alone (absent = `"poll"`); `readBriefsCfg` always fills it. */
  waitRule?: WaitRule;
  /** With `waitRule: "per-provider"`, a Claude worker gets a hint on every Nth `sleep` poll in a row; 0 = never. */
  sleepPollHintAfter?: number;
  /** ADR-0126 C. Optional so a caller may omit it (absent = `"full"`); `readBriefsCfg` always fills it. */
  rules?: RulesMode;
  /** ADR-0126 D. `false` drops the "one final planner review" clause from the big head. Absent = true. */
  finalReview?: boolean;
}

/** Plan P2 2.1: the default hint threshold (used only with `waitRule: "per-provider"`). */
const SLEEP_POLL_HINT_AFTER = 3;
export const BRIEFS_DEFAULTS: Readonly<BriefsCfg> = { carrier: "brief", excludeDynamicSections: true, waitRule: "poll", sleepPollHintAfter: SLEEP_POLL_HINT_AFTER, rules: "full", finalReview: true };

export function readBriefsCfg(raw: unknown): BriefsCfg {
  const r = obj(raw);
  return {
    carrier: oneOf(r.carrier, BRIEF_CARRIERS, BRIEFS_DEFAULTS.carrier),
    excludeDynamicSections: bool(r.excludeDynamicSections, BRIEFS_DEFAULTS.excludeDynamicSections),
    waitRule: oneOf(r.waitRule, WAIT_RULES, "poll"),
    sleepPollHintAfter: nonNegCount(r.sleepPollHintAfter, SLEEP_POLL_HINT_AFTER),
    rules: oneOf(r.rules, RULES_MODES, "full"),
    finalReview: bool(r.finalReview, true),
  };
}

// ---- context --------------------------------------------------------------------------------------------------
export interface ContextCfg {
  live: boolean;
  compactFacts: boolean;
}

export const CONTEXT_DEFAULTS: Readonly<ContextCfg> = { live: false, compactFacts: false };

export function readContextCfg(raw: unknown): ContextCfg {
  const r = obj(raw);
  return { live: bool(r.live, CONTEXT_DEFAULTS.live), compactFacts: bool(r.compactFacts, CONTEXT_DEFAULTS.compactFacts) };
}

// ---- transcripts ----------------------------------------------------------------------------------------------
export interface TranscriptArchiveCfg {
  enabled: boolean;
  /** Absolute: a relative value is resolved against the engine folder. */
  dir: string;
  /** Kept limit (protects the disk); 0 = keep forever. */
  keepDays: number;
}

export interface TranscriptsCfg {
  archive: TranscriptArchiveCfg;
  /** True only together with `archive.enabled`. */
  localGc: boolean;
  factsDirtySample: number;
  /** 0 = no cap. */
  factsMaxChars: number;
}

export const TRANSCRIPTS_DEFAULTS = {
  archiveDir: "data/transcripts", archiveKeepDays: 30, factsDirtySample: 10, factsMaxChars: 1500,
} as const;

/** `refused` is set when `localGc: true` was read without the archive; the caller records it as one config event. */
export function readTranscriptsCfg(raw: unknown, neoDir: string): { cfg: TranscriptsCfg; refused?: string } {
  const r = obj(raw);
  const a = obj(r.archive);
  const dir = str(a.dir, TRANSCRIPTS_DEFAULTS.archiveDir);
  const enabled = bool(a.enabled, false);
  const wantsGc = r.localGc === true;
  const cfg: TranscriptsCfg = {
    archive: { enabled, dir: isAbsolute(dir) ? dir : resolve(neoDir, dir), keepDays: nonNegCount(a.keepDays, TRANSCRIPTS_DEFAULTS.archiveKeepDays) },
    localGc: wantsGc && enabled,
    factsDirtySample: posInt(r.factsDirtySample, TRANSCRIPTS_DEFAULTS.factsDirtySample),
    factsMaxChars: nonNegCount(r.factsMaxChars, TRANSCRIPTS_DEFAULTS.factsMaxChars),
  };
  return wantsGc && !enabled
    ? { cfg, refused: "transcripts.localGc is read as false: it needs transcripts.archive.enabled (a trimmed transcript must be archived first)" }
    : { cfg };
}

// ---- subagents ------------------------------------------------------------------------------------------------
export const SUBAGENT_NAMES = ["planner", "implementer", "backend", "frontend"] as const;
export type SubagentName = (typeof SUBAGENT_NAMES)[number];

export interface SubagentCaps {
  /** 0 = none. */
  maxTurns: number;
  /** 0 = none. */
  autoCompactWindow: number;
  /** Plan P2 2.6: the helper may not start helpers of its own (no `Agent`/`Task`). Present only when true. */
  denyAgent?: boolean;
  /** Plan P2 2.4: the helper has no `Skill` tool (its few rules ride in its prompt). Implementer only; present only when true. */
  noSkills?: boolean;
}

/** Plan P2 2.3 (v2 M.2): the cheap read-only `searcher` helper the lead uses in place of `Explore`. */
export interface SearcherCfg {
  enabled: boolean;
  /** A model id or tier word (expanded through `models.aliases`). */
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  /** Its compact window (Haiku costs more above 100k). */
  autoCompactWindow: number;
  /** Its tool allowlist. Write, shell, helper and index-changing tools are always dropped. */
  tools: string[];
  /** Plan P2 2.4: no `Skill` tool; its prompt says so. Present only when true. */
  noSkills?: boolean;
}

export const SEARCHER_DEFAULTS: Readonly<SearcherCfg> = Object.freeze({
  enabled: false,
  model: "claude-haiku-5-5",
  effort: "low",
  autoCompactWindow: 100000,
  tools: [
    "Read", "Grep", "Glob",
    "mcp__codebase-memory__search_graph", "mcp__codebase-memory__search_code", "mcp__codebase-memory__query_graph",
    "mcp__codebase-memory__get_code_snippet", "mcp__codebase-memory__trace_path", "mcp__codebase-memory__get_architecture",
    "mcp__codebase-memory__get_graph_schema", "mcp__codebase-memory__index_status", "mcp__codebase-memory__detect_changes",
  ],
}) as Readonly<SearcherCfg>;

const SEARCHER_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The four helpers' caps, plus (plan P2 2.3) the searcher and the fork refusal. `loadConfig` always fills both;
 *  they are optional so a caller may pass the caps alone. */
export type SubagentsCfg = Record<SubagentName, SubagentCaps> & {
  searcher?: SearcherCfg;
  /** Refuse an `Agent` call with `subagent_type: "fork"` on every worker path (governor rule). */
  denyForks?: boolean;
};

function readSearcherCfg(raw: unknown): SearcherCfg {
  const r = obj(raw);
  const tools = Array.isArray(r.tools) ? r.tools.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim()) : [];
  return {
    enabled: bool(r.enabled, SEARCHER_DEFAULTS.enabled),
    model: str(r.model, SEARCHER_DEFAULTS.model).trim(),
    effort: oneOf(r.effort, SEARCHER_EFFORTS, SEARCHER_DEFAULTS.effort),
    autoCompactWindow: posInt(r.autoCompactWindow, SEARCHER_DEFAULTS.autoCompactWindow),
    tools: tools.length > 0 ? [...new Set(tools)] : [...SEARCHER_DEFAULTS.tools],
    ...(r.noSkills === true ? { noSkills: true } : {}),
  };
}

export function readSubagentsCfg(raw: unknown): SubagentsCfg {
  const r = obj(raw);
  // Plan P2 2.4: `noSkills` is read for the implementer only; the planner keeps its skills.
  const one = (v: unknown, skillsKnob = false): SubagentCaps => {
    const o = obj(v);
    return {
      maxTurns: nonNegCount(o.maxTurns, 0), autoCompactWindow: nonNegCount(o.autoCompactWindow, 0), ...(o.denyAgent === true ? { denyAgent: true } : {}),
      ...(skillsKnob && o.noSkills === true ? { noSkills: true } : {}),
    };
  };
  return {
    planner: one(r.planner), implementer: one(r.implementer, true), backend: one(r.backend), frontend: one(r.frontend),
    searcher: readSearcherCfg(r.searcher), denyForks: bool(r.denyForks, false),
  };
}

// ---- docsAudit ------------------------------------------------------------------------------------------------
export interface DocsAuditCfg {
  claudeMdMaxLines: number;
  adrDir: string;
  rulesDir: string;
  checkLinks: boolean;
  lookbackHours: number;
  /** 0 = none. */
  maxFiles: number;
  /** Kept engine guard; 0 = none. */
  maxFileBytes: number;
}

export const DOCS_AUDIT_DEFAULTS: Readonly<DocsAuditCfg> = {
  claudeMdMaxLines: 200, adrDir: "docs/adr", rulesDir: ".claude/rules",
  checkLinks: true, lookbackHours: 24, maxFiles: 0, maxFileBytes: 1_048_576,
};

export function readDocsAuditCfg(raw: unknown): DocsAuditCfg {
  const r = obj(raw);
  const d = DOCS_AUDIT_DEFAULTS;
  return {
    claudeMdMaxLines: posInt(r.claudeMdMaxLines, d.claudeMdMaxLines),
    adrDir: str(r.adrDir, d.adrDir),
    rulesDir: str(r.rulesDir, d.rulesDir),
    checkLinks: bool(r.checkLinks, d.checkLinks),
    lookbackHours: posInt(r.lookbackHours, d.lookbackHours),
    maxFiles: nonNegCount(r.maxFiles, d.maxFiles),
    maxFileBytes: nonNegCount(r.maxFileBytes, d.maxFileBytes),
  };
}

// ---- replay ---------------------------------------------------------------------------------------------------
export const GOLDEN_PACE_SOURCES = ["pace", "guard"] as const;
export type GoldenPaceSource = (typeof GOLDEN_PACE_SOURCES)[number];

/** Defaults of `replay.golden.symbolPatterns` (group 1 = the name): Bun, TS and ESM missing-export and missing-module texts. */
export const GOLDEN_SYMBOL_PATTERN_DEFAULTS: readonly string[] = [
  "Export named '(\\w+)' not found",
  "SyntaxError: .*?export named '(\\w+)'",
  "Module '\"[^\"]*\"' has no exported member '(\\w+)'",
  "Cannot find module '([^']+)'",
  "Could not resolve:? \"?([^\"\\s]+)\"?",
];

export interface GoldenCfg {
  /** Golden runs may start (with `replay.enabled`). */
  enabled: boolean;
  cohort: string;
  /** The loop trigger. */
  cron: string;
  runsPerEntry: number;
  entriesPerNight: number;
  /** Token caps from the spend journal; 0 = no golden run. */
  nightTokens: number;
  weekTokens: number;
  paceSource: GoldenPaceSource;
  proofRuns: number;
  maxOverlayFiles: number;
  maxDiffLines: number;
  projectChecks: boolean;
  allowUnnamedSymbols: boolean;
  /** Compiled; group 1 = the name. A string that is not a valid regex is dropped. */
  symbolPatterns: RegExp[];
  /** The loop's candidate name (a key of `replay.candidates`); unset = none. */
  candidate?: string;
}

function readSymbolPatterns(v: unknown): RegExp[] {
  const src = Array.isArray(v) ? v : GOLDEN_SYMBOL_PATTERN_DEFAULTS;
  const out: RegExp[] = [];
  for (const p of src) {
    if (typeof p !== "string" || p === "") continue;
    try { out.push(new RegExp(p)); } catch { /* a bad regex is dropped */ }
  }
  return out;
}

export function readGoldenCfg(raw: unknown): GoldenCfg {
  const r = obj(raw);
  const g: GoldenCfg = {
    enabled: bool(r.enabled, false),
    cohort: str(r.cohort, "golden-v1"),
    cron: str(r.cron, "15 2 * * *"),
    runsPerEntry: posInt(r.runsPerEntry, 3),
    entriesPerNight: posInt(r.entriesPerNight, 4),
    nightTokens: nonNegCount(r.nightTokens, 0),
    weekTokens: nonNegCount(r.weekTokens, 0),
    paceSource: oneOf(r.paceSource, GOLDEN_PACE_SOURCES, "pace"),
    proofRuns: posInt(r.proofRuns, 2),
    maxOverlayFiles: posInt(r.maxOverlayFiles, 10),
    maxDiffLines: posInt(r.maxDiffLines, 2000),
    projectChecks: bool(r.projectChecks, true),
    allowUnnamedSymbols: bool(r.allowUnnamedSymbols, false),
    symbolPatterns: readSymbolPatterns(r.symbolPatterns),
  };
  if (typeof r.candidate === "string" && r.candidate.trim() !== "") g.candidate = r.candidate;
  return g;
}

/** `replay.claudeCode` (ADR-0116): the plain Claude Code baseline harness. It runs only when a golden batch names the
 *  reserved candidate `claude-code`; nothing here turns it on by itself. */
export interface ClaudeCodeCfg {
  /** The `claude` CLI: a name on PATH or an absolute path. */
  cli: string;
  /** The wall-clock bound of one run; the CLI's process group is killed after it. */
  timeoutMinutes: number;
  /** Paths the run's shell may never read, besides the fence; a leading `~/` is the home folder. */
  denyRead: string[];
  /** Network hosts the run's shell may reach; empty = none. */
  allowedDomains: string[];
}
export const CLAUDE_CODE_DENY_READ_DEFAULTS: readonly string[] = ["~/.ssh", "~/.claude", "~/.config", "~/.aws", "~/.docker", "~/.gnupg", "~/.netrc", "~/.git-credentials"];

const strs = (v: unknown, d: readonly string[]): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [...d];

export function readClaudeCodeCfg(raw: unknown): ClaudeCodeCfg {
  const r = obj(raw);
  return {
    cli: str(r.cli, "claude"),
    timeoutMinutes: posInt(r.timeoutMinutes, 60),
    denyRead: strs(r.denyRead, CLAUDE_CODE_DENY_READ_DEFAULTS),
    allowedDomains: strs(r.allowedDomains, []),
  };
}

/** The reserved candidate name of the Hermes Agent race harness (ADR-0123). Declared here, not in hermes-harness.ts,
 *  so the light golden loop can name it without importing the harness. */
export const HERMES_HARNESS = "hermes";

/** `replay.hermes` (ADR-0123): the optional third race harness, Hermes Agent in a container, on the operator's API
 *  credits only. Off by default; it runs only in the weekly `hermes-race` loop or a batch that names `hermes`. */
export interface HermesCfg {
  enabled: boolean;
  /** The Docker CLI: a name on PATH or an absolute path. */
  docker: string;
  /** The local race image (built from tools/replay/hermes/Dockerfile, base pinned by digest); never pulled. */
  image: string;
  /** The weekly race cadence (the `hermes-race` loop). */
  cron: string;
  /** Tokens Hermes runs may spend in 7 days (summed from their replay runs); 0 = every run is refused. */
  weekTokens: number;
  /** The wall-clock bound of one run; the containers are removed after it. */
  timeoutMinutes: number;
  /** A model alias Neo's profile uses (`sonnet`, `opus`) → the full model id the API takes. No defaults. */
  models: Record<string, string>;
  /** The Hermes toolsets the agent gets (`hermes chat -t`); web, browser and the chat-app tools stay off. */
  toolsets: string[];
  /** `host:port` the egress proxy tunnels to; nothing else is reachable. */
  egressAllow: string[];
  memoryMb: number;
  pids: number;
  cpus: number;
  /** `--max-turns`; 0 = Hermes's own default. */
  maxTurns: number;
}

export const HERMES_DEFAULTS: Readonly<Omit<HermesCfg, "models" | "toolsets" | "egressAllow">> & { toolsets: readonly string[]; egressAllow: readonly string[] } = {
  enabled: false, docker: "docker", image: "neo-hermes-race:v0.23.2", cron: "45 3 * * 0", weekTokens: 0, timeoutMinutes: 60,
  toolsets: ["terminal", "file", "code_execution", "todo", "delegation"], egressAllow: ["api.anthropic.com:443"],
  memoryMb: 4096, pids: 512, cpus: 2, maxTurns: 0,
};

const TOOLSET = /^[a-z][a-z0-9_]*$/;
const HOST_PORT = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[0-9]{1,5}$/;

export function readHermesCfg(raw: unknown): HermesCfg {
  const r = obj(raw);
  const models: Record<string, string> = {};
  for (const [alias, id] of Object.entries(obj(r.models))) {
    if (typeof id === "string" && /^[A-Za-z0-9._:-]+$/.test(id.trim())) models[alias] = id.trim();
  }
  const toolsets = Array.isArray(r.toolsets) ? r.toolsets.filter((t): t is string => typeof t === "string" && TOOLSET.test(t)) : [...HERMES_DEFAULTS.toolsets];
  const egress = Array.isArray(r.egressAllow) ? r.egressAllow.filter((h): h is string => typeof h === "string" && HOST_PORT.test(h.toLowerCase())).map((h) => h.toLowerCase()) : [...HERMES_DEFAULTS.egressAllow];
  return {
    enabled: bool(r.enabled, HERMES_DEFAULTS.enabled),
    docker: str(r.docker, HERMES_DEFAULTS.docker),
    image: str(r.image, HERMES_DEFAULTS.image),
    cron: str(r.cron, HERMES_DEFAULTS.cron),
    weekTokens: nonNegCount(r.weekTokens, HERMES_DEFAULTS.weekTokens),
    timeoutMinutes: posInt(r.timeoutMinutes, HERMES_DEFAULTS.timeoutMinutes),
    models,
    toolsets: toolsets.length ? [...new Set(toolsets)] : [...HERMES_DEFAULTS.toolsets],
    egressAllow: egress.length ? [...new Set(egress)] : [...HERMES_DEFAULTS.egressAllow],
    memoryMb: posInt(r.memoryMb, HERMES_DEFAULTS.memoryMb),
    pids: posInt(r.pids, HERMES_DEFAULTS.pids),
    cpus: posInt(r.cpus, HERMES_DEFAULTS.cpus),
    maxTurns: nonNegCount(r.maxTurns, HERMES_DEFAULTS.maxTurns),
  };
}

export interface ReplayCfg {
  enabled: boolean;
  /** Absolute. */
  worktreeRoot: string;
  golden: GoldenCfg;
  /** Named patches over the harness hash sections (ADR-0114 §10); checked by `applyCandidate`. */
  candidates: Record<string, Record<string, unknown>>;
  /** The plain Claude Code baseline (ADR-0116). */
  claudeCode: ClaudeCodeCfg;
  /** The Hermes Agent race harness (ADR-0123). */
  hermes: HermesCfg;
}

export function readReplayCfg(raw: unknown): ReplayCfg {
  const r = obj(raw);
  const candidates: Record<string, Record<string, unknown>> = {};
  for (const [name, patch] of Object.entries(obj(r.candidates))) {
    if (patch && typeof patch === "object" && !Array.isArray(patch)) candidates[name] = patch as Raw;
  }
  return {
    enabled: bool(r.enabled, false),
    // Read time: the process TMPDIR now, not at module load.
    worktreeRoot: typeof r.worktreeRoot === "string" && isAbsolute(r.worktreeRoot) ? r.worktreeRoot : join(tmpdir(), "neo-replay"),
    golden: readGoldenCfg(r.golden),
    candidates,
    claudeCode: readClaudeCodeCfg(r.claudeCode),
    hermes: readHermesCfg(r.hermes),
  };
}

// ---- changeGate -----------------------------------------------------------------------------------------------
export const CHANGE_GATE_MODES = ["auto", "warn", "off"] as const;
export type ChangeGateMode = (typeof CHANGE_GATE_MODES)[number];

/** `auto` = warn until a baseline exists, then block; `warn`; `off`. A bad value is `auto`. */
export function readChangeGateCfg(raw: unknown): { mode: ChangeGateMode } {
  return { mode: oneOf(obj(raw).mode, CHANGE_GATE_MODES, "auto") };
}

// ---- workers.<path> additions ---------------------------------------------------------------------------------
export const SUBAGENT_CACHE_TTLS = ["5m", "1h"] as const;
export type SubagentCacheTtl = (typeof SUBAGENT_CACHE_TTLS)[number];

export interface WorkerEfficiency {
  subagentCacheTtl?: SubagentCacheTtl;
  /** Kept limit (guards the 5-hour window); 0 = no limit, unset = the CLI's own cap. */
  maxConcurrentSubagents?: number;
  /** A whole number >= 1; unset = none. */
  taskBudgetTokens?: number;
  /** Plan P2 2.7: tool names this path's Claude workers never get (SDK `disallowedTools`); unset = none. */
  denyTools?: string[];
}

/** The new worker-profile fields, validated; an invalid or absent field is left out (unset). */
export function readWorkerEfficiency(raw: unknown): WorkerEfficiency {
  const r = obj(raw);
  const out: WorkerEfficiency = {};
  if (SUBAGENT_CACHE_TTLS.includes(r.subagentCacheTtl as SubagentCacheTtl)) out.subagentCacheTtl = r.subagentCacheTtl as SubagentCacheTtl;
  if (typeof r.maxConcurrentSubagents === "number" && Number.isInteger(r.maxConcurrentSubagents) && r.maxConcurrentSubagents >= 0) out.maxConcurrentSubagents = Math.min(r.maxConcurrentSubagents, MAX_COUNT);
  if (typeof r.taskBudgetTokens === "number" && Number.isInteger(r.taskBudgetTokens) && r.taskBudgetTokens >= 1) out.taskBudgetTokens = Math.min(r.taskBudgetTokens, MAX_COUNT);
  if (Array.isArray(r.denyTools)) {
    const names = [...new Set(r.denyTools.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim()))];
    if (names.length > 0) out.denyTools = names;
  }
  return out;
}
