/** One bounded command runner (world-class plan W0.4): every command the engine runs itself goes through
 *  here. Never throws; kills the whole process group on timeout/abort; caps captured output; runs the
 *  child with a scrubbed env (fail closed: no secrets unless a name is on the allow-list). */
import { nonNegMs, startLimitTimer } from "./limits";
import { scrubWorkerEnv, type EnvScrubOptions } from "./worker-env";

export interface RunCommandCfg {
  /** 0 = no limit. */
  timeoutMs: number;
  maxOutputChars: number;
  killGraceMs: number;
}

export const DEFAULT_RUN_COMMAND_CFG: RunCommandCfg = { timeoutMs: 0, maxOutputChars: 200_000, killGraceMs: 5_000 };

/** Config `runCommand`: a field that is not a positive finite number keeps its default; `timeoutMs` also takes 0 (= no limit, the default). */
export function readRunCommandCfg(raw: unknown): RunCommandCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (k: keyof RunCommandCfg): number => {
    const v = r[k];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : DEFAULT_RUN_COMMAND_CFG[k];
  };
  return { timeoutMs: nonNegMs(r.timeoutMs, DEFAULT_RUN_COMMAND_CFG.timeoutMs), maxOutputChars: pick("maxOutputChars"), killGraceMs: pick("killGraceMs") };
}

export interface RunCommandResult {
  exit: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnError?: string;
  durationMs: number;
}

let cfgDefault: RunCommandCfg = DEFAULT_RUN_COMMAND_CFG;
let scrubDefault: EnvScrubOptions | undefined;

export function setRunCommandCfg(c: RunCommandCfg): void {
  cfgDefault = c;
}

/** The daemon's scrub options. Forced to strip mode with no inherited names: a gate command never
 *  needs the SDK auth keys. `undefined` → the allow-list only. */
export function setRunCommandScrub(o: EnvScrubOptions | undefined): void {
  scrubDefault = o ? { ...o, mode: "strip", inherit: new Set() } : undefined;
}

const ENV_ALLOW = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TERM", "SHELL", "TZ", "BUN_INSTALL", "NODE_ENV"];

function processEnvRecord(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) out[k] = v;
  return out;
}

/** The env a command starts with before `opts.env` is merged over it. */
export function runCommandBaseEnv(): Record<string, string> {
  if (scrubDefault) return scrubWorkerEnv(processEnvRecord(), scrubDefault).env;
  const out: Record<string, string> = {};
  for (const k of ENV_ALLOW) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface RunCommandOpts {
  cwd: string;
  /** 0 = no limit (no timer). Absent = the configured `runCommand.timeoutMs`. */
  timeoutMs?: number;
  maxOutputChars?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

/** Read a stream to its end, keeping at most `max` chars (the head) and draining the rest. */
async function capture(stream: ReadableStream<Uint8Array> | undefined, max: number): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const dec = new TextDecoder();
  let text = "";
  let truncated = false;
  try {
    for await (const chunk of stream) {
      if (truncated) continue;
      text += dec.decode(chunk, { stream: true });
      if (text.length > max) {
        text = text.slice(0, max);
        truncated = true;
      }
    }
    if (!truncated) text += dec.decode();
  } catch {
    // a broken pipe ends the read; keep what we have
  }
  if (truncated) text += `\n[output truncated at ${max} chars]`;
  return { text, truncated };
}

export async function runCommand(cmd: string[], opts: RunCommandOpts): Promise<RunCommandResult> {
  const t0 = Date.now();
  const timeoutMs = opts.timeoutMs ?? cfgDefault.timeoutMs;
  const max = opts.maxOutputChars ?? cfgDefault.maxOutputChars;
  const fail = (msg: string): RunCommandResult => ({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: msg, durationMs: Date.now() - t0 });
  if (cmd.length === 0) return fail("empty command");

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: { ...runCommandBaseEnv(), ...(opts.env ?? {}) },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-proc.pid, sig);
    } catch {
      try { proc.kill(sig); } catch { /* already gone */ }
    }
  };

  let timedOut = false;
  let stopped = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), cfgDefault.killGraceMs);
  };
  const timer = startLimitTimer(timeoutMs, () => { timedOut = true; stop(); }); // 0 = no limit, no timer
  const onAbort = (): void => stop();
  if (opts.signal?.aborted) stop();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  const [exited, out, err] = await Promise.all([proc.exited, capture(proc.stdout, max), capture(proc.stderr, max)]);
  if (timer) clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  opts.signal?.removeEventListener("abort", onAbort);
  // Anything left in the group after a normal exit is not waited for; a stopped run kills it all.
  if (stopped) signalGroup("SIGKILL");

  return {
    exit: stopped ? null : exited,
    stdout: out.text,
    stderr: err.text,
    timedOut,
    truncated: out.truncated || err.truncated,
    durationMs: Date.now() - t0,
  };
}
