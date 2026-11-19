/**
 * The Hermes Agent race harness (ADR-0123; plan v2 B.3, decision D8 (b)): the optional third column of the weekly race.
 *
 * A golden entry runs through Hermes Agent (Nous Research) in a Docker container, in the runner's sealed clone, with
 * the same model and effort a Neo dispatch of that size gets. The runner grades it with the same `gradeRun` and writes
 * a `replay_runs` row under its own harness key (`hermes-<version>.<cfg hash>`).
 *
 * Billing: the operator's explicit API-credit key only (`claudeAuth.apiKeyEnv`, default NEO_CLAUDE_API_KEY), handed to
 * the docker CLI's env and passed into the container by NAME (`-e ANTHROPIC_API_KEY`), never on an argv. No key = the
 * run is not started ("unavailable"); there is never a fallback to the subscription. Hermes v0.23.2 talks to
 * api.anthropic.com over the native Messages API (it mandates that wire for this host), not the OpenAI shim.
 *
 * Containment, per run: an internal Docker network with no route out; an egress proxy container (the same image) that
 * is the only one with a route, tunnelling CONNECT to `replay.hermes.egressAllow` only; the agent container on the
 * internal network alone, as UID 10000, `--cap-drop ALL`, no-new-privileges, read-only root, a tmpfs `/tmp`, memory,
 * pid and CPU caps, `--pull never`. Mounts: the sealed clone (read-write) and the run's output folder, nothing else; a
 * fence root that meets a mount refuses the run. All three objects are named per run and removed in `finally`, also
 * after a timeout (killing the docker client does not stop a container).
 *
 * Off by default: `replay.hermes.enabled`, a key and a weekly token cap above 0 are all needed.
 */
