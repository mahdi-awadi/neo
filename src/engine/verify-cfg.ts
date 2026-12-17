// Config readers for verified-done (W1 spec §2 and §10): `verify`, `noProgress`, `verbatimOrder`.
// Each reader is total: a bad value keeps that field's default, never throws.
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { nonNegMs } from "./limits";

export type VerifyMode = "off" | "observe" | "enforce";
const MODES: readonly VerifyMode[] = ["off", "observe", "enforce"];
export type ReviewMinSize = "quick" | "standard" | "big";
const MIN_SIZES: readonly ReviewMinSize[] = ["quick", "standard", "big"];

export interface VerifyProjectCfg {
  mode?: VerifyMode;
  checkRetries?: number;
  stopHook?: boolean;
  /** W2: the find-the-bug flow for this project (overrides `verify.bug.enabled`). */
  bug?: boolean;
  /** P1: partial overrides of the global `verify.acceptance`, `.tester` and `.reviewVote` for this project. */
  acceptance?: Partial<AcceptanceCfg>;
  tester?: Partial<TesterCfg>;
  reviewVote?: Partial<ReviewVoteCfg>;
}

export type AcceptanceMinSize = "off" | "standard" | "big";
const ACCEPT_SIZES: readonly AcceptanceMinSize[] = ["off", "standard", "big"];
export interface AcceptanceCfg { workerItems: boolean; minSize: AcceptanceMinSize; workerHuman: boolean; lateCounts: boolean }
export type TesterProvider = "ownWork" | "claude";
export interface TesterCfg {
  enabled: boolean; kinds: string[]; provider: TesterProvider; maxTurns: number; timeoutMs: number; attempts: number;
  maxCaptures: number; cdpEndpoint: string; tools: string[]; appStartTimeoutMs: number; appStopTimeoutMs: number;
}
export type ReviewVoteSettle = "off" | "opus";
const SETTLES: readonly ReviewVoteSettle[] = ["off", "opus"];
export interface ReviewVoteCfg {
  enabled: boolean; passes: number; quorum: number; rules: string[]; concurrency: number; settle: ReviewVoteSettle;
}
export interface ReviewFixCfg { lineSlack: number; textJaccard: number }

/** The browser tools a tester may use (read-only Playwright MCP names). Deny wins over any configured list. */
export const TESTER_TOOLS: readonly string[] = [
  "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_take_screenshot", "browser_click",
  "browser_type", "browser_fill_form", "browser_select_option", "browser_hover", "browser_press_key",
  "browser_wait_for", "browser_resize", "browser_console_messages", "browser_network_requests", "browser_tabs", "browser_close",
];
export const TESTER_DENY: ReadonlySet<string> = new Set(["browser_run_code_unsafe", "browser_file_upload", "browser_evaluate"]);

/** W2 spec §11 `verify.bug`: the cause gate and the reproduction classifier. */
export interface BugCfg {
  enabled: boolean;
  causeGate: boolean;
  reproRuns: number;
  controlRun: boolean;
  maxTestFiles: number;
  testGlobs: string[];
  failExit: number[];
  setupPatterns: string[];
  assertionPatterns: string[];
  junitMaxBytes: number;
  causeFileMaxBytes: number;
}

