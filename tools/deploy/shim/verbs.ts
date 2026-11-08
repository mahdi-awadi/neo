/**
 * Verb registry and host-side validation (spec §5.5). T14 owns the framework plus `version` and `job`; T15 adds
 * `status`, `health`, `logs` and the job runners `pull`, `backup`, `migrate` and `up`. Names in a request are NAME_RE-safe, so errors may
 * echo them; nothing else from a request is echoed.
 */
import { statfsSync } from "node:fs";
import { JOB_VERBS, type ErrorCode, type RequestOf, type Verb } from "../../../src/engine/deploy-protocol";
import { readHealth } from "./drivers/health";
import { pullImages, readLogs, runBackup, runMigrate } from "./drivers/docker";
import type { Driver, JobCtx, JobOutcome, RunningService } from "./drivers/driver";
import type { HostConfig, HostProjectCfg } from "./host-config";
import type { ShimDeps } from "./jobs";
import { readRecord, runningJobs } from "./jobs";
import { heldLocks } from "./lock";
import { opsRange, readOpsWindow } from "./ops-log";
import { SHIM_BUILD, SHIM_VERSION, type Outcome } from "./request";
import { PROTOCOL } from "../../../src/engine/deploy-protocol";

export const STATUS_OPS_LIMIT = 50;
const OPS_VERBS = [...JOB_VERBS, "logs"] as const;

export type Validated = { ok: true; name?: string; p?: HostProjectCfg } | { ok: false; code: ErrorCode; message: string };
const no = (code: ErrorCode, message: string): Validated => ({ ok: false, code, message });

interface Loose { project?: string; services?: string[]; service?: string; images?: Record<string, string> }

/** Checks a decoded request against the host config. Nothing runs before this returns ok. */
export function validateRequest(verb: Verb, req: unknown, cfg: HostConfig): Validated {
  const r = req as Loose;
  if (r.project === undefined) return { ok: true };
  // Own property only: a request project named "constructor" or "__proto__" must not resolve to Object's members.
  const p = Object.hasOwn(cfg.projects, r.project) ? cfg.projects[r.project] : undefined;
  if (!p) return no("unknown_project", `unknown project ${r.project}`);
  const known = (s: string): boolean => Object.hasOwn(p.services, s);
  for (const s of [...(r.services ?? []), ...(r.service ? [r.service] : []), ...Object.keys(r.images ?? {})]) {
    if (!known(s)) return no("unknown_service", `unknown service ${s} in ${r.project}`);
  }
  for (const [s, image] of Object.entries(r.images ?? {})) {
    if (image.slice(0, image.indexOf("@")) !== p.services[s]?.repo) return no("repo_mismatch", `image of ${s} is not its repository`);
  }
  if (verb === "up" && (r.services ?? []).some((s) => !r.images || !Object.hasOwn(r.images, s))) return no("bad_request", "a started service has no image");
  if (verb === "migrate") {
    if (!p.migrate) return no("forbidden", `${r.project} has no migrate`);
    if (!r.images || !Object.hasOwn(r.images, p.migrate.service)) return no("bad_request", "the migrate service has no image");
  }
  if (verb === "backup" && !p.backup) return no("forbidden", `${r.project} has no backup`);
  if (verb === "logs" && !p.logs?.allowed) return no("forbidden", `logs are not allowed for ${r.project}`);
  return { ok: true, name: r.project, p };
}

export type ReadHandler = (req: never, c: { cfg: HostConfig; d: ShimDeps; p?: HostProjectCfg }) => Promise<Outcome>;
export type JobRunner = (
  req: never, p: HostProjectCfg, c: { driver: Driver; cfg: HostConfig; ctx: JobCtx },
) => Promise<JobOutcome>;

/** Mutable on purpose: T15 and T16 register their verbs here. */
export const readHandlers: Partial<Record<Verb, ReadHandler>> = {};
export const jobRunners: Partial<Record<(typeof JOB_VERBS)[number], JobRunner>> = {};

const platform = (): string => `${process.platform}/${process.arch === "x64" ? "amd64" : process.arch}`;

readHandlers.version = async (_req, { cfg }) => ({
  ok: true, data: { shim: SHIM_VERSION, build: SHIM_BUILD, protocol: PROTOCOL, host: cfg.host, env: cfg.env, platform: platform() },
});

/** Free space under the state directory in MB; undefined when the filesystem cannot be read. */
function diskFreeMb(dir: string): number | undefined {
  try {
    const st = statfsSync(dir);
    return Math.floor((st.bavail * st.bsize) / 1_048_576);
  } catch {
    return undefined;
  }
}

