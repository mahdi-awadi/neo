// The one registry of hosts and environments (ADR-0095, W5 spec 3.3 and 4; W6.1 joins it as `catalog?`, never set by W5).
// Pure over the engine's own config plus an injected secret-path check: it reads no file and never looks in a project
// folder, so nothing a project says can change where prod is, who owns a target or which names are production.
// Each rule of spec 4.2 drops exactly one bad entry and adds one line to problems(). There is no setter: every value handed
// out is a frozen entry or a fresh copy, so a caller cannot change what the registry says (AC 6.1.2).
import type { Ledger } from "./ledger";
import type { CatalogEntry } from "./catalog";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { RawEnvironment, RawHost, RegistryCfg } from "./deploy-cfg";
import { buildGraph, EMPTY_GRAPH, type AcceptedCatalog, type ProjectGraph } from "./project-graph";
import { ENVIRONMENTS, type DeployTarget, type Environment, type HostEntry } from "./deploy-types";

export interface EndpointSet {
  /** Lower-case host names and IPs of staging and prod hosts and environment domains, with what they belong to. */
  names: Map<string, { env: Environment; host?: string; project?: string }>;
  /** "*.example.com" entries of staging and prod environments, as suffixes ".example.com". */
  suffixes: Array<{ suffix: string; env: Environment; project?: string }>;
  dockerContexts: Map<string, Environment>;
  kubeContexts: Map<string, Environment>;
}
export type DomainResolution =
  | { kind: "unique"; project: string; env: Environment }
  | { kind: "ambiguous" | "unknown" };

export interface ProjectRegistry {
  localEnv(): "dev" | "staging";
  hosts(): readonly HostEntry[];
  host(name: string): HostEntry | undefined;
  targets(project: string): readonly DeployTarget[];
  target(project: string, env: Environment): DeployTarget | undefined;
  primaryEnv(project: string): Environment | undefined;
  /** Resolve a configured domain across all environments, including dev. */
  resolveDomain(name: string): DomainResolution;
  endpoints(): EndpointSet;
  /** Config entries that were dropped, in plain words. */
  problems(): readonly string[];
  /** The project graph over the accepted catalogue entries (W6). Empty without a catalogue reader; rebuilt only when the accepted set changes. */
  graph(): ProjectGraph;
}

/** Lower case, no brackets, no trailing dot: the one form a host name or IP is compared in. */
export function normalizeHostName(s: string): string {
  return s.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

const HOST_KEY_TYPES: ReadonlySet<string> = new Set(
  ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"],
);
const RANK: Record<Environment, number> = { dev: 0, staging: 1, prod: 2 };
const NAME_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
/** An ssh login name: no leading "-" (it would be read as an ssh option), no spaces or shell characters. */
const SSH_USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const IPV6_RE = /^[0-9a-f:.]+$/;
const isEnv = (s: unknown): s is Environment => typeof s === "string" && (ENVIRONMENTS as readonly string[]).includes(s);
const isHostName = (n: string): boolean => NAME_RE.test(n) || (n.includes(":") && IPV6_RE.test(n));

function hostKeyOk(k: string): boolean {
  const parts = k.trim().split(/\s+/);
  return parts.length === 2 && HOST_KEY_TYPES.has(parts[0]!) && /^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]!);
}

