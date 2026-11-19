// Config `autoMemory` and `corrections` (WCCA W7, ADR-0100, spec §15). Like `readHistoryCfg`: pure, key by key —
// a value of the right type and range is kept, anything else is its default, so one bad key never turns a guard
// off. A limit that stops work defaults to 0 ("no limit") unless it protects safety or the subscription.
// `retiredMemoryKeys` lists what a config.json still sets under the retired `memory` section (Neo memory
// Phase 2, ADR-0100): the engine ignores them and the boot alert names them.
import { isValidCron } from "./trigger";

type Raw = Record<string, unknown>;

export interface AutoMemoryTidyCfg {
  /** A schedule for the `memory-tidy` loop; "" = only `/memory tidy` and the item's tap. */
  cron: string;
  /** Note types a tidy may never remove or rewrite. */
  keepTypes: string[];
  /** 0 = no limit. */
  maxNoteChanges: number;
  /** Subscription guard. */
  maxTokens: number;
  proposalDir: string;
  /** Retention of proposal folders. */
  keepDays: number;
}

export interface AutoMemoryCfg {
  /** The CLI loads this many lines of `MEMORY.md`; a line past it is not loaded. */
  indexMaxLines: number;
  /** ... and this many bytes. */
  indexMaxBytes: number;
  /** `near` when lines or bytes reach this share of their limit. */
  nearRatio: number;
  health: boolean;
  /** Display only. */
  showChars: number;
  trashDir: string;
  correctionsHeading: string;
  tidy: AutoMemoryTidyCfg;
}

export const NOTE_TYPES = ["user", "feedback", "project", "reference"] as const;

export const AUTO_MEMORY_DEFAULTS: Readonly<AutoMemoryCfg> = {
  indexMaxLines: 200, indexMaxBytes: 25_000, nearRatio: 0.9, health: true, showChars: 2000,
  trashDir: "data/memory-trash", correctionsHeading: "Operator corrections",
  tidy: { cron: "", keepTypes: ["feedback", "user"], maxNoteChanges: 0, maxTokens: 300_000, proposalDir: "data/proposals", keepDays: 90 },
};

/** The effective auto-memory settings: config over the defaults (one resolver for `/memory`, the console and the panel). */
export const autoMemoryCfgOf = (cfg: { autoMemory?: Partial<AutoMemoryCfg> } | undefined): AutoMemoryCfg =>
  cfg?.autoMemory ? { ...AUTO_MEMORY_DEFAULTS, ...cfg.autoMemory } : { ...AUTO_MEMORY_DEFAULTS };

export const RULE_PROPOSAL_KINDS = ["rule_line", "check", "policy_rule"] as const;
export type RuleProposalKind = (typeof RULE_PROPOSAL_KINDS)[number];

export interface CorrectionsCfg {
  record: boolean;
  /** 0 = off. */
  followUpWindowMs: number;
  minRepeats: number;
  lookbackDays: number;
  rejectCooldownDays: number;
  /** 0 = no limit. */
  maxProposalsPerRun: number;
  textMaxChars: number;
  ruleMaxChars: number;
  kinds: RuleProposalKind[];
  verifyChecks: boolean;
  review: { cron: string; maxTokens: number };
  /** Plan v2 L.3: a proposal's evidence must come from at least this many separate orders (rows with no order do not
   *  count once it is above 1). 1 = today's check (only `minRepeats` rows). */
  minOrders: number;
  /** Plan v2 L.3: an applied proposal stays live only when the golden set of its project does not get worse. */
  goldenCheck: boolean;
  /** Days a golden check waits for runs on both sides; after it the proposal is recorded as unproven and kept. */
  probationDays: number;
}

