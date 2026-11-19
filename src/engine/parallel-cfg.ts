// W8 dormant parallel-main and batch config (ADR-0109). Pure readers: invalid fields retain
// their own defaults with one warning; warnings never include raw values or map keys.
type Raw = Record<string, unknown>;
type Warn = (message: string) => void;

export interface CheckResourcesCfg { memoryMb: number; cpus: number; pids: number; tmpMb: number }
/** Namespace ids; an explicit rootless mapping must still produce the engine's host ownership. */
export interface ContainerIdentityCfg { uid: number; gid: number }
export interface WorkspaceFetchCfg {
  fetchTimeoutMs: number; maxFetchBytes: number; maxFetchMetadataBytes: number;
  maxFetchTrustBytes: number; maxFetchAddresses: number; maxFetchRedirects: number; maxFetchOutputChars: number;
}
export interface WorkspaceToolsCfg extends WorkspaceFetchCfg {
  maxFileBytes: number; maxSearchHits: number; maxSearchEntries: number;
  maxSearchBytes: number; maxSearchArgBytes: number; maxSearchOutputChars: number;
  maxOpenSearchFiles: number; maxSearchBatches: number; maxHostOpenSearchFiles: number;
  searchTimeoutMs: number; maxSearchPatternChars: number; searchExcludeDirs: string[];
  maxPathChars: number; maxPaths: number; maxHelperPaths: number;
  maxCommitMessageChars: number; maxHelperBriefChars: number; maxCheckIdChars: number; maxUrlChars: number;
}
export const DEFAULT_WORKSPACE_TOOLS_CFG: Readonly<WorkspaceToolsCfg> = {
  fetchTimeoutMs: 30000, maxFetchBytes: 1048576, maxFetchMetadataBytes: 16384,
  maxFetchTrustBytes: 4194304, maxFetchAddresses: 64, maxFetchRedirects: 5, maxFetchOutputChars: 1064960,
  maxFileBytes: 1048576, maxSearchHits: 200, maxSearchEntries: 10000,
  maxSearchBytes: 16777216, maxSearchArgBytes: 65536, maxSearchOutputChars: 200000,
  maxOpenSearchFiles: 64, maxSearchBatches: 64, maxHostOpenSearchFiles: 256,
  searchTimeoutMs: 10000, maxSearchPatternChars: 2000,
  searchExcludeDirs: ['node_modules', '.cache', '.bun', '.next', 'coverage'],
  maxPathChars: 4096, maxPaths: 200, maxHelperPaths: 200,
  maxCommitMessageChars: 4000, maxHelperBriefChars: 16000, maxCheckIdChars: 128, maxUrlChars: 4096,
};
export interface ParallelCfg {
  maxSlotsPerProject: number;
  portRange: [number, number];
  portsPerSlot: number;
  /** Maximum pending order finalizations recovered per pass; pacing, never a work deadline. */
  recoveryFinalizationsPerPass: number;
  recoveryConsumersPerPass: number;
  /** Explicit local socket authority; unset disables executor, with no ambient fallback. */
  localDockerHost?: string;
  /** Absent uses the actual engine uid/gid, never the image USER. */
  containerIdentity?: ContainerIdentityCfg;
  maxBundleBytes: number;
  tools: WorkspaceToolsCfg;
  /** Project names are resolved later; a missing image means isolated checks are unavailable. */
  checkImages: Record<string, string>;
  checkResources: CheckResourcesCfg;
  /** Engine-owned root for private checkouts and their scratch. Unset: no W8 workspace resources are composed. */
  ownedRoot?: string;
  /** Absolute host binaries and the engine-owned Docker config and Git HOME the executor and the probes use.
   *  Unset: that probe reads false (no PATH lookup, no ambient fallback). */
  gitBinary?: string;
  dockerBinary?: string;
  dockerConfigDir?: string;
  gitHome?: string;
  /** Bounds of one control command (a probe, a hook-facts read, a bundle step). */
  controlTimeoutMs: number;
  maxOutputChars: number;
  /** How long one launch-probe result stays fresh; an older result reads false until a new probe ends. */
  probeTtlMs: number;
}
export interface DispatchManyCfg {
  reconcileBatchesPerPass: number;
  maxContinuationDepth: number;
  maxEvidenceRefsPerChild: number;
  maxChildEvidenceChars: number;
  enabled: boolean;
  maxChildren: number;
  requestKeyMaxChars: number;
  maxBriefChars: number;
  maxEvidenceChars: number;
}

