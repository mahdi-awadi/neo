// Config readers for W5 hosts, project environments and the deploy/policy/neoEnv switches (ADR-0095, spec 4 and 13).
// Pure and key by key, like learn-cfg: a value of the right type and range is kept, anything else keeps its default
// and adds ONE line to `warn`. Everything is off by default (fail closed to dev-safe). Readers only parse and default;
// the cross-entry rules of spec 4.2 (known host, env order, local host, wildcards) belong to project-registry.ts.
// The one rule enforced here is the key-path fence (review focus 5): a key path is absolute, has no `~` and no `..`,
// and a symlink must not lead out of a `.ssh` folder. A host with a refused key is dropped.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { ENVIRONMENTS, type DeployOwner } from "./deploy-types";

type Raw = Record<string, unknown>;
type Warn = (message: string) => void;

export interface RawHostSsh { address?: string; port: number; user: string; key?: string; hostKey?: string }
export interface RawHost {
  env?: string; local: boolean; ssh?: RawHostSsh;
  addresses: string[]; aliases: string[]; dockerContexts: string[]; kubeContexts: string[]; platform: string;
}
export interface RawEnvironment {
  host?: string; owner: DeployOwner; fromBranch?: string; domains: string[]; deployedVersionUrl?: string;
  deployedVersionPath: string; healthUrl?: string; imageTag: string; identity: "label" | "tag"; primary?: boolean;
  prodConfigGlobs: string[];
}
export interface RegistryCfg {
  hosts: Record<string, RawHost>;
  projects: Record<string, { environments?: Record<string, RawEnvironment> }>;
}

export interface DeploySshCfg { connectTimeoutSec: number; serverAliveSec: number; callTimeoutMs: number; maxResponseChars: number }
export interface HealthJudgeCfg {
  windows: number; windowMs: number; sampleMs: number; severeConsecutive: number; restartDelta: number;
  errorRateFactor: number; minRequests: number; absErrorRate: number; rollbackWindowMs: number; sampleGapRestart: number;
}
export interface OciCfg { timeoutMs: number; maxManifestBytes: number; maxConfigBytes: number }
export interface DeployCfg {
  enabled: boolean;
  /** S: an approved deploy not started by then expires. */
  startWithinMs: number;
  /** W: 0 = a proposal never expires. */
  proposalTtlMs: number;
  statusFreshMs: number; jobPollMs: number;
  /** N: 0 = no notice. */
  slowStepNoticeMs: number; unreachableNoticeMs: number;
  minFreeDiskMb: number; minShimVersion: string; workerBreakGlass: boolean; breakGlassMinReason: number;
  breakGlassConfirmMs: number; healthMinIntervalMs: number;
  /** The engine's own GET of an environment's public health URL and version URL (spec §8.5). */
  publicProbeTimeoutMs: number;
  /** N: 0 = off. */
  undeployedNoticeHours: number;
  samplesKeep: number;
  ssh: DeploySshCfg;
  heartbeat: { everyMs: number; unreachableAfter: number };
  verify: HealthJudgeCfg;
  logs: { maxLines: number; maxChars: number };
  oci: OciCfg;
  /** Registry host -> the NAMES of the env variables that hold the login; never the secret. */
  imageAuth: Record<string, { usernameEnv: string; tokenEnv: string }>;
  audit: { scanProjectEnvFiles: boolean; maxEnvFileBytes: number };
}

export const PROD_RULES_MODES = ["off", "observe", "enforce"] as const;
export type ProdRulesMode = (typeof PROD_RULES_MODES)[number];
/** `policy.prodReach` (plan v2 S.2, ADR-0095 amendment): a shell call that names one of `hosts` or `keys` asks the operator
 *  (fenced) in every folder except `exemptFolders`, whatever `prodRules` says. `sshIdentities` adds each ADR-0070 identity of
 *  `~/.claude/security/ssh-identities.json`: its key to `keys`, its folder to `exemptFolders`. Empty = today's behaviour. */
export interface ProdReachCfg { hosts: string[]; keys: string[]; exemptFolders: string[]; sshIdentities: boolean }
export interface PolicyCfg { prodRules: ProdRulesMode; prodShellFolders: string[]; observeEventEveryMs: number; browserTools: string[]; prodReach: ProdReachCfg }
export interface NeoEnvCfg { enabled: boolean }

