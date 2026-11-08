// Config readers for find-the-bug (W2 spec §11): `whatChanged`, `incidents`, `observability`, `bisect`.
// Each reader is total: a bad value keeps that field's default, never throws.

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const posNum = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const strList = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]).slice() : d;

// ---- whatChanged ----
export interface WhatChangedCfg {
  enabled: boolean;
  maxCommits: number;
  maxEvents: number;
  maxChars: number;
  gitTimeoutMs: number;
  maxFileBytes: number;
  /** Most diff lines parsed per section; most manifest/.env.example reads; labels kept per approval group and their length. */
  maxDiffLines: number;
  maxManifestReads: number;
  maxLabels: number;
  maxLabelChars: number;
  dependencyFiles: string[];
  configGlobs: string[];
  migrationGlobs: string[];
}

export const DEFAULT_WHAT_CHANGED_CFG: WhatChangedCfg = {
  enabled: false,
  maxCommits: 50,
  maxEvents: 30,
  maxChars: 6000,
  gitTimeoutMs: 10_000,
  maxFileBytes: 262_144,
  maxDiffLines: 20_000,
  maxManifestReads: 40,
  maxLabels: 3,
  maxLabelChars: 60,
  dependencyFiles: [
    "package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.mod", "go.sum",
    "requirements*.txt", "pyproject.toml", "poetry.lock", "Cargo.toml", "Cargo.lock", "composer.json", "composer.lock",
    "Gemfile", "Gemfile.lock",
  ],
  configGlobs: [
    "**/.env.example", "**/docker-compose*.y*ml", "**/compose*.y*ml", "**/Dockerfile*", "**/*.config.*", "config/**",
    ".github/workflows/**", "**/*.ini",
  ],
  migrationGlobs: ["**/migrations/**", "**/migrate/**", "**/*.sql"],
};

export function readWhatChangedCfg(raw: unknown): WhatChangedCfg {
  const r = obj(raw);
  const d = DEFAULT_WHAT_CHANGED_CFG;
  return {
    enabled: bool(r.enabled, d.enabled),
    maxCommits: posInt(r.maxCommits, d.maxCommits),
    maxEvents: posInt(r.maxEvents, d.maxEvents),
    maxChars: posInt(r.maxChars, d.maxChars),
    gitTimeoutMs: posNum(r.gitTimeoutMs, d.gitTimeoutMs),
    maxFileBytes: posNum(r.maxFileBytes, d.maxFileBytes),
    maxDiffLines: posInt(r.maxDiffLines, d.maxDiffLines),
    maxManifestReads: posInt(r.maxManifestReads, d.maxManifestReads),
    maxLabels: posInt(r.maxLabels, d.maxLabels),
    maxLabelChars: posInt(r.maxLabelChars, d.maxLabelChars),
    dependencyFiles: strList(r.dependencyFiles, d.dependencyFiles),
    configGlobs: strList(r.configGlobs, d.configGlobs),
    migrationGlobs: strList(r.migrationGlobs, d.migrationGlobs),
  };
}

// ---- incidents ----
export type IncidentSourceKind = "engine-faults" | "command" | "tracker";
const SOURCE_KINDS: readonly IncidentSourceKind[] = ["engine-faults", "command", "tracker"];
export type IncidentSweepSize = "quick" | "standard" | "big";
const SWEEP_SIZES: readonly IncidentSweepSize[] = ["quick", "standard", "big"];

export interface IncidentSourceCfg {
  project: string;
  kind: IncidentSourceKind;
  env: "dev" | "prod";
  command?: string[];
  /** kind "tracker" (ADR-0087): the tracker base URL, its organisation and project slugs, and the NAME of the engine env
   *  variable holding the read-only token. `trackerProject` is the tracker's slug; `project` stays Neo's project. */
  url?: string;
  org?: string;
  trackerProject?: string;
  tokenEnv?: string;
  timeoutMs: number;
  maxItems: number;
}