export interface VerifyCfg {
  mode: VerifyMode;
  projects: Record<string, VerifyProjectCfg>;
  checkRetries: number;
  reportFinish: boolean;
  stopHook: { enabled: boolean; maxContinues: number };
  staleRetries: number;
  worktreeRoot: string;
  maxConcurrent: number;
  /** ms; 0 = no limit (default). One check, and the whole verification run. */
  checkTimeoutMs: number;
  totalTimeoutMs: number;
  maxOutputChars: number;
  excerptChars: number;
  /** Bounded git reads of a verification (diff, show): timeout and the most bytes kept. */
  gitTimeoutMs: number;
  gitMaxBytes: number;
  /** The most output (its end) a failure follow-up quotes per failing item. */
  briefTailChars: number;
  /** How many diff-lint findings the result line names (the rest are counted). */
  lintLineMax: number;
  excerptKeepDays: number;
  failFast: boolean;
  policyFiles: string[];
  policyFileMaxBytes: number;
  env: Record<string, string>;
  scratchGlobs: string[];
  evidenceDir: string;
  captures: { maxFiles: number; maxBytes: number };
  /** Locales a UI order must capture when the policy lists none (`ui.locales`), and the locales whose captures must say `rtl`. */
  captureLocales: string[];
  rtlLocales: string[];
  review: {
    enabled: boolean; minSize: ReviewMinSize; maxDeficiencies: number; maxTurns: number;
    timeoutMs: number; diffMaxChars: number; attempts: number; loadProjectRules: boolean;
    /** Solo only. Reuse a clean independent review after re-running local checks. */
    reuseInSolo?: boolean;
  };
  securitySignals: { enabled: boolean; scanPath: string; timeoutMs: number };
  heldOut: { root: string };
  pathKinds: { docs: string[] };
  bug: BugCfg;
  /** W6 spec 13: the contract-gate readers (`verify.contracts`). */
  contracts: ContractsCfg;
  /** P1 (spec §7). All off by default. */
  observeUnreportedLine: boolean;
  scorecard: { enabled: boolean; days: number };
  acceptance: AcceptanceCfg;
  tester: TesterCfg;
  reviewVote: ReviewVoteCfg;
  reviewFix: ReviewFixCfg;
}

/** W6 spec 13 `verify.contracts`: which exit codes mean a check could not run, and the compatibility matrix. */
export interface ContractsCfg {
  /** S: exit codes that mean "the tool is not there" (result `unavailable`, never a pass). */
  unavailableExits: number[];
  maxFileBytes: number;
  matrix: { enabled: boolean; onProposal: boolean; maxCellsPerRun: number; unavailableRetryMs: number };
}

export const DEFAULT_CONTRACTS_CFG: ContractsCfg = {
  unavailableExits: [125, 126, 127],
  maxFileBytes: 2_097_152,
  matrix: { enabled: true, onProposal: true, maxCellsPerRun: 40, unavailableRetryMs: 1_800_000 },
};

/** Defaults with the path fields in their raw (unresolved) form; `readVerifyCfg` resolves them. */
const RAW_DEFAULTS = {
  evidenceDir: "data/evidence",
  heldOutRoot: "company/heldout",
  scanPath: "~/.claude/security/scan.sh",
};