export const CORRECTIONS_DEFAULTS: Readonly<CorrectionsCfg> = {
  record: true, followUpWindowMs: 0, minRepeats: 2, lookbackDays: 30, rejectCooldownDays: 30, maxProposalsPerRun: 0,
  textMaxChars: 600, ruleMaxChars: 600, kinds: [...RULE_PROPOSAL_KINDS], verifyChecks: true,
  review: { cron: "0 9 * * 1", maxTokens: 200_000 }, minOrders: 1, goldenCheck: false, probationDays: 14,
};

const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
/** A whole number at least `min`. */
const int = (v: unknown, d: number, min = 1): number => (typeof v === "number" && Number.isInteger(v) && v >= min ? v : d);
const ratio = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1 ? v : d);
const text = (v: unknown, d: string): string => (typeof v === "string" && v.trim() ? v.trim() : d);
/** A folder under the engine's own tree: relative, no `..`, no NUL. */
const relDir = (v: unknown, d: string): string => {
  if (typeof v !== "string") return d;
  const t = v.trim();
  return t && !t.startsWith("/") && !t.split("/").includes("..") && !t.includes("\0") ? t : d;
};
const cron = (v: unknown, d: string): string => (typeof v === "string" && (v.trim() === "" ? d === "" : isValidCron(v.trim())) ? v.trim() : d);
/** A path that names an instruction file or the `.claude` tree (case-insensitive). */
const instructionPath = (p: string): boolean => {
  const parts = p.trim().toLowerCase().split("/");
  return parts.includes(".claude") || ["claude.md", "claude.local.md", "agents.md"].includes(parts.at(-1) ?? "");
};
/** A non-empty list whose every entry is in `allowed` (duplicates dropped); else the default. */
function listOf<T extends string>(v: unknown, allowed: readonly T[], d: readonly T[]): T[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && (allowed as readonly string[]).includes(x))) return [...d];
  return [...new Set(v as T[])];
}

export function readAutoMemoryCfg(raw: unknown): AutoMemoryCfg {
  const r = obj(raw);
  const t = obj(r.tidy);
  const d = AUTO_MEMORY_DEFAULTS;
  return {
    indexMaxLines: int(r.indexMaxLines, d.indexMaxLines),
    indexMaxBytes: int(r.indexMaxBytes, d.indexMaxBytes),
    nearRatio: ratio(r.nearRatio, d.nearRatio),
    health: bool(r.health, d.health),
    showChars: int(r.showChars, d.showChars),
    trashDir: relDir(r.trashDir, d.trashDir),
    correctionsHeading: text(r.correctionsHeading, d.correctionsHeading),
    tidy: {
      cron: cron(t.cron, d.tidy.cron),
      keepTypes: listOf(t.keepTypes, NOTE_TYPES, d.tidy.keepTypes as typeof NOTE_TYPES[number][]),
      maxNoteChanges: int(t.maxNoteChanges, d.tidy.maxNoteChanges, 0),
      maxTokens: int(t.maxTokens, d.tidy.maxTokens),
      proposalDir: relDir(t.proposalDir, d.tidy.proposalDir),
      keepDays: int(t.keepDays, d.tidy.keepDays),
    },
  };
}

export function readCorrectionsCfg(raw: unknown): CorrectionsCfg {
  const r = obj(raw);
  const rv = obj(r.review);
  const d = CORRECTIONS_DEFAULTS;
  return {
    record: bool(r.record, d.record),
    followUpWindowMs: int(r.followUpWindowMs, d.followUpWindowMs, 0),
    minRepeats: int(r.minRepeats, d.minRepeats),
    lookbackDays: int(r.lookbackDays, d.lookbackDays),
    rejectCooldownDays: int(r.rejectCooldownDays, d.rejectCooldownDays),
    maxProposalsPerRun: int(r.maxProposalsPerRun, d.maxProposalsPerRun, 0),
    textMaxChars: int(r.textMaxChars, d.textMaxChars),
    ruleMaxChars: int(r.ruleMaxChars, d.ruleMaxChars),
    kinds: listOf(r.kinds, RULE_PROPOSAL_KINDS, d.kinds),
    verifyChecks: bool(r.verifyChecks, d.verifyChecks),
    review: { cron: cron(rv.cron, d.review.cron), maxTokens: int(rv.maxTokens, d.review.maxTokens) },
    minOrders: int(r.minOrders, d.minOrders),
    goldenCheck: bool(r.goldenCheck, d.goldenCheck),
    probationDays: int(r.probationDays, d.probationDays),
  };
}