export const DEFAULT_PARALLEL_CFG: Readonly<ParallelCfg> = {
  maxSlotsPerProject: 8, portRange: [40000, 49999], portsPerSlot: 4, recoveryFinalizationsPerPass: 100, recoveryConsumersPerPass: 100, maxBundleBytes: 268435456,
  tools: { ...DEFAULT_WORKSPACE_TOOLS_CFG, searchExcludeDirs: [...DEFAULT_WORKSPACE_TOOLS_CFG.searchExcludeDirs] }, checkImages: {},
  checkResources: { memoryMb: 1024, cpus: 1, pids: 256, tmpMb: 256 },
  controlTimeoutMs: 30000, maxOutputChars: 1048576, probeTtlMs: 60000,
};
export const DEFAULT_DISPATCH_MANY_CFG: Readonly<DispatchManyCfg> = {
  reconcileBatchesPerPass: 100, maxContinuationDepth: 1000, maxEvidenceRefsPerChild: 20, maxChildEvidenceChars: 2000,
  enabled: false, maxChildren: 8, requestKeyMaxChars: 128, maxBriefChars: 16000, maxEvidenceChars: 24000,
};

const isObj = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt1 = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isPositive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= Number.MAX_SAFE_INTEGER;
function object(raw: unknown, path: string, warn: Warn): Raw {
  if (raw === undefined) return {};
  if (isObj(raw)) return raw;
  warn(`config: ${path} must be an object; using the default`);
  return {};
}
function pick<T>(r: Raw, key: string, path: string, fallback: T, valid: (v: unknown) => v is T, why: string, warn: Warn): T {
  const value = r[key];
  if (value === undefined) return fallback;
  if (valid(value)) return value;
  warn(`config: ${path}.${key} ${why}; using the default`);
  return fallback;
}
const INTEGER = "must be a positive safe whole number";
/** An absolute, already normal host path (not the root). */
export const isHostPath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && v !== "/"
  && !/[\0\r\n]/.test(v) && !v.endsWith("/") && !v.split("/").slice(1).some((part) => part === "" || part === "." || part === "..");
const isPortRange = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2
  && v.every((p: unknown) => isInt1(p) && p >= 1024 && p <= 65535) && v[0] <= v[1];

/** Explicit registry + repository + lowercase sha256 digest. No URL, credentials or tag. */
function isCheckImage(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const match = /^([^/]+)\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)@sha256:[a-f0-9]{64}$/.exec(v);
  if (!match || match[0] !== v) return false;
  const registry = match[1]!;
  const hostPort = /^([a-z0-9]+(?:[.-][a-z0-9]+)*)(?::([0-9]+))?$/.exec(registry);
  if (!hostPort) return false;
  const host = hostPort[1]!, port = hostPort[2];
  if (!host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return false;
  return (host === "localhost" || host.includes(".") || port !== undefined)
    && (port === undefined || (Number(port) >= 1 && Number(port) <= 65535));
}

/** Deliberately do not URL-normalize: path aliases, encoding and authority must not be accepted.
 * Runtime validation separately proves the socket is local, owned and outside project control. */
export function isLocalDockerHost(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const match = /^unix:\/\/\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.exec(v);
  return match?.[0] === v
    && !v.slice("unix:///".length).split("/").some((part) => part === "." || part === "..");
}

export function isContainerIdentity(v: unknown): v is ContainerIdentityCfg {
  const id = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 0xffffffff;
  return isObj(v) && Object.keys(v).length === 2 && Object.hasOwn(v, "uid") && Object.hasOwn(v, "gid") && id(v.uid) && id(v.gid);
}