export interface IncidentSweepCfg {
  topN: number;
  maxTodosPerDay: number;
  halfLifeDays: number;
  retryAfterDays: number;
  maxAttempts: number;
  size: IncidentSweepSize;
}

export interface IncidentsCfg {
  enabled: boolean;
  readEveryMs: number;
  observeDays: number;
  reopenGraceMs: number;
  actionGraceDays: number;
  sources: IncidentSourceCfg[];
  engineFaults: { excludeComponents: string[]; lookbackDays: number };
  sweep: IncidentSweepCfg;
  projects: Record<string, { sweep: Partial<IncidentSweepCfg> }>;
}

export const DEFAULT_INCIDENT_SWEEP_CFG: IncidentSweepCfg = {
  topN: 3, maxTodosPerDay: 3, halfLifeDays: 2, retryAfterDays: 7, maxAttempts: 2, size: "standard",
};

export const DEFAULT_INCIDENTS_CFG: IncidentsCfg = {
  enabled: false,
  readEveryMs: 3_600_000,
  observeDays: 7,
  reopenGraceMs: 600_000,
  actionGraceDays: 3,
  sources: [],
  engineFaults: { excludeComponents: ["ingress", "inbox"], lookbackDays: 7 },
  sweep: DEFAULT_INCIDENT_SWEEP_CFG,
  projects: {},
};

export const DEFAULT_SOURCE_TIMEOUT_MS = 60_000;
export const DEFAULT_SOURCE_MAX_ITEMS = 200;

/** Only the fields present and valid; a bad one is left out so a merge keeps the other level's value. */
function sweepPartial(raw: unknown): Partial<IncidentSweepCfg> {
  const r = obj(raw);
  const out: Partial<IncidentSweepCfg> = {};
  for (const k of ["topN", "maxTodosPerDay", "retryAfterDays", "maxAttempts"] as const) if (posInt(r[k], 0)) out[k] = r[k] as number;
  if (posNum(r.halfLifeDays, 0)) out.halfLifeDays = r.halfLifeDays as number;
  if (SWEEP_SIZES.includes(r.size as IncidentSweepSize)) out.size = r.size as IncidentSweepSize;
  return out;
}

function readSources(raw: unknown, warn?: (msg: string) => void): IncidentSourceCfg[] {
  if (!Array.isArray(raw)) return [];
  const out: IncidentSourceCfg[] = [];
  raw.forEach((v, i) => {
    const drop = (why: string) => warn?.(`incidents.sources[${i}] dropped: ${why}`);
    if (!v || typeof v !== "object" || Array.isArray(v)) return drop("not an object");
    const s = v as Rec;
    if (typeof s.project !== "string" || !s.project.trim()) return drop("missing project");
    if (!SOURCE_KINDS.includes(s.kind as IncidentSourceKind)) return drop(`unknown kind ${JSON.stringify(s.kind)}`);
    if (s.env !== "dev" && s.env !== "prod") return drop(`env must be dev or prod, got ${JSON.stringify(s.env)}`);
    const src: IncidentSourceCfg = {
      project: s.project,
      kind: s.kind as IncidentSourceKind,
      env: s.env,
      timeoutMs: posNum(s.timeoutMs, DEFAULT_SOURCE_TIMEOUT_MS),
      maxItems: posInt(s.maxItems, DEFAULT_SOURCE_MAX_ITEMS),
    };
    if (src.kind === "command") {
      if (!Array.isArray(s.command) || s.command.length === 0 || !s.command.every((x) => typeof x === "string" && x.length > 0))
        return drop("kind command needs a non-empty command string array");
      src.command = (s.command as string[]).slice();
    }
    if (src.kind === "tracker") {
      const slug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
      const url = httpUrl(s.url);
      if (!url) return drop("kind tracker needs an http(s) url");
      if (typeof s.org !== "string" || !slug.test(s.org)) return drop("kind tracker needs an org slug");
      if (typeof s.trackerProject !== "string" || !slug.test(s.trackerProject)) return drop("kind tracker needs a trackerProject slug");
      if (typeof s.tokenEnv !== "string" || !ENV_NAME.test(s.tokenEnv)) return drop("kind tracker needs tokenEnv (an env variable name)");
      src.url = url; src.org = s.org; src.trackerProject = s.trackerProject; src.tokenEnv = s.tokenEnv;
    }
    out.push(src);
  });
  return out;
}

