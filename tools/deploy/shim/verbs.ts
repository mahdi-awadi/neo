/**
 * Verb registry and host-side validation (spec §5.5). T14 owns the framework plus `version`, `status` and `job`;
 * T15 registers the rest into `readHandlers` and `jobRunners`. Names in a request are NAME_RE-safe, so errors may
 * echo them; nothing else from a request is echoed.
 */
import { JOB_VERBS, type ErrorCode, type RequestOf, type Verb } from "../../../src/engine/deploy-protocol";
import type { Driver, JobCtx, JobOutcome } from "./drivers/driver";
import type { HostConfig, HostProjectCfg } from "./host-config";
import type { ShimDeps } from "./jobs";
import { readRecord, runningJobs } from "./jobs";
import { heldLocks } from "./lock";
import { readOps } from "./ops-log";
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
  const p = cfg.projects[r.project];
  if (!p) return no("unknown_project", `unknown project ${r.project}`);
  const known = (s: string): boolean => Object.hasOwn(p.services, s);
  for (const s of [...(r.services ?? []), ...(r.service ? [r.service] : []), ...Object.keys(r.images ?? {})]) {
    if (!known(s)) return no("unknown_service", `unknown service ${s} in ${r.project}`);
  }
  for (const [s, image] of Object.entries(r.images ?? {})) {
    if (image.slice(0, image.indexOf("@")) !== p.services[s]?.repo) return no("repo_mismatch", `image of ${s} is not its repository`);
  }
  if (verb === "up" && (r.services ?? []).some((s) => !r.images || !(s in r.images))) return no("bad_request", "a started service has no image");
  if (verb === "migrate") {
    if (!p.migrate) return no("forbidden", `${r.project} has no migrate`);
    if (!r.images || !(p.migrate.service in r.images)) return no("bad_request", "the migrate service has no image");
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

readHandlers.status = (async (req: RequestOf<"status">, { cfg, d }) => {
  const names = req.project ? [req.project] : Object.keys(cfg.projects);
  const projects: Record<string, unknown> = {};
  for (const n of names) {
    const p = cfg.projects[n];
    if (!p) continue;
    const services = await d.drivers[p.driver].running(p).catch(() => []);
    projects[n] = { driver: p.driver, services };
  }
  return {
    ok: true,
    data: {
      host: cfg.host, env: cfg.env, platform: platform(), projects,
      ops: readOps(d.stateDir, cfg.limits.opsLogKeep, STATUS_OPS_LIMIT, OPS_VERBS)
        .map((e) => ({ opId: e.opId, verb: e.verb, project: e.project, at: e.at, ok: e.ok })),
      locks: heldLocks(d.stateDir, d.now()), jobs: runningJobs(d.stateDir),
    },
  };
}) as ReadHandler;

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
