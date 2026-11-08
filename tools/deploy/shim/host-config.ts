/**
 * The host config (/etc/neo-deploy/config.json, spec §5.4) and its checks. The engine says what; this file says how.
 * `checkConfig` is the one validator: `--check-config` and every request run the same rules.
 */
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { NAME_RE } from "../../../src/engine/deploy-protocol";

export const DEFAULT_LIMITS = {
  maxResponseBytes: 1_048_576, logsMaxLines: 500, jobTailChars: 8000, opsLogMaxBytes: 10_485_760, opsLogKeep: 5,
} as const;

const REPO_RE = /^[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/; // no tag, no digest
const isRegex = (s: string): boolean => { try { new RegExp(s); return true; } catch { return false; } };

const name = z.string().regex(NAME_RE);
const abs = z.string().refine((s) => isAbsolute(s), "must be an absolute path");
const regex = z.string().refine(isRegex, "must be a valid regular expression");
const command = z.array(z.string().min(1)).min(1); // an array of words, never a shell string
const series = z.strictObject({ name: z.string().min(1), labels: z.record(z.string(), regex).optional() });

const service = z.strictObject({
  repo: z.string().regex(REPO_RE, "must be a plain repository without tag or digest"),
  healthUrls: z.array(z.url()).optional(),
});
const project = z.strictObject({
  driver: z.enum(["compose", "coolify"]),
  compose: z.strictObject({ dir: abs, files: z.array(z.string().min(1)).min(1), project: name, envFile: z.string().min(1).optional() }).optional(),
  coolify: z.strictObject({
    apiUrl: z.url(), tokenFile: abs, appUuid: z.string().min(1),
    imageVar: z.string().refine((s) => s.includes("{SERVICE}"), "must contain {SERVICE}").default("NEO_IMAGE_{SERVICE}"),
    pollMs: z.number().int().positive().default(2000),
    requestTimeoutMs: z.number().int().positive().default(10_000), rolloutTimeoutMs: z.number().int().positive().default(1_800_000),
    specFile: abs.optional(), // the OpenAPI document of the running Coolify; `--check-config` checks the driver's operations in it
  }).optional(),
  services: z.record(name, service).refine((r) => Object.keys(r).length > 0, "at least one service"),
  metrics: z.strictObject({ url: z.url(), requests: series, errors: series }).optional(),
  migrate: z.strictObject({ service: name, network: z.string().min(1), envFile: abs, command }).optional(),
  backup: z.strictObject({ command, restorePointLine: regex }).optional(),
  logs: z.strictObject({ allowed: z.boolean() }).optional(),
}).superRefine((p, ctx) => {
  const need = p.driver === "compose" ? p.compose : p.coolify;
  const other = p.driver === "compose" ? p.coolify : p.compose;
  if (!need) ctx.addIssue({ code: "custom", message: `driver ${p.driver} needs its ${p.driver} block` });
  if (other) ctx.addIssue({ code: "custom", message: `driver ${p.driver} must not have the other driver's block` });
  if (p.migrate && !(p.migrate.service in p.services)) ctx.addIssue({ code: "custom", message: "migrate.service is not a service" });
});

const limits = z.strictObject({
  maxResponseBytes: z.number().int().positive().default(DEFAULT_LIMITS.maxResponseBytes),
  logsMaxLines: z.number().int().positive().default(DEFAULT_LIMITS.logsMaxLines),
  jobTailChars: z.number().int().positive().default(DEFAULT_LIMITS.jobTailChars),
  opsLogMaxBytes: z.number().int().positive().default(DEFAULT_LIMITS.opsLogMaxBytes),
  opsLogKeep: z.number().int().positive().default(DEFAULT_LIMITS.opsLogKeep),
});
export const HOST_CONFIG_SCHEMA = z.strictObject({
  version: z.literal(1), host: name, env: name, limits: limits.prefault({}), projects: z.record(name, project),
});
export type HostConfig = z.infer<typeof HOST_CONFIG_SCHEMA>;
export type HostProjectCfg = z.infer<typeof project>;
export type HostLimits = HostConfig["limits"];

export interface StatLike { uid: number; mode: number; isDirectory(): boolean; isFile(): boolean }
export type StatFn = (path: string) => StatLike | undefined;
export const realStat: StatFn = (p) => statSync(p, { throwIfNoEntry: false });

export type ConfigCheck = { ok: true; cfg: HostConfig } | { ok: false; problems: string[] };

/** True when the shim's user (uid) could write the path: it owns it, or group/others have a write bit. */
const writableByShim = (st: StatLike, uid: number): boolean => (uid !== 0 && st.uid === uid) || (st.mode & 0o022) !== 0;

export function checkConfig(path: string, d: { uid: number; stat: StatFn }): ConfigCheck {
  const st = d.stat(path);
  if (!st || !st.isFile()) return { ok: false, problems: ["config file is missing or not a regular file"] };
  const problems: string[] = [];
  if (st.uid !== 0) problems.push("config file is not owned by root");
  if (writableByShim(st, d.uid)) problems.push("config file is writable by the shim's user or by others");
  if (problems.length) return { ok: false, problems };

  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return { ok: false, problems: ["config is not valid JSON"] }; }
  const parsed = HOST_CONFIG_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const cfg = parsed.data;
  for (const [pn, p] of Object.entries(cfg.projects)) problems.push(...fileProblems(pn, p, d));
  return problems.length ? { ok: false, problems } : { ok: true, cfg };
}

function fileProblems(pn: string, p: HostProjectCfg, d: { uid: number; stat: StatFn }): string[] {
  const out: string[] = [];
  const guarded = (label: string, path: string, dir: boolean): StatLike | undefined => {
    const s = d.stat(path);
    if (!s) { out.push(`${pn}: ${label} does not exist`); return undefined; }
    if (dir ? !s.isDirectory() : !s.isFile()) out.push(`${pn}: ${label} is not a ${dir ? "directory" : "regular file"}`);
    if (writableByShim(s, d.uid)) out.push(`${pn}: ${label} is writable by the shim's user or by others`);
    return s;
  };
  const secretFile = (label: string, path: string): void => {
    const s = d.stat(path);
    if (!s) out.push(`${pn}: ${label} does not exist`);
    else if ((s.mode & 0o004) !== 0) out.push(`${pn}: ${label} is world-readable`);
  };
  if (p.compose) {
    guarded("compose.dir", p.compose.dir, true);
    for (const f of p.compose.files) guarded(`compose file ${f}`, isAbsolute(f) ? f : join(p.compose.dir, f), false);
    if (p.compose.envFile) secretFile("compose.envFile", isAbsolute(p.compose.envFile) ? p.compose.envFile : join(p.compose.dir, p.compose.envFile));
  }
  if (p.coolify) secretFile("coolify.tokenFile", p.coolify.tokenFile);
  if (p.migrate) secretFile("migrate.envFile", p.migrate.envFile);
  return out;
}