/** The Docker server version, or null when the daemon does not answer. */
async function dockerVersion(exec: ShimDeps["exec"]): Promise<string | null> {
  const r = await exec(["docker", "version", "--format", "{{.Server.Version}}"]);
  const v = r.stdout.trim();
  return r.exit === 0 && v ? v : null;
}

readHandlers.status = (async (req: RequestOf<"status">, { cfg, d }) => {
  const names = req.project ? [req.project] : Object.keys(cfg.projects);
  const projects: Record<string, unknown> = {};
  for (const n of names) {
    const p = Object.hasOwn(cfg.projects, n) ? cfg.projects[n] : undefined;
    if (!p) continue;
    const found = await d.drivers[p.driver].running(p).catch(() => undefined);
    // Every configured service is listed: no container is "missing", an unreadable driver is "unknown".
    const services = Object.entries(p.services).map(([name, s]): RunningService =>
      found?.find((r) => r.name === name) ?? { name, repo: s.repo, state: found ? "missing" : "unknown", restarts: 0 });
    projects[n] = {
      driver: p.driver, services,
      migrate: p.migrate ? { service: p.migrate.service } : null, backup: p.backup !== undefined,
      metrics: p.metrics !== undefined, logs: { allowed: p.logs?.allowed === true },
    };
  }
  const win = readOpsWindow(d.stateDir, cfg.limits.opsLogKeep, STATUS_OPS_LIMIT, OPS_VERBS);
  const range = opsRange(d.stateDir, cfg.limits.opsLogKeep);
  return {
    ok: true,
    data: {
      host: cfg.host, env: cfg.env, platform: platform(), docker: await dockerVersion(d.exec),
      diskFreeMb: diskFreeMb(d.stateDir), projects,
      // `ops`: the newest job and logs lines, each with its seq. `opsHead` is the newest seq given out for any call, `opsFloor`
      // the oldest seq still on disk, `opsCut` is true when older job/logs lines than these exist. The engine uses all three
      // to know whether this window reaches the last line it judged.
      ops: win.entries.map((e) => ({
        seq: e.seq, opId: e.opId, verb: e.verb, project: e.project, at: e.at, ok: e.ok, ...(e.replay ? { replay: true } : {}),
      })),
      opsHead: range.head, opsFloor: range.floor, opsCut: win.cut,
      locks: heldLocks(d.stateDir, d.now()), jobs: runningJobs(d.stateDir),
    },
  };
}) as ReadHandler;

readHandlers.health = (async (req: RequestOf<"health">, { d, p }) => {
  if (!p) return { ok: false, code: "internal", message: "no project" };
  return { ok: true, data: await readHealth(req, p, { exec: d.exec, now: d.now }) };
}) as ReadHandler;

readHandlers.logs = (async (req: RequestOf<"logs">, { d, cfg, p }) => {
  if (!p) return { ok: false, code: "internal", message: "no project" };
  return readLogs(req, p, { exec: d.exec, cfg });
}) as ReadHandler;

jobRunners.pull = (req, p, c) => pullImages(req as RequestOf<"pull">, p, c.ctx);
jobRunners.backup = (req, p, c) => runBackup(req, p, c.ctx);
jobRunners.migrate = (req, p, c) => runMigrate(req as RequestOf<"migrate">, p, c.ctx, c.cfg.limits.jobTailChars);
jobRunners.up = (req, p, c) => {
  const r = req as RequestOf<"up">;
  return c.driver.apply(p, r.images, r.services, c.ctx);
};

readHandlers.job = (async (req: RequestOf<"job">, { d, cfg }) => {
  const rec = readRecord(d.stateDir, req.job);
  if (!rec) return { ok: true, data: { state: "unknown", tail: "" } };
  return { ok: true, data: jobView(rec, cfg.limits.jobTailChars) };
}) as ReadHandler;

export function jobView(rec: NonNullable<ReturnType<typeof readRecord>>, tailChars: number) {
  return {
    state: rec.state, opId: rec.opId, verb: rec.verb, project: rec.project, startedAt: rec.startedAt,
    ...(rec.endedAt === undefined ? {} : { endedAt: rec.endedAt }),
    ...(rec.exit === undefined ? {} : { exit: rec.exit }),
    ...(rec.result === undefined ? {} : { result: rec.result }),
    tail: (rec.tail ?? "").slice(-tailChars),
  };
}