/** The `memory.*` keys a config.json still sets (ADR-0100): `memory.<key>` for each key of the section, or
 *  `memory` when the section is not an object. None when the section is absent (`undefined` or `null`). */
export function retiredMemoryKeys(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) return ["memory"];
  return Object.keys(raw as Raw).map((k) => `memory.${k}`);
}

/** The one boot alert for a config.json that still sets `memory.*` (ADR-0100 §9.1); none when no key is set. */
export function retiredMemoryAlert(keys: string[]): string | undefined {
  if (keys.length === 0) return undefined;
  return `\`memory.*\` is retired (ADR-0100): auto-memory is the project memory; this setting does nothing. Remove it. Keys: ${keys.join(", ")}.`;
}

// ------------------------------------------------------------------------------------------------- learn (plan v2 L)

/** Config `learn.skills` (plan v2 L.1, L.2; ADR-0119): skill drafts from real wins and the golden gate for them. */
export interface LearnSkillsCfg {
  /** L.1: draft a skill after a verified order. Off by default: no draft, no model run. */
  propose: boolean;
  /** A todo qualifies only when its orders booked MORE model API calls than this (the spend journal's `api_calls`). */
  minApiCalls: number;
  /** How far back the tick looks for verified orders. */
  lookbackHours: number;
  /** The drafter model (an alias or id; `models` pins aliases). */
  model: string;
  /** The most characters of the order summary the drafter sees. */
  summaryChars: number;
  /** A draft over this many characters is refused. */
  draftMaxChars: number;
  /** The most drafts one tick writes; 0 = no limit. */
  maxPerTick: number;
  /** Where a draft is written, relative to the project folder (no `..`). */
  dir: string;
  /** L.2: the golden gate. `off` = drafts stay drafts; `observe` = it records what it would do and starts no batch;
   *  `on` = it runs the batches and promotes or deletes. */
  gate: "off" | "observe" | "on";
  /** A trial batch for a draft is not started again within this many hours (a batch that grades nothing). */
  batchRetryHours: number;
  /** The most trial batches per draft; past it with no result the draft ends `unproven` (kept, never promoted). */
  maxBatches: number;
  /** Where a won one-project skill goes live, relative to the project folder (kept out of git by the local exclude). */
  liveDir: string;
}

/** Config `learn.operatorModel` (plan v2 L.4): the operator's stated preferences, one line each with source and date. */
export interface OperatorModelCfg {
  /** The profile file, relative to the engine folder (no `..`); "" = off: no file, today's prompts byte for byte. */
  file: string;
  /** The most lines and bytes loaded into a prompt. */
  maxLines: number;
  maxBytes: number;
  /** The check runs at most once in this many days. */
  checkEveryDays: number;
  /** A line older than this many days is dropped by the check; 0 = no age limit (only the facts decide). */
  staleDays: number;
  /** Instruction files whose dated operator lines (`(operator, YYYY-MM-DD)`) feed the profile; read only, never
   *  written. `~/` is the operator's home; a relative path is under the engine folder. */
  instructionFiles: string[];
}

/** Config `learn.traceReview` (plan v2 L.6): the weekly review of failed, slow and costly orders. */
export interface TraceReviewCfg {
  /** Off by default: no review, no model run. */
  enabled: boolean;
  /** At most one review in this many days (it also waits for the pace signal). */
  everyDays: number;
  /** The window the script reads. */
  lookbackDays: number;
  /** An order slower than this many minutes, or over this many tokens, is in the slow or the costly group. */
  slowMinutes: number;
  costlyTokens: number;
  /** The most rows per group the review sees. */
  maxRows: number;
  /** The most patterns filed per review. */
  maxPatterns: number;
  orderMaxChars: number;
  /** The review model (an alias or id; `models` pins aliases). */
  model: string;
}