export const DEFAULT_PROD_CONFIG_GLOBS: readonly string[] = [
  "**/docker-compose*.y*ml", "**/compose*.y*ml", "**/.env.prod*", "**/.env.production*", "**/Dockerfile*", "deploy/**", "infra/**", "k8s/**",
];

export const DEFAULT_DEPLOY_CFG: Readonly<DeployCfg> = {
  enabled: false, startWithinMs: 1_800_000, proposalTtlMs: 0, statusFreshMs: 600_000, jobPollMs: 10_000,
  slowStepNoticeMs: 1_800_000, unreachableNoticeMs: 900_000, minFreeDiskMb: 2048, minShimVersion: "1.0.0",
  workerBreakGlass: true, breakGlassMinReason: 20, breakGlassConfirmMs: 300_000, healthMinIntervalMs: 30_000, publicProbeTimeoutMs: 10_000,
  undeployedNoticeHours: 72, samplesKeep: 200,
  ssh: { connectTimeoutSec: 10, serverAliveSec: 15, callTimeoutMs: 120_000, maxResponseChars: 1_000_000 },
  heartbeat: { everyMs: 300_000, unreachableAfter: 3 },
  verify: {
    windows: 2, windowMs: 300_000, sampleMs: 30_000, severeConsecutive: 2, restartDelta: 1, errorRateFactor: 2,
    minRequests: 50, absErrorRate: 0.02, rollbackWindowMs: 300_000, sampleGapRestart: 3,
  },
  logs: { maxLines: 200, maxChars: 20_000 },
  oci: { timeoutMs: 20_000, maxManifestBytes: 4_194_304, maxConfigBytes: 4_194_304 },
  imageAuth: {},
  audit: { scanProjectEnvFiles: true, maxEnvFileBytes: 65_536 },
};

export const DEFAULT_PROD_REACH_CFG: Readonly<ProdReachCfg> = { hosts: [], keys: [], exemptFolders: [], sshIdentities: false };

export const DEFAULT_POLICY_CFG: Readonly<PolicyCfg> = {
  prodRules: "off", prodShellFolders: [], observeEventEveryMs: 3_600_000, prodReach: { ...DEFAULT_PROD_REACH_CFG },
  browserTools: ["mcp__playwright__browser_navigate", "mcp__playwright__browser_tabs", "mcp__chrome__navigate_page", "mcp__chrome__new_page"],
};

const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const sub = (v: unknown): Raw | undefined => (isObj(v) ? v : undefined);

/** One value: `undefined` is silently the default; a value that fails `ok` is the default plus one warning. */
function pick<T>(r: Raw, key: string, path: string, d: T, ok: (v: unknown) => v is T, why: string, warn: Warn): T {
  const v = r[key];
  if (v === undefined) return d;
  if (ok(v)) return v;
  warn(`config: ${path}.${key} ${why}; using the default`);
  return d;
}
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isInt0 = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isInt1 = (v: unknown): v is number => isInt0(v) && v >= 1;
const isRate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1;
const isFactor = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");
const NOTE = { bool: "must be true or false", int1: "must be a whole number of 1 or more", int0: "must be a whole number of 0 or more", str: "must be a non-empty text", list: "must be a list of non-empty texts" };