export const DEFAULT_VERIFY_CFG: VerifyCfg = {
  mode: "off",
  projects: {},
  checkRetries: 2,
  reportFinish: true,
  stopHook: { enabled: false, maxContinues: 8 },
  staleRetries: 1,
  worktreeRoot: join(tmpdir(), "neo-verify"),
  maxConcurrent: 1,
  checkTimeoutMs: 0,
  totalTimeoutMs: 0,
  maxOutputChars: 200_000,
  excerptChars: 4000,
  gitTimeoutMs: 60_000,
  gitMaxBytes: 268_435_456,
  briefTailChars: 1500,
  lintLineMax: 3,
  excerptKeepDays: 90,
  failFast: false,
  policyFiles: [
    "bunfig.toml", "vitest.config.*", "vitest.workspace.*", "jest.config.*", "playwright.config.*",
    "pytest.ini", "tox.ini", "phpunit.xml*", ".golangci.yml", ".golangci.yaml",
  ],
  policyFileMaxBytes: 262_144,
  env: { CI: "1", NEO_VERIFY: "1" },
  scratchGlobs: [".neo/evidence/**", ".neo/scratch/**"],
  evidenceDir: RAW_DEFAULTS.evidenceDir,
  captures: { maxFiles: 24, maxBytes: 10_485_760 },
  captureLocales: ["ar", "en"],
  rtlLocales: ["ar"],
  review: {
    enabled: true, minSize: "standard", maxDeficiencies: 10, maxTurns: 0,
    timeoutMs: 0, diffMaxChars: 60_000, attempts: 2, loadProjectRules: false, reuseInSolo: false,
  },
  securitySignals: { enabled: true, scanPath: RAW_DEFAULTS.scanPath, timeoutMs: 0 },
  heldOut: { root: RAW_DEFAULTS.heldOutRoot },
  pathKinds: { docs: ["**/*.md", "**/*.mdx", "**/*.txt", "**/*.rst", "docs/**"] },
  bug: {
    enabled: false,
    causeGate: true,
    reproRuns: 2,
    controlRun: true,
    maxTestFiles: 10,
    testGlobs: ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "test/**", "tests/**", "**/*_test.go", "**/test_*.py", "**/*_test.py"],
    failExit: [1],
    setupPatterns: [
      "Cannot find module", "Cannot find package", "ModuleNotFoundError", "ImportError", "SyntaxError", "error TS\\d+",
      "is not a function", "is not exported", "does not provide an export named", "has no exported member", "undefined: \\w+",
      "\\[build failed\\]", "no test files", "No tests found", "collected 0 items", "0 pass\\b[\\s\\S]*0 fail\\b",
    ],
    assertionPatterns: ["expect\\(", "AssertionError", "\\bassert", "Expected", "Received", "--- FAIL:", "\\(fail\\)", "✗"],
    junitMaxBytes: 1_048_576,
    causeFileMaxBytes: 2_097_152,
  },
  contracts: DEFAULT_CONTRACTS_CFG,
  observeUnreportedLine: false,
  scorecard: { enabled: false, days: 7 },
  acceptance: { workerItems: false, minSize: "off", workerHuman: false, lateCounts: false },
  tester: {
    enabled: false, kinds: ["ui", "contract"], provider: "ownWork", maxTurns: 60, timeoutMs: 900_000, attempts: 1,
    maxCaptures: 24, cdpEndpoint: "", tools: [...TESTER_TOOLS], appStartTimeoutMs: 120_000, appStopTimeoutMs: 10_000,
  },
  reviewVote: { enabled: false, passes: 3, quorum: 2, rules: ["auth", "money", "migration"], concurrency: 1, settle: "off" },
  reviewFix: { lineSlack: 3, textJaccard: 0.6 },
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const posNum = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : d);
const nonNegInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const nonEmpty = (v: unknown, d: string): string => (typeof v === "string" && v.trim() ? v : d);
const mode = (v: unknown): VerifyMode | undefined => (MODES.includes(v as VerifyMode) ? (v as VerifyMode) : undefined);
const strList = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]).slice() : d;
const strMap = (v: unknown, d: Record<string, string>): Record<string, string> => {
  const o = obj(v);
  const entries = Object.entries(o);
  if (entries.length === 0 || !entries.every(([, x]) => typeof x === "string")) return { ...d };
  return Object.fromEntries(entries) as Record<string, string>;
};
const expandHome = (p: string): string => p.replace(/^~(?=\/|$)/, homedir());
const underNeo = (p: string, neoFolder: string): string => (isAbsolute(p) ? p : resolve(neoFolder, p));

/** Per-field readers: `base` supplies the fallback. A project reader returns only the fields that were valid. */
const NONE: unique symbol = Symbol("none");
const partialBase: typeof NONE = NONE;
const pick = <T>(o: Record<string, unknown>, key: string, ok: (v: unknown) => boolean, dv: T): T => (o[key] !== undefined && ok(o[key]) ? (o[key] as T) : dv);
const isBool = (v: unknown) => typeof v === "boolean";
const isPosInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0;
const isNonNegMs = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;

function readAcceptance(raw: unknown, base: AcceptanceCfg | typeof NONE): AcceptanceCfg {
  const r = obj(raw);
  const d = base === NONE ? DEFAULT_VERIFY_CFG.acceptance : base;
  const out: Partial<AcceptanceCfg> = {};
  if (isBool(r.workerItems)) out.workerItems = r.workerItems as boolean;
  if (ACCEPT_SIZES.includes(r.minSize as AcceptanceMinSize)) out.minSize = r.minSize as AcceptanceMinSize;
  if (isBool(r.workerHuman)) out.workerHuman = r.workerHuman as boolean;
  if (isBool(r.lateCounts)) out.lateCounts = r.lateCounts as boolean;
  return base === NONE ? (out as AcceptanceCfg) : { ...d, ...out };
}