export function readIncidentsCfg(raw: unknown, warn?: (msg: string) => void): IncidentsCfg {
  const r = obj(raw);
  const d = DEFAULT_INCIDENTS_CFG;
  const ef = obj(r.engineFaults);
  const projects: IncidentsCfg["projects"] = {};
  for (const [name, v] of Object.entries(obj(r.projects))) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    projects[name] = { sweep: sweepPartial((v as Rec).sweep) };
  }
  return {
    enabled: bool(r.enabled, d.enabled),
    readEveryMs: posNum(r.readEveryMs, d.readEveryMs),
    observeDays: posNum(r.observeDays, d.observeDays),
    reopenGraceMs: posNum(r.reopenGraceMs, d.reopenGraceMs),
    actionGraceDays: posNum(r.actionGraceDays, d.actionGraceDays),
    sources: readSources(r.sources, warn),
    engineFaults: {
      excludeComponents: strList(ef.excludeComponents, d.engineFaults.excludeComponents),
      lookbackDays: posNum(ef.lookbackDays, d.engineFaults.lookbackDays),
    },
    sweep: { ...DEFAULT_INCIDENT_SWEEP_CFG, ...sweepPartial(r.sweep) },
    projects,
  };
}

/** The sweep settings for one project: its partial over the global sweep. */
export function incidentSweepCfg(cfg: IncidentsCfg, project: string): IncidentSweepCfg {
  return { ...cfg.sweep, ...(cfg.projects[project]?.sweep ?? {}) };
}

// ---- observability ----
export interface ObservabilityProjectCfg {
  /** The environment this project's telemetry belongs to; `prod` needs `prodTelemetry: "redacted"` and answers structured fields only. */
  env: "dev" | "prod";
  /** The fixed matchers the engine puts on every query (label name -> literal value). Never from a brief or an argument. */
  matchers: Record<string, string>;
  /** Optional backend tenant (the `X-Scope-OrgID` header). */
  tenant?: string;
}
export interface ObservabilityAdapterCfg {
  /** The stack (ADR-0087): Grafana with Loki (logs) and Tempo (traces). */
  kind: "grafana";
  lokiUrl: string;
  tempoUrl: string;
  /** The NAME of the engine env variable that holds the read-only backend token (never the token itself). */
  tokenEnv: string;
  timeoutMs: number;
  maxBodyBytes: number;
}
export interface ObservabilityCfg {
  /** The data-policy gate: production telemetry is never read unless the operator sets "redacted". */
  prodTelemetry: "never" | "redacted";
  /** The telemetry tools exist only when this is true (default false). */
  enabled: boolean;
  adapter: ObservabilityAdapterCfg;
  projects: Record<string, ObservabilityProjectCfg>;
  /** The label names a query argument may use. */
  allowLabels: string[];
  maxLines: number;
  countFreshMs: number;
  maxRangeMs: number;
  maxLineChars: number;
  maxSpans: number;
  maxFrames: number;
  /** Regular expression sources: a dev log line that matches one is withheld (on top of the secret check). */
  piiPatterns: string[];
}
export const DEFAULT_PII_PATTERNS: readonly string[] = [
  "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}",
  "\\+?\\d[\\d\\s().-]{6,}\\d",
];
export const DEFAULT_OBSERVABILITY_CFG: ObservabilityCfg = {
  prodTelemetry: "never",
  enabled: false,
  adapter: { kind: "grafana", lokiUrl: "", tempoUrl: "", tokenEnv: "", timeoutMs: 10_000, maxBodyBytes: 1_048_576 },
  projects: {},
  allowLabels: ["level", "service", "route"],
  maxLines: 200,
  countFreshMs: 600_000,
  maxRangeMs: 86_400_000,
  maxLineChars: 400,
  maxSpans: 200,
  maxFrames: 30,
  piiPatterns: [...DEFAULT_PII_PATTERNS],
};

