/**
 * W8 launch facts (ADR-0109, ADR-0120 amendment 4): the capability facts `decideMainPlacement` reads, from real probes.
 * Placement reads facts synchronously under the queue's launch lock, so each probe runs in the background and its
 * result is cached for `parallel.probeTtlMs` and re-probed from half that age on a read. Fail closed: before the first
 * result, once it is older than the time to live, on any error, timeout, truncation or unset host setting, a probed
 * fact reads false.
 *
 * - A project with one slot (`parallelSlots` missing or 1: today) runs no probe and reads all-false facts.
 * - git: `rev-parse` of HEAD in the canonical folder, with the configured absolute git binary and engine Git HOME.
 * - local executor: the explicit `parallel.localDockerHost` socket validated as W8's executor validates it, plus the
 *   owned root, Docker binary and Docker config the executor needs. No ambient DOCKER_HOST or context.
 * - docker: the daemon answers `version` on that endpoint.
 * - check image: `image inspect` of `parallel.checkImages[project]` on that endpoint shows that exact digest. Never a pull.
 * - sealed profile: the composition supplies a sealed main-workspace runtime producer (read live, no probe).
 * - frozen checks: the canonical folder has an operator-accepted verify policy (read live from the ledger).
 */
import { dirname } from "node:path";
import { localImageInspection, validateLocalDockerEndpoint, type ExecutorPathReader } from "./main-check-executor";
import type { ParallelCfg } from "./parallel-cfg";
import { runCommand, type RunCommandResult } from "./run-command";

export interface LaunchProbeFacts {
  gitAvailable: boolean; sealedProfileAvailable: boolean; localExecutorAvailable: boolean;
  checkImageLocal: boolean; dockerAvailable: boolean; frozenChecksAvailable: boolean;
}
export const NO_LAUNCH_FACTS: Readonly<LaunchProbeFacts> = Object.freeze({
  gitAvailable: false, sealedProfileAvailable: false, localExecutorAvailable: false,
  checkImageLocal: false, dockerAvailable: false, frozenChecksAvailable: false,
});
export interface LaunchProbeDeps {
  cfg: ParallelCfg;
  /** The project's configured main slots, read live (`parallelSlots[project] ?? 1`). */
  slots(project: string): number;
  sealedProfile(): boolean;
  acceptedPolicy(folder: string): boolean;
  pathFacts: ExecutorPathReader;
  run?: typeof runCommand;
  now(): number;
}
export interface LaunchProbes {
  facts(project: string, folder: string): LaunchProbeFacts;
  /** Resolves when every probe started so far has ended (tests and boot ordering only). */
  settled(): Promise<void>;
}
type Probed = Pick<LaunchProbeFacts, "gitAvailable" | "localExecutorAvailable" | "dockerAvailable" | "checkImageLocal">;
const NONE: Probed = { gitAvailable: false, localExecutorAvailable: false, dockerAvailable: false, checkImageLocal: false };

export function createLaunchProbes(d: LaunchProbeDeps): LaunchProbes {
  const cfg = d.cfg, execute = d.run ?? runCommand;
  const cache = new Map<string, { at: number; facts: Probed }>(), running = new Map<string, Promise<void>>();
  const passed = (r: RunCommandResult) => r.exit === 0 && !r.timedOut && !r.truncated && !r.spawnError;
  const control = { timeoutMs: cfg.controlTimeoutMs, maxOutputChars: cfg.maxOutputChars, replaceEnv: true as const };

  async function git(folder: string): Promise<boolean> {
    if (!cfg.gitBinary || !cfg.gitHome) return false;
    const r = await execute([cfg.gitBinary, "--no-optional-locks", "-C", folder, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      ...control, cwd: folder, env: { PATH: dirname(cfg.gitBinary), HOME: cfg.gitHome, LANG: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } });
    return passed(r) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/.test(r.stdout);
  }
  async function probe(project: string, folder: string): Promise<Probed> {
    const out: Probed = { ...NONE };
    try { out.gitAvailable = await git(folder); } catch { /* false */ }
    try {
      const { localDockerHost, ownedRoot, dockerBinary, dockerConfigDir } = cfg;
      if (!localDockerHost || !ownedRoot || !dockerBinary || !dockerConfigDir) return out;
      const endpoint = await validateLocalDockerEndpoint(localDockerHost, [folder, ownedRoot], d.pathFacts);
      if ("error" in endpoint) return out;
      out.localExecutorAvailable = true;
      // The executor's own host environment for its Docker CLI: no inherited DOCKER_HOST, context or credentials.
      const docker = (args: string[]) => execute([dockerBinary, "--host", endpoint.uri, "--config", dockerConfigDir, ...args], {
        ...control, cwd: dockerConfigDir, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: dockerConfigDir, DOCKER_CONFIG: dockerConfigDir } });
      const version = await docker(["version", "--format", "{{.Server.Version}}"]);
      if (!passed(version) || !version.stdout.trim()) return out;
      out.dockerAvailable = true;
      const image = Object.hasOwn(cfg.checkImages, project) ? cfg.checkImages[project] : undefined;
      if (!image) return out;
      const inspected = await docker(["image", "inspect", "--", image]);
      out.checkImageLocal = passed(inspected) && localImageInspection(inspected.stdout, image) !== undefined;
    } catch { /* what was proved before the fault stays; the rest is false */ }
    return out;
  }
  function refresh(project: string, folder: string, key: string): void {
    if (running.has(key)) return;
    const p = probe(project, folder).then((facts) => { cache.set(key, { at: d.now(), facts }); })
      .catch(() => { cache.set(key, { at: d.now(), facts: NONE }); })
      .finally(() => { running.delete(key); });
    running.set(key, p);
  }
  return {
    facts(project, folder) {
      if (!(d.slots(project) > 1)) return NO_LAUNCH_FACTS;
      const key = JSON.stringify([project, folder]), entry = cache.get(key);
      const age = entry ? d.now() - entry.at : Infinity, fresh = age < cfg.probeTtlMs;
      // Re-probe from half the time to live, so a project read often (a claim, then its rechecks across a long
      // prepare) keeps fresh facts and is not refused by a fact that only went stale.
      if (age >= cfg.probeTtlMs / 2) refresh(project, folder, key);
      return { ...(fresh ? entry!.facts : NONE), sealedProfileAvailable: d.sealedProfile(), frozenChecksAvailable: d.acceptedPolicy(folder) };
    },
    async settled() { while (running.size) await Promise.allSettled([...running.values()]); },
  };
}