import { createHash } from "node:crypto";
import { lchownSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { COMMIT_LINE } from "./claude-code-harness";
import { HERMES_HARNESS, type HermesCfg } from "./efficiency-cfg";
import type { GoldenEntry } from "./golden";
import { hermesCapHold, type HermesWeek } from "./golden-loop";
export { hermesWeek } from "./golden-loop";
import type { OrderSize } from "./order-size";
import type { ReplayOutcome } from "./replay";
import { runCommand, runCommandBaseEnv, type RunCommandOpts, type RunCommandResult } from "./run-command";

export { HERMES_HARNESS };

/** The image's unprivileged user (the official image refuses to run its gateway as root). */
export const HERMES_UID = 10000;
/** The env name the container reads the key from (Hermes's Anthropic provider). Only the name is on an argv. */
export const KEY_ENV_IN_CONTAINER = "ANTHROPIC_API_KEY";
const PROXY_PORT = 3128;
const MAX_PROMPT_CHARS = 100_000;
const MAX_OUTPUT_CHARS = 4_000_000;
const MINUTE_MS = 60_000;
const DOCKER_STEP_MS = 60_000;
/** The commit identity inside the container (no host git config is mounted). Part of the harness hash. */
export const GIT_IDENTITY = { GIT_AUTHOR_NAME: "Hermes race", GIT_AUTHOR_EMAIL: "hermes-race@localhost", GIT_COMMITTER_NAME: "Hermes race", GIT_COMMITTER_EMAIL: "hermes-race@localhost" } as const;
export const NO_VERDICT = "no verdict (Hermes Agent has no verify step); the golden grade decides";

/** The model and effort a Neo dispatch of this size gets (the same seam as the claude-code baseline). */
export type HermesModelFor = (size: OrderSize) => { model: string; effort?: string } | { error: string };

/** A profile model (`sonnet`, `opus`, `claude-…[1m]`) → the id the API takes: a full `claude-` id as it is, an alias
 *  through `replay.hermes.models`; else why not. */
export function apiModelId(model: string, models: Record<string, string>): { id: string } | { error: string } {
  const m = model.replace(/\[1m\]$/i, "").trim();
  if (/^claude-[A-Za-z0-9._-]+$/.test(m)) return { id: m };
  const id = models[m];
  return id ? { id } : { error: `no API model id for "${m}" (set replay.hermes.models.${m})` };
}

/** Why a mount and a fence root meet (equal, one inside the other), or undefined. */
export function fenceProblem(mounts: string[], fence: string[]): string | undefined {
  const inside = (child: string, parent: string): boolean => {
    const r = relative(parent, child);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  for (const m of mounts.map((p) => resolve(p))) {
    for (const f of fence.map((p) => resolve(p))) {
      if (inside(m, f) || inside(f, m)) return `the mount ${m} meets the fenced path ${f}`;
    }
  }
  return undefined;
}

/** The three Docker objects of one run; unique per run (a random part guards a reused run id). */
export function runNames(runId: number, rand: string = crypto.randomUUID().slice(0, 8)): { network: string; proxy: string; agent: string } {
  const base = `neo-hermes-r${runId}-${rand}`;
  return { network: `${base}-net`, proxy: `${base}-proxy`, agent: `${base}-agent` };
}

const hardening = (cfgMemMb: number, pids: number, cpus: number): string[] => [
  "--pull", "never", "--init",
  "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--read-only",
  // The base image declares VOLUME /opt/data: a tmpfs there means no anonymous volume is ever created.
  "--tmpfs", "/opt/data:rw,size=16m,mode=0700",
  "--memory", `${cfgMemMb}m`, "--memory-swap", `${cfgMemMb}m`,
  "--pids-limit", String(pids), "--cpus", String(cpus),
];

/** The egress proxy: detached, on the default bridge (the network connect adds the run's internal network). */
export function proxyArgs(cfg: Pick<HermesCfg, "docker" | "egressAllow">, image: string, names: { proxy: string }): string[] {
  return [
    cfg.docker, "run", "-d", "--rm", "--name", names.proxy, "--network", "bridge",
    "--user", `${HERMES_UID}:${HERMES_UID}`, ...hardening(128, 64, 1),
    "-e", `NEO_EGRESS_ALLOW=${cfg.egressAllow.join(",")}`, "-e", `NEO_EGRESS_PORT=${PROXY_PORT}`,
    image, "python3", "/opt/neo/egress-proxy.py",
  ];
}

export interface AgentRun { image: string; names: { network: string; proxy: string; agent: string }; clone: string; out: string; model: string; effort?: string }

/** The agent container and the `hermes chat` one-shot it runs. The brief is a file in the output folder. */
export function agentArgs(cfg: Pick<HermesCfg, "docker" | "memoryMb" | "pids" | "cpus" | "toolsets" | "maxTurns">, r: AgentRun): string[] {
  const proxy = `http://${r.names.proxy}:${PROXY_PORT}`;
  return [
    cfg.docker, "run", "--rm", "--name", r.names.agent, "--network", r.names.network,
    "--user", `${HERMES_UID}:${HERMES_UID}`, ...hardening(cfg.memoryMb, cfg.pids, cfg.cpus),
    "--tmpfs", `/tmp:rw,exec,size=2g,uid=${HERMES_UID},gid=${HERMES_UID},mode=0700`,
    "-v", `${r.clone}:/work`, "-v", `${r.out}:/out`, "-w", "/work",
    "-e", "HOME=/tmp", "-e", "HERMES_HOME=/tmp/hermes-home", "-e", "HERMES_WRITE_SAFE_ROOT=/tmp",
    "-e", `HTTPS_PROXY=${proxy}`, "-e", `https_proxy=${proxy}`, "-e", `HTTP_PROXY=${proxy}`, "-e", `http_proxy=${proxy}`,
    // Local calls (a test server the agent starts) never go to the proxy, which would refuse them.
    "-e", "NO_PROXY=localhost,127.0.0.1,::1", "-e", "no_proxy=localhost,127.0.0.1,::1",
    ...Object.entries(GIT_IDENTITY).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    // By name only: docker reads the value from its own env, so it is on no argv.
    "-e", KEY_ENV_IN_CONTAINER,
    r.image,
    "/opt/hermes/.venv/bin/hermes", "chat", "--oneshot", "--query-file", "/out/brief.txt", "--format", "stream-json",
    "--provider", "anthropic", "--model", r.model, ...(r.effort ? ["--reasoning", r.effort] : []),
    "-t", cfg.toolsets.join(","), "--yolo", "--ignore-user-config", "--source", "tool",
    ...(cfg.maxTurns > 0 ? ["--max-turns", String(cfg.maxTurns)] : []),
  ];
}

/** The harness: sha `hermes-<version>` (dots become `_`), cfg = the hash of the image id, the argv templates, the
 *  commit line and identity, the bounds and the resolved model per size. A new image or model is a new harness. */
export function hermesHarness(version: string, imageId: string, cfg: HermesCfg, models: Partial<Record<OrderSize, { model: string; effort?: string } | { error: string }>>): { sha: string; cfgHash: string } {
  const names = { network: "<net>", proxy: "<proxy>", agent: "<agent>" };
  const picked = {
    version, imageId,
    proxy: proxyArgs(cfg, "<image>", names),
    agent: agentArgs(cfg, { image: "<image>", names, clone: "<clone>", out: "<out>", model: "<model>", effort: "<effort>" }),
    commitLine: COMMIT_LINE, timeoutMinutes: cfg.timeoutMinutes, models,
  };
  return { sha: `hermes-${version.replace(/\./g, "_")}`, cfgHash: createHash("sha256").update(JSON.stringify(picked)).digest("hex") };
}

export interface HermesResult { exitCode: number; text: string; tokens: number; error?: string }

/** The `result` record of `--format stream-json` (the last one); undefined when there is none. */
export function parseStreamResult(stdout: string): HermesResult | undefined {
  let found: HermesResult | undefined;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    // A `session_id:` line can precede the JSON on the same line; take the object from its first brace.
    const at = t.indexOf("{\"type\"");
    if (at < 0) continue;
    let v: Record<string, unknown>;
    try { v = JSON.parse(t.slice(at)) as Record<string, unknown>; } catch { continue; }
    if (v.type !== "result") continue;
    const tok = (v.tokens && typeof v.tokens === "object" ? v.tokens : {}) as Record<string, unknown>;
    const total = typeof tok.total === "number" && Number.isFinite(tok.total) && tok.total >= 0 ? Math.round(tok.total) : 0;
    found = {
      exitCode: typeof v.exit_code === "number" ? v.exit_code : -1,
      text: typeof v.text === "string" ? v.text : "",
      tokens: total,
      ...(typeof v.error === "string" && v.error ? { error: v.error } : {}),
    };
  }
  return found;
}

/** The image's id and its `neo.hermes.version` label (`docker image inspect`), or why not. */
export function parseImageInspect(stdout: string): { id: string; version: string } | { error: string } {
  let v: unknown;
  try { v = JSON.parse(stdout); } catch { return { error: "docker image inspect gave no JSON" }; }
  const img = (Array.isArray(v) ? v[0] : undefined) as { Id?: unknown; Config?: { Labels?: Record<string, unknown> } } | undefined;
  const id = typeof img?.Id === "string" ? img.Id : "";
  const version = img?.Config?.Labels?.["neo.hermes.version"];
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) return { error: "the image has no id" };
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return { error: "the image has no neo.hermes.version label (build it from tools/replay/hermes)" };
  return { id, version };
}