const testerTools = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && x.trim())) return undefined;
  const l = (v as string[]).filter((x) => !TESTER_DENY.has(x));
  return l.length > 0 ? l : undefined;
};

function readTester(raw: unknown, base: TesterCfg | typeof NONE): TesterCfg {
  const r = obj(raw);
  const out: Partial<TesterCfg> = {};
  if (isBool(r.enabled)) out.enabled = r.enabled as boolean;
  const kinds = r.kinds; if (Array.isArray(kinds) && kinds.length > 0 && kinds.every((x) => typeof x === "string" && x.trim())) out.kinds = (kinds as string[]).slice();
  if (r.provider === "ownWork" || r.provider === "claude") out.provider = r.provider;
  if (isPosInt(r.maxTurns)) out.maxTurns = r.maxTurns as number;
  if (isNonNegMs(r.timeoutMs)) out.timeoutMs = r.timeoutMs as number;
  if (isPosInt(r.attempts)) out.attempts = r.attempts as number;
  if (isPosInt(r.maxCaptures)) out.maxCaptures = r.maxCaptures as number;
  if (typeof r.cdpEndpoint === "string") out.cdpEndpoint = r.cdpEndpoint.trim();
  const tools = testerTools(r.tools); if (tools) out.tools = tools;
  if (isPosInt(r.appStartTimeoutMs)) out.appStartTimeoutMs = r.appStartTimeoutMs as number;
  if (isPosInt(r.appStopTimeoutMs)) out.appStopTimeoutMs = r.appStopTimeoutMs as number;
  return base === NONE ? (out as TesterCfg) : { ...base, ...out };
}

function readReviewVote(raw: unknown, base: ReviewVoteCfg | typeof NONE): ReviewVoteCfg {
  const r = obj(raw);
  const out: Partial<ReviewVoteCfg> = {};
  if (isBool(r.enabled)) out.enabled = r.enabled as boolean;
  if (isPosInt(r.passes)) out.passes = r.passes as number;
  if (isPosInt(r.quorum)) out.quorum = r.quorum as number;
  const rules = r.rules; if (Array.isArray(rules) && rules.length > 0 && rules.every((x) => typeof x === "string" && x.trim())) out.rules = (rules as string[]).slice();
  if (isPosInt(r.concurrency)) out.concurrency = r.concurrency as number;
  if (SETTLES.includes(r.settle as ReviewVoteSettle)) out.settle = r.settle as ReviewVoteSettle;
  if (base === NONE) return out as ReviewVoteCfg;
  const m = { ...base, ...out };
  // quorum above passes is invalid: fall back to the base quorum, or to passes when that is too big too
  if (m.quorum > m.passes) m.quorum = base.quorum <= m.passes ? base.quorum : m.passes;
  return m;
}

function readProjects(raw: unknown): Record<string, VerifyProjectCfg> {
  const out: Record<string, VerifyProjectCfg> = {};
  for (const [name, v] of Object.entries(obj(raw))) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    const p: VerifyProjectCfg = {};
    const m = mode(r.mode);
    if (m) p.mode = m;
    if (typeof r.checkRetries === "number" && Number.isInteger(r.checkRetries) && r.checkRetries >= 0) p.checkRetries = r.checkRetries;
    if (typeof r.stopHook === "boolean") p.stopHook = r.stopHook;
    if (typeof r.bug === "boolean") p.bug = r.bug;
    if (r.acceptance !== undefined) p.acceptance = readAcceptance(r.acceptance, partialBase);
    if (r.tester !== undefined) p.tester = readTester(r.tester, partialBase);
    if (r.reviewVote !== undefined) p.reviewVote = readReviewVote(r.reviewVote, partialBase);
    out[name] = p;
  }
  return out;
}

const MAX_PATTERN_CHARS = 200;
/** A pattern list; any pattern that is too long or does not compile keeps the whole default list. */
const patternList = (v: unknown, d: string[]): string[] => {
  const l = strList(v, d);
  if (l === d) return d;
  for (const p of l) {
    if (p.length > MAX_PATTERN_CHARS) return d;
    try { new RegExp(p); } catch { return d; }
  }
  return l;
};
const exitList = (v: unknown, d: number[]): number[] =>
  Array.isArray(v) && v.length > 0 && v.length <= 10 && v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 255)
    ? (v as number[]).slice()
    : d;

