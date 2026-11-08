/**
 * Host jobs (spec §5.6). A job verb stores jobs/<opId>.req.json, starts `shim --job <opId>` detached and answers at
 * once; the job process writes the final record. The same op id again returns the stored record and runs nothing.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { JOB_VERBS, OP_ID_RE, REQUESTS, type Verb } from "../../../src/engine/deploy-protocol";
import type { Driver } from "./drivers/driver";
import type { ExecFn, SpawnFn } from "./exec";
import { checkConfig, realStat, type HostConfig, type HostProjectCfg, type StatFn } from "./host-config";
import { acquireLock, pidAlive, releaseLock, setLockPid } from "./lock";
import { jobRunners, validateRequest } from "./verbs";

export interface ShimDeps {
  cfgPath: string; stateDir: string; uid: number; exec: ExecFn; spawnDetached: SpawnFn; now: () => number;
  drivers: Record<"compose" | "coolify", Driver>;
  /** argv that re-runs this program (for `--job`); the config and state flags are appended by `startJob`. */
  selfArgv?: string[]; stat?: StatFn;
}

const recordSchema = z.object({
  opId: z.string().regex(OP_ID_RE), verb: z.string(), project: z.string(),
  state: z.enum(["running", "done", "failed"]), pid: z.number().int().optional(),
  startedAt: z.number(), endedAt: z.number().optional(), exit: z.number().int().optional(),
  result: z.unknown().optional(), tail: z.string().optional(),
});
export type JobRecord = z.infer<typeof recordSchema>;

const paths = (stateDir: string, opId: string) => {
  // OP_ID_RE already refuses a trailing ".req"; the check stays here because this is where op ids become file names.
  if (!OP_ID_RE.test(opId) || opId.endsWith(".req")) throw new Error("bad op id");
  const j = join(stateDir, "jobs");
  return { dir: j, req: join(j, `${opId}.req.json`), rec: join(j, `${opId}.json`), log: join(j, `${opId}.log`) };
};

