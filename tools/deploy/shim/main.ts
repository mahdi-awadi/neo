/**
 * The deploy shim entry (ADR-0095). Modes, chosen only from argv (never from SSH_ORIGINAL_COMMAND, which is hostile):
 *   --check-config [path]   validate the host config and exit
 *   --job <opId>            job mode, started by the shim itself
 *   (none)                  request mode: the forced command's SSH_ORIGINAL_COMMAND
 * Flags `--config <path>` and `--state <dir>` come from the trusted authorized_keys command line or from the shim.
 */
import { JOB_VERBS, MAX_REQUEST_BYTES, decodeCommand, type Verb } from "../../../src/engine/deploy-protocol";
import { composeDriver } from "./drivers/compose";
import { coolifyConfigProblems, coolifyDriver } from "./drivers/coolify";
import { realExec, realSpawnDetached } from "./exec";
import { DEFAULT_LIMITS, checkConfig, realStat } from "./host-config";
import { readRecord, runJob, startJob, type ShimDeps } from "./jobs";
import { appendOps } from "./ops-log";
import { NO_OP_ID, buildResponse, exitFor, salvage, type Outcome } from "./request";
import { jobView, readHandlers, jobRunners, validateRequest } from "./verbs";

export const DEFAULT_CONFIG_PATH = "/etc/neo-deploy/config.json";
export const DEFAULT_STATE_DIR = "/var/lib/neo-deploy";

const line = (verb: Verb, opId: string, o: Outcome, max: number): { exit: number; stdout: string } => {
  let stdout = JSON.stringify(buildResponse(verb, opId, o));
  let exit = exitFor(o);
  if (stdout.length > max) {
    const small: Outcome = { ok: false, code: "failed", message: "answer over the response cap" };
    stdout = JSON.stringify(buildResponse(verb, opId, small));
    exit = exitFor(small);
  }
  return { exit, stdout };
};

export async function runRequest(env: { SSH_ORIGINAL_COMMAND?: string }, d: ShimDeps): Promise<{ exit: number; stdout: string }> {
  // Running as root would let a forced command write root-owned state: refuse before touching anything.
  if (d.uid === 0) return line("version", NO_OP_ID, { ok: false, code: "config", message: "refusing to run as root" }, DEFAULT_LIMITS.maxResponseBytes);
  const lim = { ...DEFAULT_LIMITS };
  const log = (verb: string, opId: string, o: Outcome, project?: string, replay = false): void => {
    appendOps(d.stateDir, {
      at: d.now(), opId, verb, ...(project ? { project } : {}), ok: o.ok, ...(o.ok ? {} : { error: o.code }), ...(replay ? { replay: true as const } : {}),
    }, lim);
  };
  const answer = (verb: Verb, opId: string, o: Outcome, project?: string, replay = false) => {
    log(verb, opId, o, project, replay);
    return line(verb, opId, o, lim.maxResponseBytes);
  };

  const original = env.SSH_ORIGINAL_COMMAND;
  const decoded = typeof original === "string" ? decodeCommand(original, MAX_REQUEST_BYTES)
    : { error: { code: "bad_request" as const, message: "no command" } };
  if ("error" in decoded) {
    const s = salvage(original);
    return answer(s.verb, s.opId, { ok: false, ...decoded.error });
  }
  const { verb } = decoded;
  const req = decoded.req as { opId: string; project?: string };

  const cfgRes = checkConfig(d.cfgPath, { uid: d.uid, stat: d.stat ?? realStat });
  if (!cfgRes.ok) return answer(verb, req.opId, { ok: false, code: "config", message: `host config refused: ${cfgRes.problems.length} problem(s)` }, req.project);
  const cfg = cfgRes.cfg;
  Object.assign(lim, cfg.limits);

  try {
    const v = validateRequest(verb, req, cfg);
    if (!v.ok) return answer(verb, req.opId, v, req.project);

    if ((JOB_VERBS as readonly Verb[]).includes(verb)) {
      const jv = verb as (typeof JOB_VERBS)[number];
      if (!jobRunners[jv] || !v.p) return answer(verb, req.opId, { ok: false, code: "internal", message: "verb not available" }, req.project);
      // A rollout the driver's own system is running is not a failure: answer busy (the engine waits) before any job starts.
      // An unreadable driver is not "busy": the job runs and reports the real error. The same op id again still returns its stored record, so only a new `up` asks the driver.
      if (jv === "up" && !readRecord(d.stateDir, req.opId) && await d.drivers[v.p.driver].busy(v.p).catch(() => false)) {
        return answer(verb, req.opId, { ok: false, code: "busy", message: `${v.name} has a rollout running` }, req.project);
      }
      const started = startJob(jv, req, v.name as string, d);
      if (started.kind === "busy") return answer(verb, req.opId, { ok: false, code: "busy", message: `${v.name} has a job running` }, req.project);
      return answer(verb, req.opId, { ok: true, data: jobView(started.rec, cfg.limits.jobTailChars) }, req.project, !started.fresh);
    }
    const handler = readHandlers[verb];
    if (!handler) return answer(verb, req.opId, { ok: false, code: "internal", message: "verb not available" }, req.project);
    const out = await (handler as (r: unknown, c: unknown) => Promise<Outcome>)(req, { cfg, d, ...(v.p ? { p: v.p } : {}) });
    return answer(verb, req.opId, out, req.project);
  } catch {
    return answer(verb, req.opId, { ok: false, code: "internal", message: "verb failed" }, req.project);
  }
}

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

export function realDeps(argv: string[], drivers: ShimDeps["drivers"]): ShimDeps {
  return {
    cfgPath: flag(argv, "--config") ?? DEFAULT_CONFIG_PATH, stateDir: flag(argv, "--state") ?? DEFAULT_STATE_DIR,
    uid: process.getuid?.() ?? 0, exec: realExec, spawnDetached: realSpawnDetached, now: () => Date.now(), drivers,
  };
}

/** Placeholder until `main` builds the real drivers from the shim's deps. */
const noDriver = {
  running: async () => [], busy: async () => false,
  apply: async () => ({ ok: false, exit: 78, tail: "driver not available" }),
};

export async function main(argv: string[]): Promise<number> {
  const d = realDeps(argv, { compose: noDriver, coolify: noDriver });
  d.drivers.compose = composeDriver(d);
  d.drivers.coolify = coolifyDriver(d);
  if (argv.includes("--check-config")) {
    const path = argv[argv.indexOf("--check-config") + 1];
    const res = checkConfig(path && !path.startsWith("--") ? path : d.cfgPath, { uid: d.uid, stat: realStat });
    const problems = res.ok ? coolifyConfigProblems(res.cfg) : res.problems;
    if (problems.length === 0) { console.log("config ok"); return 0; }
    for (const p of problems) console.error(p);
    return 78;
  }
  const job = flag(argv, "--job");
  if (job !== undefined) { await runJob(job, d); return 0; }
  const res = await runRequest({ SSH_ORIGINAL_COMMAND: process.env.SSH_ORIGINAL_COMMAND }, d);
  process.stdout.write(`${res.stdout}\n`);
  return res.exit;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