function readBugCfg(raw: unknown): BugCfg {
  const r = obj(raw);
  const d = DEFAULT_VERIFY_CFG.bug;
  return {
    enabled: bool(r.enabled, d.enabled),
    causeGate: bool(r.causeGate, d.causeGate),
    reproRuns: posInt(r.reproRuns, d.reproRuns),
    controlRun: bool(r.controlRun, d.controlRun),
    maxTestFiles: posInt(r.maxTestFiles, d.maxTestFiles),
    testGlobs: strList(r.testGlobs, d.testGlobs),
    failExit: exitList(r.failExit, d.failExit),
    setupPatterns: patternList(r.setupPatterns, d.setupPatterns),
    assertionPatterns: patternList(r.assertionPatterns, d.assertionPatterns),
    junitMaxBytes: posNum(r.junitMaxBytes, d.junitMaxBytes),
    causeFileMaxBytes: posNum(r.causeFileMaxBytes, d.causeFileMaxBytes),
  };
}

/** `verify.contracts` (W6 spec 13). A bad value keeps its default and adds ONE line to `warn`; fail closed. */
export function readContractsCfg(raw: unknown, warn: (message: string) => void = () => {}): ContractsCfg {
  const d = DEFAULT_CONTRACTS_CFG;
  const r = obj(raw);
  const p = "verify.contracts";
  const pick = <T>(o: Record<string, unknown>, key: string, path: string, dv: T, ok: (v: unknown) => boolean, why: string): T => {
    const v = o[key];
    if (v === undefined) return dv;
    if (ok(v)) return v as T;
    warn(`config: ${path}.${key} ${why}; using the default`);
    return dv;
  };
  const isBool = (v: unknown) => typeof v === "boolean";
  const isInt1 = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= Number.MAX_SAFE_INTEGER;
  const isExits = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 10 && v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 255);
  if (r.matrix !== undefined && (!r.matrix || typeof r.matrix !== "object" || Array.isArray(r.matrix))) warn(`config: ${p}.matrix must be an object; using the default`);
  const m = obj(r.matrix);
  const mp = `${p}.matrix`;
  return {
    unavailableExits: pick(r, "unavailableExits", p, d.unavailableExits.slice(), isExits, "must be 1 to 10 whole numbers from 1 to 255"),
    maxFileBytes: pick(r, "maxFileBytes", p, d.maxFileBytes, isInt1, "must be a whole number of 1 or more"),
    matrix: {
      enabled: pick(m, "enabled", mp, d.matrix.enabled, isBool, "must be true or false"),
      onProposal: pick(m, "onProposal", mp, d.matrix.onProposal, isBool, "must be true or false"),
      maxCellsPerRun: pick(m, "maxCellsPerRun", mp, d.matrix.maxCellsPerRun, isInt1, "must be a whole number of 1 or more"),
      unavailableRetryMs: pick(m, "unavailableRetryMs", mp, d.matrix.unavailableRetryMs, isInt1, "must be a whole number of 1 or more"),
    },
  };
}

/** Whether the find-the-bug flow is on for one project: its own `bug` wins over `verify.bug.enabled`. */
export function bugFor(cfg: VerifyCfg, project: string): boolean {
  return cfg.projects[project]?.bug ?? cfg.bug.enabled;
}