export function readDeployCfg(raw: unknown, warn: Warn): DeployCfg {
  const r = sub(raw) ?? {};
  const d = DEFAULT_DEPLOY_CFG;
  const p = "deploy";
  const b = (o: Raw, k: string, dv: boolean, path = p) => pick(o, k, path, dv, isBool, NOTE.bool, warn);
  const n1 = (o: Raw, k: string, dv: number, path = p) => pick(o, k, path, dv, isInt1, NOTE.int1, warn);
  const n0 = (o: Raw, k: string, dv: number, path = p) => pick(o, k, path, dv, isInt0, NOTE.int0, warn);
  const s = sub(r.ssh) ?? {}, h = sub(r.heartbeat) ?? {}, v = sub(r.verify) ?? {}, l = sub(r.logs) ?? {}, o = sub(r.oci) ?? {}, a = sub(r.audit) ?? {};
  return {
    enabled: b(r, "enabled", d.enabled),
    startWithinMs: n0(r, "startWithinMs", d.startWithinMs),
    proposalTtlMs: n0(r, "proposalTtlMs", d.proposalTtlMs),
    statusFreshMs: n1(r, "statusFreshMs", d.statusFreshMs),
    jobPollMs: n1(r, "jobPollMs", d.jobPollMs),
    slowStepNoticeMs: n0(r, "slowStepNoticeMs", d.slowStepNoticeMs),
    unreachableNoticeMs: n1(r, "unreachableNoticeMs", d.unreachableNoticeMs),
    minFreeDiskMb: n0(r, "minFreeDiskMb", d.minFreeDiskMb),
    minShimVersion: pick(r, "minShimVersion", p, d.minShimVersion, (x): x is string => typeof x === "string" && /^\d+\.\d+\.\d+$/.test(x), "must be a version like 1.0.0", warn),
    workerBreakGlass: b(r, "workerBreakGlass", d.workerBreakGlass),
    breakGlassMinReason: n0(r, "breakGlassMinReason", d.breakGlassMinReason),
    breakGlassConfirmMs: n1(r, "breakGlassConfirmMs", d.breakGlassConfirmMs),
    healthMinIntervalMs: n1(r, "healthMinIntervalMs", d.healthMinIntervalMs),
    publicProbeTimeoutMs: n1(r, "publicProbeTimeoutMs", d.publicProbeTimeoutMs),
    undeployedNoticeHours: n0(r, "undeployedNoticeHours", d.undeployedNoticeHours),
    samplesKeep: n1(r, "samplesKeep", d.samplesKeep),
    ssh: {
      connectTimeoutSec: n1(s, "connectTimeoutSec", d.ssh.connectTimeoutSec, "deploy.ssh"),
      serverAliveSec: n1(s, "serverAliveSec", d.ssh.serverAliveSec, "deploy.ssh"),
      callTimeoutMs: n1(s, "callTimeoutMs", d.ssh.callTimeoutMs, "deploy.ssh"),
      maxResponseChars: n1(s, "maxResponseChars", d.ssh.maxResponseChars, "deploy.ssh"),
    },
    heartbeat: { everyMs: n1(h, "everyMs", d.heartbeat.everyMs, "deploy.heartbeat"), unreachableAfter: n1(h, "unreachableAfter", d.heartbeat.unreachableAfter, "deploy.heartbeat") },
    verify: {
      windows: n1(v, "windows", d.verify.windows, "deploy.verify"),
      windowMs: n1(v, "windowMs", d.verify.windowMs, "deploy.verify"),
      sampleMs: n1(v, "sampleMs", d.verify.sampleMs, "deploy.verify"),
      severeConsecutive: n1(v, "severeConsecutive", d.verify.severeConsecutive, "deploy.verify"),
      restartDelta: n1(v, "restartDelta", d.verify.restartDelta, "deploy.verify"),
      errorRateFactor: pick(v, "errorRateFactor", "deploy.verify", d.verify.errorRateFactor, isFactor, "must be a number of 1 or more", warn),
      minRequests: n0(v, "minRequests", d.verify.minRequests, "deploy.verify"),
      absErrorRate: pick(v, "absErrorRate", "deploy.verify", d.verify.absErrorRate, isRate, "must be a number above 0 and at most 1", warn),
      rollbackWindowMs: n1(v, "rollbackWindowMs", d.verify.rollbackWindowMs, "deploy.verify"),
      sampleGapRestart: n1(v, "sampleGapRestart", d.verify.sampleGapRestart, "deploy.verify"),
    },
    logs: { maxLines: n1(l, "maxLines", d.logs.maxLines, "deploy.logs"), maxChars: n1(l, "maxChars", d.logs.maxChars, "deploy.logs") },
    oci: {
      timeoutMs: n1(o, "timeoutMs", d.oci.timeoutMs, "deploy.oci"),
      maxManifestBytes: n1(o, "maxManifestBytes", d.oci.maxManifestBytes, "deploy.oci"),
      maxConfigBytes: n1(o, "maxConfigBytes", d.oci.maxConfigBytes, "deploy.oci"),
    },
    imageAuth: readImageAuth(r.imageAuth, warn),
    audit: { scanProjectEnvFiles: b(a, "scanProjectEnvFiles", d.audit.scanProjectEnvFiles, "deploy.audit"), maxEnvFileBytes: n1(a, "maxEnvFileBytes", d.audit.maxEnvFileBytes, "deploy.audit") },
  };
}

