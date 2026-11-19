/**
 * `/audit` (W5, ADR-0095; spec §12.5): the dev side of the secrets rule. It reads file modes, owners and JSON
 * config and answers one line per stable check. It never prints, returns or records a secret value: a key
 * file's content is never read, a project dotenv file is read only to see which KEY names point at a
 * staging/production endpoint, and only the file path and those key names go into the answer.
 *
 * Fail closed: a check that cannot read what it needs reports `fail` (or `warn` where the spec says so), never `ok`.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isSecretName } from "../../tools/security/guard";
import type { DeployCfg, ProdRulesMode } from "./deploy-cfg";
import type { Environment, HostEntry } from "./deploy-types";

export type AuditStatus = "ok" | "warn" | "fail" | "accepted" | "info";
export interface AuditCheck { id: string; status: AuditStatus; detail: string; fix?: string }

/** The file seam (tests inject faults). `stat` is an lstat: a symlink is not followed. */
export interface AuditFs {
  stat(path: string): { isFile: boolean; mode: number; uid: number } | undefined;
  read(path: string): string | undefined;
  readdir(path: string): string[];
}
export const nodeAuditFs: AuditFs = {
  stat(p) {
    try {
      const s = lstatSync(p);
      return { isFile: s.isFile(), mode: s.mode, uid: s.uid };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  },
  read(p) {
    try {
      return readFileSync(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  },
  readdir: (p) => readdirSync(p),
};

export interface AuditDeps {
  fs?: AuditFs;
  /** The engine's uid. */
  uid: number;
  hosts: readonly HostEntry[];
  /** The registry's env for this host (the local host entry); undefined = the registry names none. */
  localEnv: Environment | undefined;
  /** `~/.claude/security/ssh-identities.json` (ADR-0070). */
  sshIdentitiesFile: string;
  /** The guard's `host.json` (ADR-0039). */
  hostJsonFile: string;
  /** Neo's own dotenv file. */
  neoDotenv: string;
  engineSecrets: "report" | "strip";
  /** An `owner: neo` target in `prod` exists. */
  ownsProdTarget: boolean;
  prodRules: ProdRulesMode;
  frozen: boolean;
  audit: DeployCfg["audit"];
  /** Project folders whose top-level dotenv files are scanned. */
  projectFolders: readonly string[];
  /** Staging/prod host names (exact) and suffixes (".example.com"), lower case. */
  endpoints: { names: readonly string[]; suffixes: readonly string[] };
}

const GROUP_OTHER = 0o077;
const modeOct = (m: number): string => (m & 0o777).toString(8).padStart(3, "0");
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface Identity { key: string; cwd: string }
/** The ADR-0070 identities in `ssh-identities.json` (paths only; never a key's content). Missing file = none. */
export function identitiesOf(fs: Pick<AuditFs, "read">, file: string): Identity[] {
  const raw = fs.read(file);
  if (raw === undefined) return [];
  const allow = (JSON.parse(raw) as { allow?: unknown }).allow;
  if (!Array.isArray(allow)) return [];
  return allow.filter((e): e is Identity => typeof e?.key === "string" && typeof e?.cwd === "string");
}

const DOTENV_FILE = /^\.env(\.[\w.-]+)?$/;
const TEMPLATE = /\.(example|sample|template|dist|defaults)$/i;

/** True when `value` names one of the endpoints (a host name token, never a regular expression over a command). */
function namesEndpoint(value: string, ep: AuditDeps["endpoints"]): boolean {
  const tokens = value.toLowerCase().split(/[^a-z0-9.-]+/).filter(Boolean).map((t) => t.replace(/^\.+|\.+$/g, ""));
  for (const t of tokens) {
    if (ep.names.includes(t)) return true;
    for (const s of ep.suffixes) {
      const sfx = s.startsWith(".") ? s : `.${s}`;
      if (t.endsWith(sfx)) return true;
    }
  }
  return false;
}

/** Runs one check; a throw becomes a failing line (fail closed). */
function guarded(id: string, f: () => AuditCheck): AuditCheck {
  try {
    return f();
  } catch (e) {
    return { id, status: "fail", detail: `The check could not run: ${errText(e)}` };
  }
}

export function runAudit(d: AuditDeps): AuditCheck[] {
  const fs = d.fs ?? nodeAuditFs;
  const out: AuditCheck[] = [];
  const remote = d.hosts.filter((h) => !h.local && h.ssh);
  const keys = [...new Set(remote.map((h) => h.ssh!.key).filter(Boolean))];

  out.push(guarded("deploy.key.mode", () => {
    const bad: string[] = [];
    for (const k of keys) {
      const s = fs.stat(k);
      if (!s) bad.push(`${k} (missing)`);
      else if (!s.isFile) bad.push(`${k} (not a regular file)`);
      else if (s.mode & GROUP_OTHER) bad.push(`${k} (mode ${modeOct(s.mode)})`);
    }
    return bad.length
      ? { id: "deploy.key.mode", status: "fail", detail: `Deploy key files are not private: ${bad.join(", ")}.`, fix: "chmod 600 each key file." }
      : { id: "deploy.key.mode", status: "ok", detail: `${keys.length} deploy key file(s) are private regular files.` };
  }));

  out.push(guarded("deploy.key.owner", () => {
    const bad = keys.filter((k) => fs.stat(k)?.uid !== d.uid);
    return bad.length
      ? { id: "deploy.key.owner", status: "fail", detail: `Not owned by the engine's user (or missing): ${bad.join(", ")}.`, fix: "chown the key files to the engine's user." }
      : { id: "deploy.key.owner", status: "ok", detail: "Every deploy key is owned by the engine's user." };
  }));

  out.push(guarded("deploy.key.path", () => {
    const bad = keys.filter((k) => !isSecretName(k));
    return bad.length
      ? { id: "deploy.key.path", status: "fail", detail: `The guard would not treat these paths as secrets: ${bad.join(", ")}.`, fix: "Name the key file with a secret name, for example deploy_key.pem." }
      : { id: "deploy.key.path", status: "ok", detail: "The guard treats every deploy key path as a secret." };
  }));

  let ids: Identity[] = [];
  let idsError: string | undefined;
  try { ids = identitiesOf(fs, d.sshIdentitiesFile); } catch (e) { idsError = errText(e); }

  out.push(guarded("deploy.key.allowlisted", () => {
    if (idsError) return { id: "deploy.key.allowlisted", status: "fail", detail: `ssh-identities.json could not be read: ${idsError}.` };
    const hit = keys.filter((k) => ids.some((i) => i.key === k));
    return hit.length
      ? { id: "deploy.key.allowlisted", status: "fail", detail: `A deploy key is allowed as a worker identity: ${hit.join(", ")}.`, fix: "Remove it from ssh-identities.json." }
      : { id: "deploy.key.allowlisted", status: "ok", detail: "No deploy key is in ssh-identities.json." };
  }));

  out.push(guarded("deploy.hostkey.pinned", () => {
    const bad = remote.filter((h) => !h.ssh!.hostKey?.trim()).map((h) => h.name);
    return bad.length
      ? { id: "deploy.hostkey.pinned", status: "fail", detail: `Remote hosts without a pinned host key: ${bad.join(", ")}.`, fix: "Set hosts.<name>.ssh.hostKey." }
      : { id: "deploy.hostkey.pinned", status: "ok", detail: `${remote.length} remote host(s), all with a pinned host key.` };
  }));

  out.push(guarded("prod.general-key", () => {
    if (idsError) return { id: "prod.general-key", status: "warn", detail: `ssh-identities.json could not be read: ${idsError}.` };
    return ids.length
      ? { id: "prod.general-key", status: "warn", detail: `The ADR-0070 identity is still allowed: ${ids.map((i) => `${i.key} in ${i.cwd}`).join("; ")}.`, fix: "Retire it when the deploy tools replace it." }
      : { id: "prod.general-key", status: "ok", detail: "No general prod key is allowed." };
  }));

  out.push(guarded("env.scrub", () => d.engineSecrets === "report"
    ? { id: "env.scrub", status: "warn", detail: "tools.workerEnv.engineSecrets is report: engine keys are visible to workers.", fix: 'Set tools.workerEnv.engineSecrets to "strip".' }
    : { id: "env.scrub", status: "ok", detail: "Engine keys are stripped from worker env." }));

  out.push(guarded("host.env", () => {
    const raw = fs.read(d.hostJsonFile);
    if (raw === undefined) return { id: "host.env", status: "warn", detail: "The guard's host.json is missing: the guard assumes prod.", fix: "Write host.json with the host env." };
    const env = (JSON.parse(raw) as { hostEnv?: unknown }).hostEnv === "dev" ? "dev" : "prod";
    if (d.localEnv !== undefined && d.localEnv !== env) {
      return { id: "host.env", status: "fail", detail: `The guard thinks this host is ${env}; the registry says ${d.localEnv}.`, fix: "Make host.json and the local host entry agree." };
    }
    return { id: "host.env", status: "ok", detail: `The guard's host env is ${env}.` };
  }));

  out.push(guarded("neo.dotenv.mode", () => {
    const s = fs.stat(d.neoDotenv);
    if (s && s.mode & GROUP_OTHER) return { id: "neo.dotenv.mode", status: "fail", detail: `Neo's dotenv file has mode ${modeOct(s.mode)}.`, fix: "chmod 600 on it." };
    return { id: "neo.dotenv.mode", status: "ok", detail: s ? "Neo's dotenv file is private." : "Neo has no dotenv file." };
  }));

  out.push(guarded("projects.dotenv.prod", () => {
    if (!d.audit.scanProjectEnvFiles) return { id: "projects.dotenv.prod", status: "ok", detail: "The scan is off (audit.scanProjectEnvFiles)." };
    const found: string[] = [];
    for (const dir of d.projectFolders) {
      let names: string[] = [];
      try { names = fs.readdir(dir); } catch { continue; }
      for (const n of names.filter((x) => DOTENV_FILE.test(x) && !TEMPLATE.test(x)).sort()) {
        const p = join(dir, n);
        if (!fs.stat(p)?.isFile) continue;
        const text = fs.read(p);
        if (text === undefined || Buffer.byteLength(text) > d.audit.maxEnvFileBytes) continue;
        const hit: string[] = [];
        for (const line of text.split(/\r?\n/)) {
          const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
          if (m && namesEndpoint(m[2], d.endpoints)) hit.push(m[1]);
        }
        if (hit.length) found.push(`${p}: ${[...new Set(hit)].join(", ")}`);
      }
    }
    return found.length
      ? { id: "projects.dotenv.prod", status: "warn", detail: `Project dotenv files name a staging or production endpoint (key names only): ${found.join("; ")}.`, fix: "Point dev dotenv files at dev services." }
      : { id: "projects.dotenv.prod", status: "ok", detail: "No project dotenv file names a staging or production endpoint." };
  }));

  out.push(guarded("policy.mode", () => d.ownsProdTarget && d.prodRules !== "enforce"
    ? { id: "policy.mode", status: "warn", detail: `A prod target is owned by Neo while policy.prodRules is ${d.prodRules}.`, fix: 'Set policy.prodRules to "enforce".' }
    : { id: "policy.mode", status: "ok", detail: `policy.prodRules is ${d.prodRules}.` }));

  out.push({ id: "workers.same-uid", status: "accepted", detail: "Deploy keys are readable by a worker's own processes (ADR-0084 D3); the bounds of spec §5.9 apply." });
  out.push({ id: "deploy.frozen", status: d.frozen ? "info" : "ok", detail: d.frozen ? "The deploy freeze is on." : "The deploy freeze is off." });
  return out;
}

const MARK: Record<AuditStatus, string> = { ok: "OK", warn: "WARN", fail: "FAIL", accepted: "ACCEPTED", info: "INFO" };

/** Plain text, one line per check (a fix on the next line). Detail never holds a secret value. */
export function renderAudit(checks: AuditCheck[]): string {
  const bad = checks.filter((c) => c.status === "fail").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const lines = [`Audit: ${checks.length} checks, ${bad} fail, ${warn} warn.`];
  for (const c of checks) {
    lines.push(`${MARK[c.status]} ${c.id} — ${c.detail}`);
    if (c.fix && (c.status === "fail" || c.status === "warn")) lines.push(`  fix: ${c.fix}`);
  }
  return lines.join("\n");
}