export type Docker = (argv: string[], opts: RunCommandOpts) => Promise<RunCommandResult>;

export interface HermesRunDeps {
  cfg: HermesCfg;
  model: HermesModelFor;
  /** The API-credit key, read by name through the env loader; undefined = not set (the run is unavailable). */
  apiKey: () => string | undefined;
  /** The env name the key is read from (for the message). */
  keyEnv: string;
  /** The cohort's Hermes runs of the last 7 days: tokens, and runs of unknown spend. */
  spentThisWeek: (cohort: string) => HermesWeek;
  /** More roots the run may never see (the held-out overlay store). */
  denyAlso: () => string[];
  now: () => number;
  /** Test seams. */
  docker?: Docker;
  /** Hand the clone and output folder to the container user and back (root daemon only); default a recursive lchown. */
  chown?: (path: string, uid: number, gid: number) => void;
  getuid?: () => number;
  timeoutMs?: number;
}

function chownTree(path: string, uid: number, gid: number): void {
  lchownSync(path, uid, gid);
  if (!lstatSync(path).isDirectory()) return;
  for (const name of readdirSync(path)) chownTree(join(path, name), uid, gid);
}

const firstLine = (s: string): string => s.trim().split("\n").filter((l) => !/out of sync/.test(l))[0]?.slice(0, 300) ?? "";

