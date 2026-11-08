/**
 * Docker facts and the driver-independent job verbs (spec §5.7): reading containers, `pull`, `backup`, `migrate`
 * and `logs`. Every call is an argv array through the shim's `ExecFn`; a value from a request or from Docker output
 * is one argv element, never part of a shell string.
 */
import { z } from "zod";
import type { ExecFn } from "../exec";
import { DEFAULT_LIMITS, type HostConfig, type HostProjectCfg } from "../host-config";
import type { JobCtx, JobOutcome, RunningService } from "./driver";

export const REVISION_LABEL = "org.opencontainers.image.revision";
const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
const MAX_LOG_LINE_CHARS = 2000;
/** Room kept free in an answer for its envelope; the log lines get the rest of `maxResponseBytes`. */
const LOGS_ENVELOPE_BYTES = 4096;

/** The compose project whose containers hold a host project's services. */
export const composeProjectOf = (p: HostProjectCfg): string => p.compose?.project ?? p.coolify?.appUuid ?? "";

const psRow = z.object({ Service: z.string(), ID: z.string().regex(CONTAINER_ID_RE) });
const containerInfo = z.object({
  Id: z.string(), Image: z.string(),
  State: z.object({ Status: z.string(), Health: z.object({ Status: z.string() }).optional() }),
  RestartCount: z.number().int().optional(),
});
const imageInfo = z.object({
  Id: z.string(), RepoDigests: z.array(z.string()).nullish(),
  Config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }).nullish(),
});

const tryJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };

/** `docker compose ps --format json` is one array in old versions and one object per line in new ones. */
function parsePs(out: string): z.infer<typeof psRow>[] {
  const t = out.trim();
  if (!t) return [];
  const items = t.startsWith("[") ? (tryJson(t) as unknown[] | undefined) ?? [] : t.split("\n").map(tryJson);
  return items.flatMap((i) => { const r = psRow.safeParse(i); return r.success ? [r.data] : []; });
}

const parseList = <T>(out: string, schema: z.ZodType<T>): T[] => {
  const j = tryJson(out);
  return Array.isArray(j) ? j.flatMap((i) => { const r = schema.safeParse(i); return r.success ? [r.data] : []; }) : [];
};

export const composeLs = (exec: ExecFn, project: string, service?: string) =>
  exec(["docker", "compose", "-p", project, "ps", "--all", "--format", "json", ...(service ? [service] : [])]);

/** The running view of a project's services: one entry per configured service that has a container. */
export async function readContainers(exec: ExecFn, p: HostProjectCfg): Promise<RunningService[]> {
  const ps = await composeLs(exec, composeProjectOf(p));
  if (ps.exit !== 0) throw new Error("docker compose ps failed");
  const rows = parsePs(ps.stdout).filter((r) => Object.hasOwn(p.services, r.Service));
  if (rows.length === 0) return [];
  const insp = await exec(["docker", "inspect", ...rows.map((r) => r.ID)]);
  if (insp.exit !== 0) throw new Error("docker inspect failed");
  const infos = parseList(insp.stdout, containerInfo);
  const imgIds = [...new Set(infos.map((i) => i.Image))];
  const imgs = imgIds.length ? await exec(["docker", "image", "inspect", ...imgIds]) : undefined;
  const images = imgs?.exit === 0 ? parseList(imgs.stdout, imageInfo) : [];
  const out: RunningService[] = [];
  for (const row of rows) {
    const info = infos.find((i) => i.Id.startsWith(row.ID) || row.ID.startsWith(i.Id));
    if (!info) continue;
    const repo = p.services[row.Service]?.repo as string;
    const img = images.find((i) => i.Id === info.Image);
    const digest = img?.RepoDigests?.find((d) => d.startsWith(`${repo}@`));
    const revision = img?.Config?.Labels?.[REVISION_LABEL];
    const health = info.State.Health?.Status;
    out.push({
      name: row.Service, repo, state: info.State.Status, restarts: info.RestartCount ?? 0,
      ...(digest ? { image: digest } : {}), ...(revision ? { revision } : {}), ...(health ? { health } : {}),
    });
  }
  return out;
}

const combined = (r: { stdout: string; stderr: string }): string => `${r.stdout}${r.stderr}`;