function readImageAuth(raw: unknown, warn: Warn): DeployCfg["imageAuth"] {
  if (raw === undefined) return {};
  if (!isObj(raw)) { warn("config: deploy.imageAuth must be an object; using the default"); return {}; }
  const out: DeployCfg["imageAuth"] = {};
  for (const [registry, v] of Object.entries(raw)) {
    const e = sub(v);
    if (!registry.trim() || !e || !isStr(e.usernameEnv) || !isStr(e.tokenEnv)) {
      warn(`config: deploy.imageAuth.${registry} needs usernameEnv and tokenEnv (env variable names); entry dropped`);
      continue;
    }
    out[registry] = { usernameEnv: e.usernameEnv.trim(), tokenEnv: e.tokenEnv.trim() };
  }
  return out;
}

export function readPolicyCfg(raw: unknown, warn: Warn): PolicyCfg {
  const r = sub(raw) ?? {};
  const d = DEFAULT_POLICY_CFG;
  return {
    prodRules: pick(r, "prodRules", "policy", d.prodRules, (x): x is ProdRulesMode => (PROD_RULES_MODES as readonly unknown[]).includes(x), `must be one of ${PROD_RULES_MODES.join(", ")}`, warn),
    prodShellFolders: pick(r, "prodShellFolders", "policy", [...d.prodShellFolders], isStrList, NOTE.list, warn),
    observeEventEveryMs: pick(r, "observeEventEveryMs", "policy", d.observeEventEveryMs, isInt1, NOTE.int1, warn),
    browserTools: pick(r, "browserTools", "policy", [...d.browserTools], isStrList, NOTE.list, warn),
    prodReach: readProdReach(r.prodReach, warn),
  };
}

const isAbsList = (v: unknown): v is string[] => isStrList(v) && v.every((x) => isAbsolute(x) && !x.split("/").includes(".."));

/** `policy.prodReach`, key by key. Paths must be absolute, with no `..`. */
function readProdReach(raw: unknown, warn: Warn): ProdReachCfg {
  const r = sub(raw) ?? {};
  const d = DEFAULT_PROD_REACH_CFG;
  const p = "policy.prodReach";
  return {
    hosts: pick(r, "hosts", p, [...d.hosts], isStrList, NOTE.list, warn),
    keys: pick(r, "keys", p, [...d.keys], isAbsList, "must be a list of absolute paths", warn),
    exemptFolders: pick(r, "exemptFolders", p, [...d.exemptFolders], isAbsList, "must be a list of absolute paths", warn),
    sshIdentities: pick(r, "sshIdentities", p, d.sshIdentities, isBool, NOTE.bool, warn),
  };
}

/** `neoEnv.enabled`: only a real `true` turns it on. */
export function readNeoEnvCfg(raw: unknown): NeoEnvCfg {
  return { enabled: sub(raw)?.enabled === true };
}

/** Project `environments` (spec 4.1 / 13): defaults filled; an unknown environment name or a non-object entry is dropped. */
export function readEnvironmentsCfg(raw: unknown, warn: Warn, project = "?"): Record<string, RawEnvironment> {
  const out: Record<string, RawEnvironment> = {};
  if (raw === undefined) return out;
  if (!isObj(raw)) { warn(`config: projects.${project}.environments must be an object; ignored`); return out; }
  for (const [env, v] of Object.entries(raw)) {
    const path = `projects.${project}.environments.${env}`;
    if (!(ENVIRONMENTS as readonly string[]).includes(env)) { warn(`config: ${path}: unknown environment (use ${ENVIRONMENTS.join(", ")}); dropped`); continue; }
    if (!isObj(v)) { warn(`config: ${path} must be an object; dropped`); continue; }
    const opt = (k: string): string | undefined => pick<string | undefined>(v, k, path, undefined, isStr, NOTE.str, warn)?.trim();
    const primary = pick<boolean | undefined>(v, "primary", path, undefined, isBool, NOTE.bool, warn);
    const host = opt("host"), fromBranch = opt("fromBranch"), deployedVersionUrl = opt("deployedVersionUrl"), healthUrl = opt("healthUrl");
    out[env] = {
      ...(host ? { host } : {}),
      owner: pick<DeployOwner>(v, "owner", path, "external", (x): x is DeployOwner => x === "external" || x === "neo", 'must be "external" or "neo"', warn),
      ...(fromBranch ? { fromBranch } : {}),
      domains: pick(v, "domains", path, [] as string[], isStrList, NOTE.list, warn),
      ...(deployedVersionUrl ? { deployedVersionUrl } : {}),
      deployedVersionPath: opt("deployedVersionPath") ?? "version",
      ...(healthUrl ? { healthUrl } : {}),
      imageTag: opt("imageTag") ?? "{sha}",
      identity: pick<"label" | "tag">(v, "identity", path, "label", (x): x is "label" | "tag" => x === "label" || x === "tag", 'must be "label" or "tag"', warn),
      ...(primary !== undefined ? { primary } : {}),
      prodConfigGlobs: pick(v, "prodConfigGlobs", path, [...DEFAULT_PROD_CONFIG_GLOBS], isStrList, NOTE.list, warn),
    };
  }
  return out;
}