const LABEL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const httpUrl = (v: unknown): string => {
  if (typeof v !== "string") return "";
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.origin}${u.pathname.replace(/\/+$/, "")}` : "";
  } catch {
    return "";
  }
};
const regexList = (v: unknown, d: readonly string[]): string[] => {
  if (!Array.isArray(v)) return [...d];
  return v.filter((x): x is string => {
    if (typeof x !== "string" || !x) return false;
    try { new RegExp(x); return true; } catch { return false; }
  });
};

export function readObservabilityCfg(raw: unknown, warn?: (msg: string) => void): ObservabilityCfg {
  const r = obj(raw);
  const d = DEFAULT_OBSERVABILITY_CFG;
  const a = obj(r.adapter);
  const projects: Record<string, ObservabilityProjectCfg> = {};
  for (const [name, v] of Object.entries(obj(r.projects))) {
    const p = obj(v);
    const entries = Object.entries(obj(p.matchers));
    const drop = (why: string) => warn?.(`observability.projects.${name} dropped: ${why}`);
    if (p.env !== "dev" && p.env !== "prod") { drop("env must be dev or prod"); continue; }
    if (entries.length === 0 || !entries.every(([k, x]) => LABEL_NAME.test(k) && typeof x === "string" && x.length > 0)) { drop("matchers must be a non-empty map of label to value"); continue; }
    projects[name] = {
      env: p.env,
      matchers: Object.fromEntries(entries) as Record<string, string>,
      ...(typeof p.tenant === "string" && p.tenant.trim() ? { tenant: p.tenant.trim() } : {}),
    };
  }
  const labels = Array.isArray(r.allowLabels) ? r.allowLabels.filter((x): x is string => typeof x === "string" && LABEL_NAME.test(x)) : d.allowLabels;
  return {
    prodTelemetry: r.prodTelemetry === "redacted" ? "redacted" : "never",
    enabled: bool(r.enabled, d.enabled),
    adapter: {
      kind: "grafana",
      lokiUrl: httpUrl(a.lokiUrl),
      tempoUrl: httpUrl(a.tempoUrl),
      tokenEnv: typeof a.tokenEnv === "string" && ENV_NAME.test(a.tokenEnv.trim()) ? a.tokenEnv.trim() : "",
      timeoutMs: posNum(a.timeoutMs, d.adapter.timeoutMs),
      maxBodyBytes: posInt(a.maxBodyBytes, d.adapter.maxBodyBytes),
    },
    projects,
    allowLabels: labels,
    maxLines: posInt(r.maxLines, d.maxLines),
    countFreshMs: posNum(r.countFreshMs, d.countFreshMs),
    maxRangeMs: posNum(r.maxRangeMs, d.maxRangeMs),
    maxLineChars: posInt(r.maxLineChars, d.maxLineChars),
    maxSpans: posInt(r.maxSpans, d.maxSpans),
    maxFrames: posInt(r.maxFrames, d.maxFrames),
    piiPatterns: regexList(r.piiPatterns, d.piiPatterns),
  };
}

// ---- bisect ----
export interface BisectCfg {
  guard: boolean;
  oracleMaxBytes: number;
}
export const DEFAULT_BISECT_CFG: BisectCfg = { guard: false, oracleMaxBytes: 65_536 };

export function readBisectCfg(raw: unknown): BisectCfg {
  const r = obj(raw);
  return { guard: bool(r.guard, DEFAULT_BISECT_CFG.guard), oracleMaxBytes: posNum(r.oracleMaxBytes, DEFAULT_BISECT_CFG.oracleMaxBytes) };
}