/** `pull`: `docker pull` each image, then the inspected RepoDigests must hold exactly that image reference. */
export async function pullImages(
  req: { images: Record<string, string> }, _p: HostProjectCfg, ctx: Pick<JobCtx, "exec">,
): Promise<JobOutcome> {
  const pulled: Record<string, { image: string; revision?: string }> = {};
  for (const [svc, image] of Object.entries(req.images)) {
    const pull = await ctx.exec(["docker", "pull", image]);
    if (pull.exit !== 0) return { ok: false, exit: pull.exit, tail: `pull of ${svc} failed\n${combined(pull)}` };
    const insp = await ctx.exec(["docker", "image", "inspect", image]);
    const info = insp.exit === 0 ? parseList(insp.stdout, imageInfo)[0] : undefined;
    if (!info || !info.RepoDigests?.includes(image)) {
      return { ok: false, exit: 1, tail: `pulled image of ${svc} does not hold the digest ${image}` };
    }
    const revision = info.Config?.Labels?.[REVISION_LABEL];
    pulled[svc] = { image, ...(revision ? { revision } : {}) };
  }
  return { ok: true, exit: 0, result: { pulled }, tail: Object.keys(pulled).join(",") };
}

/** `backup`: run the configured command; its restore point is the first line that matches `restorePointLine`. */
export async function runBackup(_req: unknown, p: HostProjectCfg, ctx: Pick<JobCtx, "exec">): Promise<JobOutcome> {
  const b = p.backup;
  if (!b) return { ok: false, exit: 78, tail: "no backup configured" };
  const r = await ctx.exec(b.command, p.compose ? { cwd: p.compose.dir } : {});
  const tail = combined(r);
  if (r.exit !== 0) return { ok: false, exit: r.exit, tail };
  const re = new RegExp(b.restorePointLine);
  for (const line of r.stdout.split("\n")) {
    const m = re.exec(line.replace(/\r$/, ""));
    if (m) return { ok: true, exit: 0, result: { restorePoint: m[1] ?? m[0] }, tail };
  }
  return { ok: false, exit: 1, tail: `no restore point in the backup output\n${tail}` };
}

/** `migrate`: the new image of `migrate.service` runs the command once, on the configured network. */
export async function runMigrate(
  req: { images: Record<string, string> }, p: HostProjectCfg, ctx: Pick<JobCtx, "exec">, tailChars: number = DEFAULT_LIMITS.jobTailChars,
): Promise<JobOutcome> {
  const m = p.migrate;
  const image = m ? req.images[m.service] : undefined;
  if (!m || !image) return { ok: false, exit: 78, tail: "no migrate image" };
  const r = await ctx.exec(["docker", "run", "--rm", "--network", m.network, "--env-file", m.envFile, image, ...m.command]);
  // The record is capped as a whole by the host: the copy inside `result` must be as short as the outer tail.
  const tail = combined(r).slice(-tailChars);
  return { ok: r.exit === 0, exit: r.exit, result: { exit: r.exit, tail }, tail };
}

/** `logs`: the last lines of a service's container, capped by the host's `logsMaxLines` and the response size. */
export async function readLogs(
  req: { service: string; sinceSec: number; lines: number }, p: HostProjectCfg,
  c: { exec: ExecFn; cfg: HostConfig },
): Promise<{ ok: true; data: { lines: string[]; truncated: boolean } } | { ok: false; code: "not_found" | "failed"; message: string }> {
  const ps = await composeLs(c.exec, composeProjectOf(p), req.service);
  const row = ps.exit === 0 ? parsePs(ps.stdout).find((r) => r.Service === req.service) : undefined;
  if (!row) return { ok: false, code: "not_found", message: `no container for ${req.service}` };
  const cap = Math.min(req.lines, c.cfg.limits.logsMaxLines);
  const r = await c.exec([
    "docker", "logs", ...(req.sinceSec > 0 ? ["--since", `${req.sinceSec}s`] : []), "--tail", String(cap), row.ID,
  ]);
  if (r.exit !== 0) return { ok: false, code: "failed", message: "docker logs failed" };
  const all = combined(r).split("\n").map((l) => l.replace(/\r$/, ""));
  if (all.at(-1) === "") all.pop();
  let budget = c.cfg.limits.maxResponseBytes - LOGS_ENVELOPE_BYTES;
  const kept: string[] = [];
  for (let i = all.length - 1; i >= 0 && kept.length < cap; i--) {
    const line = (all[i] as string).slice(0, MAX_LOG_LINE_CHARS);
    budget -= Buffer.byteLength(JSON.stringify(line)) + 1;
    if (budget < 0) break;
    kept.unshift(line);
  }
  return { ok: true, data: { lines: kept, truncated: kept.length < all.length || cap < req.lines } };
}