/** Unavailable = the run did not start, so it is `failed` (never graded): an ungraded refusal, not a Hermes fail. */
const notStarted = (why: string): ReplayOutcome => ({ state: "failed", detail: `not started: ${why}` });

/** Why Hermes cannot run before any container exists (key, cap); undefined = it may. Also used by `harness()`. */
export function hermesBlocked(cfg: HermesCfg, hasKey: boolean, keyEnv: string, week?: HermesWeek): string | undefined {
  if (!cfg.enabled) return "replay.hermes is off (set replay.hermes.enabled)";
  if (!hasKey) return `unavailable: ${keyEnv} is not set (Hermes runs on API credits only; it never uses the subscription)`;
  return hermesCapHold(cfg.weekTokens, week);
}

/** One Hermes run in `clone`. Never throws. `failed` = it did not run (never graded); `done` = graded. */
export async function runHermes(e: GoldenEntry, clone: { path: string; fence: string[] }, run: { runId: number; batch: string }, d: HermesRunDeps): Promise<ReplayOutcome> {
  const key = d.apiKey();
  const blocked = hermesBlocked(d.cfg, key !== undefined && key !== "", d.keyEnv, d.spentThisWeek(e.cohort));
  if (blocked) return notStarted(blocked);
  const m = d.model(e.size);
  if ("error" in m) return notStarted(`no Claude model for a ${e.size} order: ${m.error}`);
  const id = apiModelId(m.model, d.cfg.models);
  if ("error" in id) return notStarted(id.error);
  const prompt = `${e.brief}\n\n${COMMIT_LINE}`;
  if (prompt.length > MAX_PROMPT_CHARS) return notStarted(`the brief is longer than ${MAX_PROMPT_CHARS} characters`);
  const docker = d.docker ?? runCommand;
  const step = (argv: string[], env?: Record<string, string>): Promise<RunCommandResult> => docker(argv, { cwd: tmpdir(), timeoutMs: DOCKER_STEP_MS, maxOutputChars: 200_000, ...(env ? { env } : {}) });

  const insp = await step([d.cfg.docker, "image", "inspect", d.cfg.image]);
  if (insp.spawnError) return notStarted(`docker did not start: ${insp.spawnError}`);
  const img = insp.exit === 0 ? parseImageInspect(insp.stdout) : { error: `the image ${d.cfg.image} is not built (docker build -t ${d.cfg.image} tools/replay/hermes)` };
  if ("error" in img) return notStarted(img.error);

  let out: string;
  try {
    out = mkdtempSync(join(tmpdir(), "neo-hermes-"));
    writeFileSync(join(out, "brief.txt"), prompt);
  } catch (err) {
    return notStarted(`no output folder: ${err instanceof Error ? err.message : String(err)}`);
  }
  const fenced = fenceProblem([clone.path, out], [...clone.fence, ...d.denyAlso()]);
  if (fenced) {
    rmSync(out, { recursive: true, force: true });
    return notStarted(fenced);
  }
  const names = runNames(run.runId);
  const uid = (d.getuid ?? process.getuid)?.() ?? -1;
  const chown = d.chown ?? chownTree;
  const owner = (() => { try { const s = lstatSync(clone.path); return { uid: s.uid, gid: s.gid }; } catch { return undefined; } })();
  let handedOver = false;
  try {
    // A root daemon hands both mounts to the container user (the image refuses root) and takes them back after.
    if (uid === 0 && !owner) return notStarted(`the clone ${clone.path} is not readable`);
    if (uid === 0 && owner) {
      chown(clone.path, HERMES_UID, HERMES_UID);
      chown(out, HERMES_UID, HERMES_UID);
      handedOver = true;
    } else if (uid !== HERMES_UID) {
      return notStarted(`the engine runs as UID ${uid}; the race needs root (to hand the clone to UID ${HERMES_UID}) or UID ${HERMES_UID}`);
    }
    const net = await step([d.cfg.docker, "network", "create", "--internal", names.network]);
    if (net.exit !== 0) return notStarted(`no internal network: ${firstLine(net.stderr) || net.spawnError || `exit ${net.exit}`}`);
    const px = await step(proxyArgs(d.cfg, img.id, names));
    if (px.exit !== 0) return notStarted(`the egress proxy did not start: ${firstLine(px.stderr) || `exit ${px.exit}`}`);
    const conn = await step([d.cfg.docker, "network", "connect", names.network, names.proxy]);
    if (conn.exit !== 0) return notStarted(`the egress proxy is not on the run network: ${firstLine(conn.stderr) || `exit ${conn.exit}`}`);

    const startedAt = d.now();
    const r = await docker(agentArgs(d.cfg, { image: img.id, names, clone: clone.path, out, model: id.id, ...(m.effort ? { effort: m.effort } : {}) }), {
      cwd: tmpdir(),
      env: { [KEY_ENV_IN_CONTAINER]: key! },
      // Hermes's `--run-budget` is refused by its one-shot gateway (v0.23.2): this bound is the only one; the
      // containers go in `finally` either way.
      timeoutMs: d.timeoutMs ?? d.cfg.timeoutMinutes * MINUTE_MS,
      maxOutputChars: MAX_OUTPUT_CHARS,
    });
    const minutes = Math.max(0, (d.now() - startedAt) / MINUTE_MS);
    if (r.spawnError) return notStarted(`docker did not start: ${r.spawnError}`);
    if (r.timedOut) return { state: "done", interventions: 0, minutes, detail: `timed out after ${Math.round(minutes)} min (tokens unknown); ${NO_VERDICT}` };
    const res = parseStreamResult(r.stdout);
    if (!res) return { state: "failed", detail: `Hermes gave no result (exit ${r.exit}): ${firstLine(r.stderr) || firstLine(r.stdout)}` };
    // An error before any spend (a refused key, a bad model) means the harness did not run.
    if (res.exitCode !== 0 && res.tokens === 0) return { state: "failed", detail: `Hermes refused: ${firstLine(res.error ?? res.text) || `exit ${res.exitCode}`}` };
    return { state: "done", tokens: res.tokens, interventions: 0, minutes, detail: res.exitCode === 0 ? NO_VERDICT : `Hermes ended with exit ${res.exitCode}; ${NO_VERDICT}` };
  } catch (err) {
    return { state: "failed", detail: `the harness failed: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    // Killing the docker client never stops a container: remove all three by name, every time.
    for (const argv of [[d.cfg.docker, "rm", "-f", "-v", names.agent, names.proxy], [d.cfg.docker, "network", "rm", names.network]]) {
      try { await step(argv); } catch { /* best effort; the names are unique per run */ }
    }
    if (handedOver && owner) {
      try { chown(clone.path, owner.uid, owner.gid); } catch { /* grading reports an unreadable clone */ }
    }
    rmSync(out, { recursive: true, force: true });
  }
}

/** `docker image inspect <image>` run synchronously (for `harness()`, which the runner calls before a batch). */
export function inspectImageSync(docker: string, image: string): { id: string; version: string } | { error: string } {
  try {
    const r = Bun.spawnSync([docker, "image", "inspect", image], { env: runCommandBaseEnv(), timeout: 15_000, stdout: "pipe", stderr: "ignore" });
    if (r.exitCode !== 0) return { error: `the image ${image} is not built (docker build -t ${image} tools/replay/hermes)` };
    return parseImageInspect(r.stdout.toString());
  } catch (err) {
    return { error: `docker did not answer: ${err instanceof Error ? err.message : String(err)}` };
  }
}