export function createProjectRegistry(
  cfg: RegistryCfg, d: {
    workRoot: string; isSecretPath: (p: string) => boolean;
    catalogs?: () => readonly AcceptedCatalog[]; projectExists?: (name: string) => boolean;
  },
): ProjectRegistry {
  const problems: string[] = [];
  const bad = (m: string): void => { problems.push(m); };

  // --- hosts (rules 1 to 4)
  const hosts = new Map<string, HostEntry>();
  let localName: string | undefined;
  function buildHost(name: string, h: RawHost): HostEntry | undefined {
    const env = h.env;
    if (!isEnv(env)) { bad(`host ${name}: env must be dev, staging or prod; dropped`); return undefined; }
    const base = {
      name, env, addresses: [...h.addresses], aliases: [...h.aliases],
      dockerContexts: [...h.dockerContexts], kubeContexts: [...h.kubeContexts], platform: h.platform,
    };
    if (h.local) {
      if (env === "prod") { bad(`host ${name}: a local host cannot be prod (no worker runs where customers are); dropped`); return undefined; }
      return { ...base, local: true };
    }
    const s = h.ssh;
    if (!s?.address || !s.key || !s.hostKey) { bad(`host ${name}: a remote host needs ssh.address, ssh.key and ssh.hostKey; dropped`); return undefined; }
    if (!SSH_USER.test(s.user)) { bad(`host ${name}: ssh.user must be a plain account name (letters, digits, . _ -; no leading -); dropped`); return undefined; }
    if (!isAbsolute(s.key) || s.key.split("/").includes("..")) { bad(`host ${name}: ssh.key must be a full path; dropped`); return undefined; }
    if (!d.isSecretPath(s.key)) { bad(`host ${name}: ssh.key is not a path the secret guard protects (use a file directly in a .ssh folder, or a key-file name); dropped`); return undefined; }
    if (!hostKeyOk(s.hostKey)) { bad(`host ${name}: ssh.hostKey must be "<type> <base64>" with a known key type; dropped`); return undefined; }
    return { ...base, local: false, ssh: { address: s.address, port: s.port, user: s.user, key: s.key, hostKey: s.hostKey.trim() } };
  }
  for (const [name, h] of Object.entries(cfg.hosts)) {
    const entry = buildHost(name, h);
    if (!entry) continue;
    if (entry.local) {
      if (localName) { bad(`host ${name}: a second local host (${localName} is already local); dropped`); continue; }
      localName = name;
    }
    hosts.set(name, entry);
  }

  // --- environments (rules 5 to 8)
  const envs = new Map<string, Map<Environment, RawEnvironment>>();
  for (const [project, p] of Object.entries(cfg.projects)) {
    const kept = new Map<Environment, RawEnvironment>();
    const hostUsedBy = new Map<string, Environment>();
    // Stricter first, so rule 11 keeps the stricter environment and drops the weaker one, whatever the config order.
    const listed = Object.entries(p.environments ?? {}).sort(([a], [b]) => (isEnv(b) ? RANK[b] : -1) - (isEnv(a) ? RANK[a] : -1));
    for (const [envName, e] of listed) {
      if (!isEnv(envName)) { bad(`project ${project}: unknown environment ${envName}; dropped`); continue; }
      const at = `project ${project} environment ${envName}`;
      const host = e.host ? hosts.get(e.host) : undefined;
      if (!host) { bad(`${at}: host ${e.host ?? "(none)"} is not a known host; dropped`); continue; }
      if (envName === "prod" && host.env !== "prod") { bad(`${at}: a prod environment needs a prod host (${host.name} is ${host.env}); dropped`); continue; }
      if (envName === "staging" && host.env === "dev") { bad(`${at}: a staging environment needs a staging or prod host (${host.name} is dev); dropped`); continue; }
      if (host.local && envName !== "dev") { bad(`${at}: only a dev environment may use the local host; dropped`); continue; }
      if (host.local && e.owner === "neo") { bad(`${at}: owner "neo" is refused on the local host; dropped`); continue; }
      if (!/\{sha7?\}/.test(e.imageTag)) { bad(`${at}: imageTag must contain {sha} or {sha7}; dropped`); continue; }
      // rule 11: the shim knows only the project name, so a second environment of one project on one host would replace the first one's containers
      const taken = hostUsedBy.get(host.name);
      if (taken) { bad(`${at}: host ${host.name} already has the ${taken} environment of this project (one environment per project per host); dropped`); continue; }
      hostUsedBy.set(host.name, envName);
      const domains: string[] = [];
      for (const raw of e.domains) {
        const n = normalizeHostName(raw);
        const wild = n.startsWith("*.");
        const bare = wild ? n.slice(2) : n;
        if (!isHostName(bare) || (wild && bare.includes(":"))) { bad(`${at}: domain ${raw} is not a host name or *.host name; dropped`); continue; }
        domains.push(n);
      }
      kept.set(envName, { ...e, domains });
    }
    envs.set(project, kept);
  }
  // rule 7: a staging/prod wildcard may not cover any project's dev domain
  const devDomains = [...envs.values()].flatMap((m) => m.get("dev")?.domains ?? []).map((x) => (x.startsWith("*.") ? x.slice(1) : x));
  for (const [project, m] of envs) {
    for (const [envName, e] of m) {
      if (envName === "dev") continue;
      e.domains = e.domains.filter((x) => {
        if (!x.startsWith("*.")) return true;
        const suffix = x.slice(1);
        const hit = devDomains.find((dd) => dd.endsWith(suffix) && dd !== suffix);
        if (hit) bad(`project ${project} environment ${envName}: wildcard ${x} would cover the dev name ${hit}; dropped`);
        return !hit;
      });
    }
  }

  // --- derived views
  // rule 10: the marked environment, else prod, else the only one, else none
  const primaryOf = (project: string): Environment | undefined => {
    const m = envs.get(project);
    if (!m || m.size === 0) return undefined;
    const marked = [...m].find(([, e]) => e.primary === true);
    if (marked) return marked[0];
    if (m.has("prod")) return "prod";
    return m.size === 1 ? [...m.keys()][0] : undefined;
  };
  const folderOf = (project: string): string => (isAbsolute(project) ? project : join(d.workRoot, project));
  const targetsOf = (project: string): DeployTarget[] => {
    const m = envs.get(project);
    if (!m) return [];
    const primary = primaryOf(project);
    return [...m]
      .sort(([a], [b]) => RANK[b] - RANK[a])
      .map(([env, e]): DeployTarget => ({
        project, folder: folderOf(project), env, host: e.host!, owner: e.owner, primary: env === primary,
        ...(e.fromBranch ? { fromBranch: e.fromBranch } : {}),
        domains: [...e.domains],
        ...(e.deployedVersionUrl ? { deployedVersionUrl: e.deployedVersionUrl } : {}),
        deployedVersionPath: e.deployedVersionPath,
        ...(e.healthUrl ? { healthUrl: e.healthUrl } : {}),
        imageTag: e.imageTag, identity: e.identity, prodConfigGlobs: [...e.prodConfigGlobs],
      }));
  };
  const domainBindings = [...envs].flatMap(([project, environments]) =>
    [...environments].map(([env, config]) => ({ project, env, domains: config.domains })));
  function resolveDomain(raw: string): DomainResolution {
    const name = normalizeHostName(raw);
    if (!isHostName(name)) return { kind: "unknown" };
    let result: DomainResolution = { kind: "unknown" };
    for (const { project, env, domains } of domainBindings) {
      if (!domains.some(domain => domain === name || (domain.startsWith("*.") && name.endsWith(domain.slice(1))))) continue;
      if (result.kind === "unique") return { kind: "ambiguous" };
      result = { kind: "unique", project, env };
    }
    return result;
  }

  const endpoints: EndpointSet = { names: new Map(), suffixes: [], dockerContexts: new Map(), kubeContexts: new Map() };
  const addName = (n: string, v: { env: Environment; host?: string; project?: string }): void => {
    const k = normalizeHostName(n);
    const old = endpoints.names.get(k);
    if (!old || RANK[v.env] > RANK[old.env]) endpoints.names.set(k, v); // the stricter env wins
  };
  for (const h of hosts.values()) {
    if (h.env === "dev") continue;
    for (const n of [h.name, h.ssh?.address, ...h.addresses, ...h.aliases]) if (n) addName(n, { env: h.env, host: h.name });
    for (const c of h.dockerContexts) endpoints.dockerContexts.set(c, h.env);
    for (const c of h.kubeContexts) endpoints.kubeContexts.set(c, h.env);
  }
  for (const [project, m] of envs) {
    for (const [env, e] of m) {
      if (env === "dev") continue;
      for (const x of e.domains) {
        if (x.startsWith("*.")) endpoints.suffixes.push({ suffix: x.slice(1), env, project });
        else addName(x, { env, host: e.host!, project });
      }
    }
  }

  const urlHost = (u: string | undefined): string | undefined => {
    if (!u) return undefined;
    try { return new URL(u).hostname || undefined; } catch { return undefined; }
  };
  for (const [project, m] of envs) {
    for (const [env, e] of m) {
      if (env === "dev") continue;
      for (const u of [e.deployedVersionUrl, e.healthUrl]) {
        const n = urlHost(u);
        if (n) addName(n, { env, host: e.host!, project });
      }
    }
  }

  const frozenProblems: readonly string[] = Object.freeze([...problems]);
  for (const h of hosts.values()) {
    for (const a of [h.addresses, h.aliases, h.dockerContexts, h.kubeContexts]) Object.freeze(a);
    if (h.ssh) Object.freeze(h.ssh);
    Object.freeze(h);
  }
  const frozenHosts: readonly HostEntry[] = Object.freeze([...hosts.values()]);
  const freezeTarget = (t: DeployTarget): DeployTarget => {
    Object.freeze(t.domains);
    Object.freeze(t.prodConfigGlobs);
    return Object.freeze(t);
  };
  const endpointsCopy = (): EndpointSet => ({
    names: new Map([...endpoints.names].map(([k, v]) => [k, Object.freeze({ ...v })])),
    suffixes: Object.freeze(endpoints.suffixes.map((x) => Object.freeze({ ...x }))) as EndpointSet["suffixes"],
    dockerContexts: new Map(endpoints.dockerContexts),
    kubeContexts: new Map(endpoints.kubeContexts),
  });
  const local = localName ? hosts.get(localName) : undefined;
  const projectExists = d.projectExists ?? ((name: string): boolean => {
    try { return !isAbsolute(name) && !name.includes("..") && existsSync(join(d.workRoot, name)); } catch { return false; }
  });
  let memo: ProjectGraph = EMPTY_GRAPH;
  let memoStamp = EMPTY_GRAPH.stamp();
  const graph = (): ProjectGraph => {
    if (!d.catalogs) return EMPTY_GRAPH;
    let rows: readonly AcceptedCatalog[];
    try { rows = d.catalogs(); } catch { return EMPTY_GRAPH; } // fail closed: no reader, no graph
    const stamp = [...rows].map((r) => `${r.project}:${r.hash}`).sort().join("\n");
    if (stamp !== memoStamp) { memo = buildGraph(rows, { projectExists }); memoStamp = stamp; }
    return memo;
  };
  return Object.freeze({
    graph,
    localEnv: (): "dev" | "staging" => (local?.env === "staging" ? "staging" : "dev"),
    hosts: () => frozenHosts,
    host: (name: string) => hosts.get(name),
    targets: (project: string) => Object.freeze(targetsOf(project).map(freezeTarget)),
    target: (project: string, env: Environment) => { const t = targetsOf(project).find((x) => x.env === env); return t ? freezeTarget(t) : undefined; },
    primaryEnv: primaryOf,
    resolveDomain,
    endpoints: endpointsCopy,
    problems: () => frozenProblems,
  });
}

/** The ledger's accepted catalogue versions in the graph's shape (a removal has no entry and is dropped). */
export function acceptedCatalogsOf(ledger: Pick<Ledger, "acceptedCatalogs">): AcceptedCatalog[] {
  return ledger.acceptedCatalogs().flatMap((r) => (r.entry && r.acceptedAt !== undefined
    ? [{ project: r.project, folder: r.folder, hash: r.hash, entry: r.entry as CatalogEntry, acceptedAt: r.acceptedAt }] : []));
}