/** Config `verify` (spec §10). `neoFolder` anchors relative `evidenceDir` and `heldOut.root`. */
export function readVerifyCfg(raw: unknown, neoFolder: string, warn?: (message: string) => void): VerifyCfg {
  const r = obj(raw);
  const d = DEFAULT_VERIFY_CFG;
  const sh = obj(r.stopHook);
  const cap = obj(r.captures);
  const rv = obj(r.review);
  const sec = obj(r.securitySignals);
  return {
    mode: mode(r.mode) ?? d.mode,
    projects: readProjects(r.projects),
    checkRetries: nonNegInt(r.checkRetries, d.checkRetries),
    reportFinish: bool(r.reportFinish, d.reportFinish),
    stopHook: { enabled: bool(sh.enabled, d.stopHook.enabled), maxContinues: posInt(sh.maxContinues, d.stopHook.maxContinues) },
    staleRetries: nonNegInt(r.staleRetries, d.staleRetries),
    worktreeRoot: typeof r.worktreeRoot === "string" && isAbsolute(r.worktreeRoot) ? r.worktreeRoot : join(tmpdir(), "neo-verify"), // read time: the process TMPDIR now, not at module load
    maxConcurrent: posInt(r.maxConcurrent, d.maxConcurrent),
    checkTimeoutMs: nonNegMs(r.checkTimeoutMs, d.checkTimeoutMs),
    totalTimeoutMs: nonNegMs(r.totalTimeoutMs, d.totalTimeoutMs),
    maxOutputChars: posNum(r.maxOutputChars, d.maxOutputChars),
    excerptChars: posNum(r.excerptChars, d.excerptChars),
    gitTimeoutMs: posNum(r.gitTimeoutMs, d.gitTimeoutMs),
    gitMaxBytes: posNum(r.gitMaxBytes, d.gitMaxBytes),
    briefTailChars: posNum(r.briefTailChars, d.briefTailChars),
    lintLineMax: posNum(r.lintLineMax, d.lintLineMax),
    excerptKeepDays: posNum(r.excerptKeepDays, d.excerptKeepDays),
    failFast: bool(r.failFast, d.failFast),
    policyFiles: strList(r.policyFiles, d.policyFiles),
    policyFileMaxBytes: posNum(r.policyFileMaxBytes, d.policyFileMaxBytes),
    env: strMap(r.env, d.env),
    scratchGlobs: strList(r.scratchGlobs, d.scratchGlobs),
    evidenceDir: underNeo(nonEmpty(r.evidenceDir, RAW_DEFAULTS.evidenceDir), neoFolder),
    captures: { maxFiles: posInt(cap.maxFiles, d.captures.maxFiles), maxBytes: posNum(cap.maxBytes, d.captures.maxBytes) },
    captureLocales: strList(r.captureLocales, d.captureLocales),
    rtlLocales: strList(r.rtlLocales, d.rtlLocales),
    review: {
      enabled: bool(rv.enabled, d.review.enabled),
      minSize: MIN_SIZES.includes(rv.minSize as ReviewMinSize) ? (rv.minSize as ReviewMinSize) : d.review.minSize,
      maxDeficiencies: posInt(rv.maxDeficiencies, d.review.maxDeficiencies),
      maxTurns: nonNegInt(rv.maxTurns, d.review.maxTurns),
      timeoutMs: nonNegMs(rv.timeoutMs, d.review.timeoutMs),
      diffMaxChars: posNum(rv.diffMaxChars, d.review.diffMaxChars),
      attempts: posInt(rv.attempts, d.review.attempts),
      loadProjectRules: bool(rv.loadProjectRules, d.review.loadProjectRules),
      reuseInSolo: rv.reuseInSolo === true,
    },
    securitySignals: {
      enabled: bool(sec.enabled, d.securitySignals.enabled),
      scanPath: expandHome(nonEmpty(sec.scanPath, RAW_DEFAULTS.scanPath)),
      timeoutMs: nonNegMs(sec.timeoutMs, d.securitySignals.timeoutMs),
    },
    heldOut: { root: underNeo(nonEmpty(obj(r.heldOut).root, RAW_DEFAULTS.heldOutRoot), neoFolder) },
    pathKinds: { docs: strList(obj(r.pathKinds).docs, d.pathKinds.docs) },
    bug: readBugCfg(r.bug),
    contracts: readContractsCfg(r.contracts, warn),
    observeUnreportedLine: bool(r.observeUnreportedLine, d.observeUnreportedLine),
    scorecard: {
      enabled: bool(obj(r.scorecard).enabled, d.scorecard.enabled),
      days: posInt(obj(r.scorecard).days, d.scorecard.days),
    },
    acceptance: readAcceptance(r.acceptance, d.acceptance),
    tester: readTester(r.tester, d.tester),
    reviewVote: readReviewVote(r.reviewVote, d.reviewVote),
    reviewFix: {
      lineSlack: nonNegInt(obj(r.reviewFix).lineSlack, d.reviewFix.lineSlack),
      textJaccard: pick(obj(r.reviewFix), "textJaccard", (v) => typeof v === "number" && v >= 0 && v <= 1, d.reviewFix.textJaccard),
    },
  };
}

