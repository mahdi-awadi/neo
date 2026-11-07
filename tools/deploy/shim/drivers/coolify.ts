/**
 * The Coolify driver (spec §5.7). `apply` sets one image variable per service through Coolify's local API, starts a
 * rollout of the app and polls it to its end. `running` reads the containers of the app's compose project (Coolify
 * names that project after the app uuid, see `composeProjectOf`). Operations come from the pinned OpenAPI document
 * (tests/fixtures/coolify): `OPS` names each by its operation id and `checkCoolifySpec` proves the host's version has them.
 * The API token is read from `tokenFile` per call; it never enters an answer, an error or the ops log.
 */
import { readFileSync } from "node:fs";
import type { HostConfig, HostProjectCfg } from "../host-config";
import type { Driver, DriverEnv, JobCtx, JobOutcome } from "./driver";
import { readContainers } from "./docker";

export const API_PREFIX = "/api/v1";
export const BUSY_EXIT = 75;
const REQUEST_TIMEOUT_MS = 10_000;
const ACTIVE = new Set(["queued", "in_progress"]);
const FAILED = new Set(["failed", "cancelled-by-user", "cancelled-by-system"]);

/** The operations the driver calls: operation id of the pinned document -> method and path. */
export const OPS = {
  updateEnv: { id: "update-env-by-application-uuid", method: "patch", path: "/applications/{uuid}/envs" },
  createEnv: { id: "create-env-by-application-uuid", method: "post", path: "/applications/{uuid}/envs" },
  start: { id: "start-application-by-uuid", method: "post", path: "/applications/{uuid}/start" },
  deployment: { id: "get-deployment-by-uuid", method: "get", path: "/deployments/{uuid}" },
  appDeployments: { id: "list-deployments-by-app-uuid", method: "get", path: "/deployments/applications/{uuid}" },
} as const;
type Op = (typeof OPS)[keyof typeof OPS];

/** Problems of an OpenAPI document: every operation the driver needs must exist with its id, method and path. */
export function checkCoolifySpec(doc: unknown): string[] {
  const paths = (doc as { paths?: Record<string, Record<string, { operationId?: string }>> } | null)?.paths;
  if (!paths || typeof paths !== "object") return ["the Coolify OpenAPI document has no paths"];
  return Object.values(OPS).flatMap((op) =>
    paths[op.path]?.[op.method]?.operationId === op.id ? [] : [`Coolify API lacks ${op.id} (${op.method.toUpperCase()} ${op.path})`]);
}

/** `--check-config` for coolify projects with a `specFile`: one problem list for the whole host config. */
export function coolifyConfigProblems(cfg: HostConfig, read: (path: string) => string = (p) => readFileSync(p, "utf8")): string[] {
  const out: string[] = [];
  for (const [name, p] of Object.entries(cfg.projects)) {
    if (!p.coolify?.specFile) continue;
    let doc: unknown;
    try { doc = JSON.parse(read(p.coolify.specFile)); } catch { out.push(`${name}: coolify.specFile is not readable JSON`); continue; }
    out.push(...checkCoolifySpec(doc).map((m) => `${name}: ${m}`));
  }
  return out;
}

/** The variable name for a service: `NEO_IMAGE_{SERVICE}` with the name in upper case and `-` as `_`. */
export const imageVarName = (template: string, service: string): string =>
  template.replace("{SERVICE}", service.toUpperCase().replaceAll("-", "_"));

class ApiError extends Error {}

export interface CoolifyOpts { sleep?: (ms: number) => Promise<void>; fetch?: typeof fetch }

export function coolifyDriver(env: DriverEnv, opts: CoolifyOpts = {}): Driver {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const doFetch = opts.fetch ?? fetch;

  const call = async (c: NonNullable<HostProjectCfg["coolify"]>, op: Op, uuid: string, init: { query?: string; body?: unknown } = {}): Promise<unknown> => {
    let token: string;
    try { token = readFileSync(c.tokenFile, "utf8").trim(); } catch { throw new ApiError("coolify token file is not readable"); }
    if (!token) throw new ApiError("coolify token file is empty");
    const url = `${c.apiUrl.replace(/\/+$/, "")}${API_PREFIX}${op.path.replace("{uuid}", encodeURIComponent(uuid))}${init.query ?? ""}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: op.method.toUpperCase(),
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ApiError(`coolify API unreachable (${op.id})`);
    }
    if (!res.ok) throw Object.assign(new ApiError(`coolify API answered ${res.status} (${op.id})`), { status: res.status });
    try { return await res.json(); } catch { return {}; }
  };

  const activeRollout = async (c: NonNullable<HostProjectCfg["coolify"]>): Promise<boolean> => {
    const body = await call(c, OPS.appDeployments, c.appUuid, { query: "?take=5" });
    const rows = Array.isArray(body) ? body : (body as { deployments?: unknown } | null)?.deployments;
    if (!Array.isArray(rows)) throw new ApiError("coolify deployment list has an unknown shape");
    return rows.some((r) => ACTIVE.has((r as { status?: string } | null)?.status ?? ""));
  };

  const setVar = async (c: NonNullable<HostProjectCfg["coolify"]>, key: string, value: string): Promise<void> => {
    const body = { key, value, is_literal: true, is_preview: false };
    try {
      await call(c, OPS.updateEnv, c.appUuid, { body });
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e;
      await call(c, OPS.createEnv, c.appUuid, { body });
    }
  };

  return {
    running: (p) => readContainers(env.exec, p),
    async busy(p) {
      const c = p.coolify;
      if (!c) return false;
      return activeRollout(c);
    },
    async apply(p, images, services, job: JobCtx): Promise<JobOutcome> {
      const c = p.coolify;
      if (!c) return { ok: false, exit: 78, tail: "no coolify block" };
      try {
        if (await activeRollout(c)) return { ok: false, exit: BUSY_EXIT, result: { code: "busy" }, tail: "busy: a Coolify rollout of this app is running" };
        for (const s of services) await setVar(c, imageVarName(c.imageVar, s), images[s] as string);
        const started = (await call(c, OPS.start, c.appUuid)) as { deployment_uuid?: unknown } | null;
        const dep = started?.deployment_uuid;
        if (typeof dep !== "string" || !dep) return { ok: false, exit: 1, tail: "coolify did not return a deployment id" };
        const deadline = job.now() + c.rolloutTimeoutMs;
        for (;;) {
          const row = (await call(c, OPS.deployment, dep)) as { status?: unknown } | null;
          const status = typeof row?.status === "string" ? row.status : "";
          if (status === "finished") {
            return { ok: true, exit: 0, result: { running: Object.fromEntries(services.map((s) => [s, images[s] as string])), deployment: dep }, tail: `rollout ${dep} finished` };
          }
          if (FAILED.has(status)) return { ok: false, exit: 1, result: { deployment: dep }, tail: `rollout ${dep} ended as ${status}` };
          if (job.now() >= deadline) return { ok: false, exit: 124, result: { deployment: dep }, tail: `rollout ${dep} did not end in time` };
          await sleep(c.pollMs);
        }
      } catch (e) {
        return { ok: false, exit: 1, tail: e instanceof ApiError ? e.message : "coolify call failed" };
      }
    },
  };
}