export function readParallelCfg(raw: unknown, warn: Warn): ParallelCfg {
  const r = object(raw, "parallel", warn), d = DEFAULT_PARALLEL_CFG;
  const resources = object(r.checkResources, "parallel.checkResources", warn);
  const toolLimits = object(r.tools, "parallel.tools", warn);
  const localDockerHost = pick(r, "localDockerHost", "parallel", undefined as string | undefined,
    isLocalDockerHost, "must be an explicit local unix:///absolute/socket URI", warn);
  const containerIdentity = pick(r, "containerIdentity", "parallel", undefined as ContainerIdentityCfg | undefined,
    isContainerIdentity, "must contain uid and gid as nonnegative UInt32 ids excluding the reserved sentinel", warn);
  const images = object(r.checkImages, "parallel.checkImages", warn);
  const checkImages = Object.fromEntries(Object.entries(images).filter(([, value]) => {
    if (isCheckImage(value)) return true;
    warn("config: parallel.checkImages entry must be a fully qualified digest reference without a tag or credentials; using the default");
    return false;
  })) as Record<string, string>;
  const range = pick(r, "portRange", "parallel", d.portRange, isPortRange, "must be two ordered ports in 1024…65535", warn);
  const paths: Partial<Record<"ownedRoot" | "gitBinary" | "dockerBinary" | "dockerConfigDir" | "gitHome", string>> = {};
  for (const key of ["ownedRoot", "gitBinary", "dockerBinary", "dockerConfigDir", "gitHome"] as const) {
    const value = pick(r, key, "parallel", undefined as string | undefined, isHostPath, "must be an absolute normal path", warn);
    if (value !== undefined) paths[key] = value;
  }
  return {
    maxSlotsPerProject: pick(r, "maxSlotsPerProject", "parallel", d.maxSlotsPerProject, isInt1, INTEGER, warn),
    // Labels are container-internal and reusable; a range too small for one block refuses placement.
    portRange: [...range],
    portsPerSlot: pick(r, "portsPerSlot", "parallel", d.portsPerSlot, isInt1, INTEGER, warn),
    recoveryConsumersPerPass: pick(r, "recoveryConsumersPerPass", "parallel", d.recoveryConsumersPerPass, isInt1, INTEGER, warn),
    recoveryFinalizationsPerPass: pick(r, "recoveryFinalizationsPerPass", "parallel", d.recoveryFinalizationsPerPass, isInt1, INTEGER, warn),
    ...(localDockerHost === undefined ? {} : { localDockerHost }),
    ...(containerIdentity === undefined ? {} : { containerIdentity: { ...containerIdentity } }),
    maxBundleBytes: pick(r, "maxBundleBytes", "parallel", d.maxBundleBytes, isInt1, INTEGER, warn),
    tools: readWorkspaceToolsCfg(toolLimits, warn),
    checkImages,
    checkResources: {
      memoryMb: pick(resources, "memoryMb", "parallel.checkResources", d.checkResources.memoryMb, isInt1, INTEGER, warn),
      cpus: pick(resources, "cpus", "parallel.checkResources", d.checkResources.cpus, isPositive, "must be a positive finite bounded number", warn),
      pids: pick(resources, "pids", "parallel.checkResources", d.checkResources.pids, isInt1, INTEGER, warn),
      tmpMb: pick(resources, "tmpMb", "parallel.checkResources", d.checkResources.tmpMb, isInt1, INTEGER, warn),
    },
    ...paths,
    controlTimeoutMs: pick(r, "controlTimeoutMs", "parallel", d.controlTimeoutMs, isInt1, INTEGER, warn),
    maxOutputChars: pick(r, "maxOutputChars", "parallel", d.maxOutputChars, isInt1, INTEGER, warn),
    probeTtlMs: pick(r, "probeTtlMs", "parallel", d.probeTtlMs, isInt1, INTEGER, warn),
  };
}