/** P1 per-project readers: the project's valid fields win over the global ones. */
export function acceptanceFor(cfg: VerifyCfg, project: string): AcceptanceCfg {
  return { ...cfg.acceptance, ...(cfg.projects[project]?.acceptance ?? {}) };
}
export function testerFor(cfg: VerifyCfg, project: string): TesterCfg {
  return { ...cfg.tester, ...(cfg.projects[project]?.tester ?? {}) };
}
export function reviewVoteFor(cfg: VerifyCfg, project: string): ReviewVoteCfg {
  const m = { ...cfg.reviewVote, ...(cfg.projects[project]?.reviewVote ?? {}) };
  if (m.quorum > m.passes) m.quorum = m.passes;
  return m;
}

/** The mode for one project folder: its own `mode` wins over the global one. */
export function verifyModeFor(cfg: VerifyCfg, projectName: string): VerifyMode {
  return cfg.projects[projectName]?.mode ?? cfg.mode;
}

export interface ProjectVerifyCfg {
  mode: VerifyMode;
  checkRetries: number;
  stopHook: boolean;
}

/** The effective per-project settings: the project's value, else the global one. */
export function projectVerifyCfg(cfg: VerifyCfg, projectName: string): ProjectVerifyCfg {
  const p = cfg.projects[projectName] ?? {};
  return {
    mode: p.mode ?? cfg.mode,
    checkRetries: p.checkRetries ?? cfg.checkRetries,
    stopHook: p.stopHook ?? cfg.stopHook.enabled,
  };
}

export interface NoProgressCfg {
  enabled: boolean;
  repeat: number;
  consult: boolean;
  maxPerRun: number;
  noteMaxChars: number;
  commandPattern: string;
}

export const DEFAULT_NO_PROGRESS_CFG: NoProgressCfg = {
  enabled: false,
  repeat: 3,
  consult: true,
  maxPerRun: 2,
  noteMaxChars: 1500,
  commandPattern:
    "\\b(test|tsc|vitest|jest|pytest|go (test|vet|build)|cargo (test|build|check)|eslint|lint|build|check)\\b",
};

/** Config `noProgress` (spec §10). A `commandPattern` that does not compile keeps the default. */
export function readNoProgressCfg(raw: unknown): NoProgressCfg {
  const r = obj(raw);
  const d = DEFAULT_NO_PROGRESS_CFG;
  let pattern = d.commandPattern;
  if (typeof r.commandPattern === "string" && r.commandPattern) {
    try {
      new RegExp(r.commandPattern);
      pattern = r.commandPattern;
    } catch {
      /* keep default */
    }
  }
  return {
    enabled: bool(r.enabled, d.enabled),
    repeat: posInt(r.repeat, d.repeat),
    consult: bool(r.consult, d.consult),
    maxPerRun: posInt(r.maxPerRun, d.maxPerRun),
    noteMaxChars: posInt(r.noteMaxChars, d.noteMaxChars),
    commandPattern: pattern,
  };
}

export interface VerbatimOrderCfg {
  enabled: boolean;
  maxChars: number;
}

export const DEFAULT_VERBATIM_ORDER_CFG: VerbatimOrderCfg = { enabled: false, maxChars: 4000 };

/** Config `verbatimOrder` (spec §10). */
export function readVerbatimOrderCfg(raw: unknown): VerbatimOrderCfg {
  const r = obj(raw);
  return {
    enabled: bool(r.enabled, DEFAULT_VERBATIM_ORDER_CFG.enabled),
    maxChars: posInt(r.maxChars, DEFAULT_VERBATIM_ORDER_CFG.maxChars),
  };
}