export interface LearnCfg { skills: LearnSkillsCfg; operatorModel: OperatorModelCfg; traceReview: TraceReviewCfg }

export const LEARN_DEFAULTS: Readonly<LearnCfg> = {
  skills: {
    propose: false, minApiCalls: 40, lookbackHours: 24, model: "sonnet", summaryChars: 12_000, draftMaxChars: 8_000, maxPerTick: 1,
    dir: ".neo/skills/proposed", gate: "off", batchRetryHours: 24, maxBatches: 3, liveDir: ".claude/skills",
  },
  traceReview: { enabled: false, everyDays: 7, lookbackDays: 7, slowMinutes: 120, costlyTokens: 5_000_000, maxRows: 30, maxPatterns: 3, orderMaxChars: 1_500, model: "opus" },
  operatorModel: { file: "", maxLines: 40, maxBytes: 1_500, checkEveryDays: 30, staleDays: 0, instructionFiles: ["~/.claude/CLAUDE.md", "CLAUDE.md"] },
};

export function readLearnCfg(raw: unknown): LearnCfg {
  const r = obj(raw);
  const s = obj(r.skills);
  const d = LEARN_DEFAULTS.skills;
  const o = obj(r.operatorModel);
  const od = LEARN_DEFAULTS.operatorModel;
  const files = Array.isArray(o.instructionFiles) && o.instructionFiles.every((f) => typeof f === "string" && f.trim() !== "" && !f.includes("\0"))
    ? (o.instructionFiles as string[]).map((f) => f.trim()) : [...od.instructionFiles];
  const t = obj(r.traceReview);
  const td = LEARN_DEFAULTS.traceReview;
  return {
    traceReview: {
      enabled: bool(t.enabled, td.enabled),
      everyDays: int(t.everyDays, td.everyDays),
      lookbackDays: int(t.lookbackDays, td.lookbackDays),
      slowMinutes: int(t.slowMinutes, td.slowMinutes),
      costlyTokens: int(t.costlyTokens, td.costlyTokens),
      maxRows: int(t.maxRows, td.maxRows),
      maxPatterns: int(t.maxPatterns, td.maxPatterns),
      orderMaxChars: int(t.orderMaxChars, td.orderMaxChars),
      model: text(t.model, td.model),
    },
    operatorModel: {
      // Never an instruction file: the tick writes this file, and Neo never writes CLAUDE.md, AGENTS.md or `.claude/`.
      file: typeof o.file === "string" && o.file.trim() !== "" && !instructionPath(o.file) ? relDir(o.file, od.file) : od.file,
      maxLines: int(o.maxLines, od.maxLines),
      maxBytes: int(o.maxBytes, od.maxBytes),
      checkEveryDays: int(o.checkEveryDays, od.checkEveryDays),
      staleDays: int(o.staleDays, od.staleDays, 0),
      instructionFiles: files,
    },
    skills: {
      propose: bool(s.propose, d.propose),
      minApiCalls: int(s.minApiCalls, d.minApiCalls, 0),
      lookbackHours: int(s.lookbackHours, d.lookbackHours),
      model: text(s.model, d.model),
      summaryChars: int(s.summaryChars, d.summaryChars),
      draftMaxChars: int(s.draftMaxChars, d.draftMaxChars),
      maxPerTick: int(s.maxPerTick, d.maxPerTick, 0),
      dir: relDir(s.dir, d.dir),
      gate: s.gate === "observe" || s.gate === "on" || s.gate === "off" ? s.gate : d.gate,
      batchRetryHours: int(s.batchRetryHours, d.batchRetryHours),
      maxBatches: int(s.maxBatches, d.maxBatches),
      liveDir: relDir(s.liveDir, d.liveDir),
    },
  };
}
