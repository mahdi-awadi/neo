/**
 * The compose driver (spec §5.7). `running` reads containers; `apply` pins the images in a per-op override file,
 * points `current.yml` at it and runs `docker compose up` with those digests. No shell, no build, no pull.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { HostProjectCfg } from "../host-config";
import type { Driver, DriverEnv, JobCtx, JobOutcome } from "./driver";
import { readContainers } from "./docker";

const abs = (dir: string, f: string): string => (isAbsolute(f) ? f : join(dir, f));

/** The digests `current.yml` holds now, so a partial `up` keeps the other services pinned. JSON is valid YAML. */
function currentPins(file: string): Record<string, { image: string }> {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { services?: Record<string, { image?: unknown }> };
    const out: Record<string, { image: string }> = {};
    for (const [k, v] of Object.entries(j.services ?? {})) if (typeof v?.image === "string") out[k] = { image: v.image };
    return out;
  } catch {
    return {};
  }
}

export function composeDriver(env: DriverEnv): Driver {
  return {
    running: (p: HostProjectCfg) => readContainers(env.exec, p),
    busy: async () => false,
    async apply(p, images, services, job: JobCtx): Promise<JobOutcome> {
      const c = p.compose;
      if (!c) return { ok: false, exit: 78, tail: "no compose block" };
      const pinDir = join(job.stateDir, "pins", c.project);
      const pin = join(pinDir, `${job.opId}.yml`);
      const current = join(pinDir, "current.yml");
      const pins = { ...currentPins(current), ...Object.fromEntries(Object.entries(images).map(([s, image]) => [s, { image }])) };
      mkdirSync(pinDir, { recursive: true, mode: 0o700 });
      writeFileSync(pin, `${JSON.stringify({ services: pins }, null, 2)}\n`, { mode: 0o600 });
      const tmpLink = join(pinDir, `.current.${job.opId}.tmp`);
      rmSync(tmpLink, { force: true });
      symlinkSync(`${job.opId}.yml`, tmpLink);
      renameSync(tmpLink, current);

      const r = await job.exec([
        "docker", "compose", "--project-directory", c.dir, "-p", c.project,
        ...c.files.flatMap((f) => ["-f", abs(c.dir, f)]), "-f", pin,
        ...(c.envFile ? ["--env-file", abs(c.dir, c.envFile)] : []),
        "up", "-d", "--no-deps", "--no-build", "--pull", "never", ...services,
      ], { cwd: c.dir });
      const tail = `${r.stdout}${r.stderr}`;
      if (r.exit !== 0) return { ok: false, exit: r.exit, tail };
      return { ok: true, exit: 0, result: { running: Object.fromEntries(services.map((s) => [s, images[s] as string])) }, tail };
    },
  };
}