/** Why a key path is refused, or undefined when it is fine. Plain text for the operator. */
export function keyPathProblem(key: unknown): string | undefined {
  if (typeof key !== "string" || !key.trim()) return "is empty";
  if (key.includes("\0")) return "has a NUL character";
  if (key.startsWith("~") || key.includes("~/")) return "must be a full path; ~ is not expanded";
  if (!isAbsolute(key)) return "must be an absolute path";
  if (key.split("/").includes("..")) return "must not contain ..";
  let real: string;
  try { real = realpathSync(key); } catch { return undefined; } // not there yet: nothing to follow
  if (real !== key && basename(dirname(real)) !== ".ssh") return "is a link that leads out of the .ssh folder";
  return undefined;
}

const hostList = (v: Raw, k: string, path: string, warn: Warn) => pick(v, k, path, [] as string[], isStrList, NOTE.list, warn);

/** Config `hosts` (spec 4.1). A host with a refused key path is dropped; the other rules are the registry's (T5). */
export function readHostsCfg(raw: unknown, warn: Warn): Record<string, RawHost> {
  const out: Record<string, RawHost> = {};
  if (raw === undefined) return out;
  if (!isObj(raw)) { warn("config: hosts must be an object; ignored"); return out; }
  for (const [name, v] of Object.entries(raw)) {
    const path = `hosts.${name}`;
    if (!isObj(v)) { warn(`config: ${path} must be an object; dropped`); continue; }
    const local = pick(v, "local", path, false, isBool, NOTE.bool, warn);
    const env = pick<string | undefined>(v, "env", path, undefined, isStr, NOTE.str, warn);
    let ssh: RawHostSsh | undefined;
    const s = sub(v.ssh);
    if (s) {
      const problem = s.key === undefined ? undefined : keyPathProblem(s.key);
      if (problem) { warn(`config: ${path}.ssh.key ${problem}; host dropped`); continue; }
      const sp = `${path}.ssh`;
      const address = pick<string | undefined>(s, "address", sp, undefined, isStr, NOTE.str, warn);
      const hostKey = pick<string | undefined>(s, "hostKey", sp, undefined, isStr, NOTE.str, warn);
      const key = typeof s.key === "string" ? s.key : undefined;
      ssh = {
        ...(address ? { address } : {}),
        port: pick(s, "port", sp, 22, (x): x is number => isInt1(x) && x <= 65535, "must be a port from 1 to 65535", warn),
        user: pick(s, "user", sp, "neo-deploy", isStr, NOTE.str, warn),
        ...(key ? { key } : {}), ...(hostKey ? { hostKey } : {}),
      };
    }
    out[name] = {
      ...(env ? { env } : {}), local, ...(ssh ? { ssh } : {}),
      addresses: hostList(v, "addresses", path, warn), aliases: hostList(v, "aliases", path, warn),
      dockerContexts: hostList(v, "dockerContexts", path, warn), kubeContexts: hostList(v, "kubeContexts", path, warn),
      platform: pick(v, "platform", path, "linux/amd64", isStr, NOTE.str, warn),
    };
  }
  return out;
}

/** The registry's input: hosts plus each project's environments, from the loaded config. */
export function registryCfgOf(cfg: { hosts?: Record<string, RawHost>; projects?: Record<string, { environments?: Record<string, RawEnvironment> }> }): RegistryCfg {
  const projects: RegistryCfg["projects"] = {};
  for (const [name, p] of Object.entries(cfg.projects ?? {})) if (p.environments) projects[name] = { environments: p.environments };
  return { hosts: cfg.hosts ?? {}, projects };
}