/** Pure independent tool bounds. Exclusions are extra omissions, never an override of secret/Git fences. */
export function readWorkspaceToolsCfg(raw: unknown, warn: Warn): WorkspaceToolsCfg {
  const r = object(raw, 'parallel.tools', warn), d = DEFAULT_WORKSPACE_TOOLS_CFG;
  const result: WorkspaceToolsCfg = {...d, searchExcludeDirs: [...d.searchExcludeDirs]};
  const positiveFields = ['maxFileBytes', 'maxSearchHits', 'maxSearchEntries', 'maxSearchBytes',
    'maxSearchArgBytes', 'maxSearchOutputChars', 'maxOpenSearchFiles', 'maxSearchBatches', 'maxHostOpenSearchFiles', 'maxSearchPatternChars', 'maxPathChars', 'maxPaths',
    'maxFetchBytes', 'maxFetchMetadataBytes', 'maxFetchTrustBytes', 'maxFetchAddresses', 'maxFetchOutputChars',
    'maxHelperPaths', 'maxCommitMessageChars', 'maxHelperBriefChars', 'maxCheckIdChars', 'maxUrlChars'] as const;
  for (const key of positiveFields) result[key] = pick(r, key, 'parallel.tools', d[key], isInt1, INTEGER, warn);
  for (const key of ['fetchTimeoutMs','maxFetchRedirects'] as const) result[key] = pick(r,key,'parallel.tools',d[key],
    (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
    'must be a nonnegative safe whole number',warn);
  result.searchTimeoutMs = pick(r, 'searchTimeoutMs', 'parallel.tools', d.searchTimeoutMs,
    (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
    'must be a nonnegative safe whole number', warn);
  const names = pick(r, 'searchExcludeDirs', 'parallel.tools', d.searchExcludeDirs,
    (v): v is string[] => Array.isArray(v) && v.every(name => typeof name === 'string'
      && /^[A-Za-z0-9_.-]+$/.test(name) && name !== '.' && name !== '..'),
    'must be a list of directory basenames', warn);
  result.searchExcludeDirs = [...new Set(names)];
  return result;
}

/** This reader does not discover/create projects or resolve aliases; the project resolver owns that. */
export function readParallelSlots(raw: unknown, cfg: ParallelCfg, warn: Warn): Record<string, number> {
  return Object.fromEntries(Object.entries(object(raw, "parallelSlots", warn)).map(([project, value]) => {
    if (isInt1(value) && value <= cfg.maxSlotsPerProject) return [project, value];
    warn("config: parallelSlots entry must be a positive whole number within parallel.maxSlotsPerProject; using the default of 1");
    return [project, 1];
  }));
}

export function readDispatchManyCfg(raw: unknown, warn: Warn): DispatchManyCfg {
  const r = object(raw, "dispatchMany", warn), d = DEFAULT_DISPATCH_MANY_CFG;
  return {
    reconcileBatchesPerPass: pick(r, "reconcileBatchesPerPass", "dispatchMany", d.reconcileBatchesPerPass, isInt1, INTEGER, warn),
    maxContinuationDepth: pick(r, "maxContinuationDepth", "dispatchMany", d.maxContinuationDepth, isInt1, INTEGER, warn),
    maxEvidenceRefsPerChild: pick(r, "maxEvidenceRefsPerChild", "dispatchMany", d.maxEvidenceRefsPerChild, isInt1, INTEGER, warn),
    maxChildEvidenceChars: pick(r, "maxChildEvidenceChars", "dispatchMany", d.maxChildEvidenceChars, isInt1, INTEGER, warn),
    enabled: pick(r, "enabled", "dispatchMany", d.enabled, (v): v is boolean => typeof v === "boolean", "must be true or false", warn),
    maxChildren: pick(r, "maxChildren", "dispatchMany", d.maxChildren, isInt1, INTEGER, warn),
    requestKeyMaxChars: pick(r, "requestKeyMaxChars", "dispatchMany", d.requestKeyMaxChars, isInt1, INTEGER, warn),
    maxBriefChars: pick(r, "maxBriefChars", "dispatchMany", d.maxBriefChars, isInt1, INTEGER, warn),
    maxEvidenceChars: pick(r, "maxEvidenceChars", "dispatchMany", d.maxEvidenceChars, isInt1, INTEGER, warn),
  };
}