function readRecordRaw(stateDir: string, opId: string): JobRecord | undefined {
  try {
    const r = recordSchema.safeParse(JSON.parse(readFileSync(paths(stateDir, opId).rec, "utf8")));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

export function readRecord(stateDir: string, opId: string): JobRecord | undefined {
  try {
    const r = recordSchema.safeParse(JSON.parse(readFileSync(paths(stateDir, opId).rec, "utf8")));
    if (!r.success) return undefined;
    // A running record whose process is gone died without writing its end: report it as failed, never as running.
    if (r.data.state === "running" && r.data.pid !== undefined && !pidAlive(r.data.pid)) {
      return { ...r.data, state: "failed", tail: r.data.tail ?? "job process ended without a result" };
    }
    return r.data;
  } catch {
    return undefined;
  }
}

function writeRecord(stateDir: string, rec: JobRecord): void {
  const p = paths(stateDir, rec.opId);
  const tmp = `${p.rec}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  renameSync(tmp, p.rec);
}

/** Records of jobs that are running now. */
export function runningJobs(stateDir: string): Array<{ opId: string; state: "running" }> {
  let names: string[];
  try { names = readdirSync(join(stateDir, "jobs")); } catch { return []; }
  const out: Array<{ opId: string; state: "running" }> = [];
  for (const n of names) {
    if (!n.endsWith(".json") || n.endsWith(".req.json")) continue;
    const id = n.slice(0, -5);
    if (OP_ID_RE.test(id) && readRecord(stateDir, id)?.state === "running") out.push({ opId: id, state: "running" });
  }
  return out;
}

/** `fresh` = this call started the job; false = the op id was known and its stored record is returned (a replay). */
export type StartResult = { kind: "record"; rec: JobRecord; fresh: boolean } | { kind: "busy" };

export function startJob(verb: Verb, req: { opId: string }, project: string, d: ShimDeps): StartResult {
  const existing = readRecord(d.stateDir, req.opId);
  if (existing) return { kind: "record", rec: existing, fresh: false };
  if (!acquireLock(d.stateDir, project, req.opId, d.now())) return { kind: "busy" };
  try {
    const again = readRecord(d.stateDir, req.opId); // lost a race for the same op id
    if (again) { releaseLock(d.stateDir, project, req.opId); return { kind: "record", rec: again, fresh: false }; }
    const p = paths(d.stateDir, req.opId);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    writeFileSync(p.req, JSON.stringify({ verb, req }), { mode: 0o600 });
    // The record exists BEFORE the process: a job that starts at once finds it, and a crash after the spawn leaves a trace.
    const rec: JobRecord = { opId: req.opId, verb, project, state: "running", startedAt: d.now() };
    writeRecord(d.stateDir, rec);
    const base = d.selfArgv ?? [process.execPath, process.argv[1] ?? ""];
    let pid: number;
    try {
      ({ pid } = d.spawnDetached([...base, "--config", d.cfgPath, "--state", d.stateDir, "--job", req.opId], { logFile: p.log }));
    } catch (e) {
      writeRecord(d.stateDir, { ...rec, state: "failed", exit: 70, endedAt: d.now(), tail: "the job process could not start" });
      throw e;
    }
    setLockPid(d.stateDir, project, req.opId, pid);
    // Add the pid only if the job is still the record we wrote: a fast job may already have written its end.
    const now = readRecordRaw(d.stateDir, req.opId);
    if (now?.state === "running" && now.pid === undefined) writeRecord(d.stateDir, { ...now, pid });
    return { kind: "record", rec: { ...rec, pid }, fresh: true };
  } catch (e) {
    releaseLock(d.stateDir, project, req.opId);
    throw e;
  }
}

const cap = (s: string | undefined, n: number): string => (s ?? "").slice(-n);

/** Job mode: runs one stored request and writes its final record. Never throws; always releases the lock. */
export async function runJob(opId: string, d: ShimDeps): Promise<void> {
  const rec = readRecord(d.stateDir, opId);
  if (!rec || rec.state !== "running") return;
  const finish = (state: "done" | "failed", exit: number, tail: string, result?: unknown, limit = 8000): void =>
    writeRecord(d.stateDir, {
      ...rec, state, exit, tail: cap(tail, limit), endedAt: d.now(), ...(result === undefined ? {} : { result }),
    });
  try {
    const stored = JSON.parse(readFileSync(paths(d.stateDir, opId).req, "utf8")) as { verb?: string; req?: unknown };
    const verb = JOB_VERBS.find((v) => v === stored.verb);
    const checked = verb ? REQUESTS[verb].safeParse(stored.req) : undefined;
    const cfgRes = checkConfig(d.cfgPath, { uid: d.uid, stat: d.stat ?? realStat });
    if (!verb || !checked?.success || !cfgRes.ok) return finish("failed", 78, "job request or config is not valid");
    const v = validateRequest(verb, checked.data, cfgRes.cfg);
    const runner = jobRunners[verb];
    if (!v.ok || !v.p || !runner) return finish("failed", 78, v.ok ? "verb not available" : v.message);
    const limit = cfgRes.cfg.limits.jobTailChars;
    const out = await runner(checked.data as never, v.p, { // validated above against REQUESTS[verb]; the registry is keyed by verb
      driver: d.drivers[v.p.driver], cfg: cfgRes.cfg,
      ctx: { opId, stateDir: d.stateDir, exec: d.exec, now: d.now },
    });
    finish(out.ok ? "done" : "failed", out.exit, out.tail ?? "", out.result, limit);
  } catch {
    try { finish("failed", 70, "job crashed"); } catch { /* record stays running; readRecord reports it dead */ }
  } finally {
    releaseLock(d.stateDir, rec.project, opId);
  }
}

export type { HostConfig, HostProjectCfg };
