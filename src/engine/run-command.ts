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
  /** Explicit finite input only. Other children get EOF at startup. */
  stdin?: Uint8Array;
  /** 0 = no limit (no timer). Absent = the configured `runCommand.timeoutMs`. */
  timeoutMs?: number;
  maxOutputChars?: number;
  env?: Record<string, string>;
  /** Engine-only exact environment for trusted executor clients; default retains scrubbed merging. */
  replaceEnv?: boolean;
  signal?: AbortSignal;
}

/** Drain ordinary output; a stopped child's inherited pipes cannot hold the result open. */
function capture(stream: ReadableStream<Uint8Array> | undefined, max: number): { result: Promise<{ text: string; truncated: boolean }>; cancel: () => void; armStopDeadline: (deadline: number, expire: () => void) => void; drain: () => void } {
  // Bun can strip an initial BOM on each streamed decode. Ignore only the
  // single mark at the start of the pipe, preserving later data verbatim.
  const dec = new TextDecoder("utf-8", { ignoreBOM: true });
  let atStart = true;
  let text = "";
  let truncated = false;
  let finished = false;
  let stopDeadline: number | undefined;
  let expireStop: (() => void) | undefined;
  let drainTurn: ReturnType<typeof setImmediate> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let resolve!: (result: { text: string; truncated: boolean }) => void;
  const result = new Promise<{ text: string; truncated: boolean }>(done => { resolve = done; });
  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (drainTurn) clearImmediate(drainTurn);
    if (!truncated) text += dec.decode();
    resolve({ text: truncated ? `${text}\n[output truncated at ${max} chars]` : text, truncated });
  };
  const cancel = (): void => {
    if (finished) return;
    try { void reader?.cancel().catch(() => {}); } catch { /* keep already captured output */ }
    // Cancellation can reject or never settle; neither can extend a stopped run's deadline.
    finish();
  };
  const pump = async (): Promise<void> => {
    try {
      if (!stream) return;
      reader = stream.getReader();
      while (!finished) {
        const { value, done } = await reader.read();
        if (done || finished) return;
        // Once stop fires, readable pipes must not starve SIGKILL even before parent exit.
        if (stopDeadline !== undefined && Date.now() >= stopDeadline) { expireStop?.(); return; }
        if (truncated) continue;
        const chunk = dec.decode(value, { stream: true });
        if (!chunk) continue;
        text += atStart && chunk.startsWith("\uFEFF") ? chunk.slice(1) : chunk;
        atStart = false;
        if (text.length > max) {
          text = text.slice(0, max);
          truncated = true;
        }
      }
    } catch {
      // A broken pipe ends the read; keep what we have.
    } finally {
      try { reader?.releaseLock(); } catch { /* a failed stream must not replace the result */ }
      finish();
    }
  };
  void pump();
  return { result, cancel, armStopDeadline(deadline, expire) {
    stopDeadline = deadline;
    expireStop = expire;
  }, drain() {
    if (finished || drainTurn) return;
    // Give pending reads and the I/O poll phase a chance to deliver produced bytes.
    // The check phase then closes inherited pipes without waiting for escaped EOF.
    drainTurn = setImmediate(cancel);
  } };
}

export async function runCommand(cmd: string[], opts: RunCommandOpts): Promise<RunCommandResult> {
  const t0 = Date.now();
  const timeoutMs = opts.timeoutMs ?? cfgDefault.timeoutMs;
  const max = opts.maxOutputChars ?? cfgDefault.maxOutputChars;
  const fail = (msg: string): RunCommandResult => ({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: msg, durationMs: Date.now() - t0 });
  if (cmd.length === 0) return fail("empty command");
  // Cancellation known before launch must not create a process or inspect its executable/env.
  // Keep the post-spawn abort check too: the signal may change while a child is starting.
  if (opts.signal?.aborted) return { exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: Date.now() - t0 };

  let proc: Bun.Subprocess<"ignore" | Uint8Array, "pipe", "pipe">;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.replaceEnv === true ? { ...(opts.env ?? {}) } : { ...runCommandBaseEnv(), ...(opts.env ?? {}) },
      stdin: opts.stdin instanceof Uint8Array ? opts.stdin : "ignore",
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
  let parentExited = false;
  let stopDeadline = 0;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stdout = capture(proc.stdout, max);
  const stderr = capture(proc.stderr, max);
  let stopExpired = false;
  const expireStop = (): void => {
    if (stopExpired) return;
    stopExpired = true;
    signalGroup("SIGKILL");
    stdout.cancel();
    stderr.cancel();
  };
  const finishStoppedOutput = (): void => {
    if (!stopped || !parentExited) return;
    // Preserve final group cleanup even when pipe cancellation lets us clear the grace timer early.
    signalGroup("SIGKILL");
    stdout.drain();
    stderr.drain();
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopDeadline = Date.now() + cfgDefault.killGraceMs;
    stdout.armStopDeadline(stopDeadline, expireStop);
    stderr.armStopDeadline(stopDeadline, expireStop);
    signalGroup("SIGTERM");
    killTimer = setTimeout(expireStop, Math.max(0, stopDeadline - Date.now()));
    finishStoppedOutput();
  };
  const exit = proc.exited.then(code => {
    parentExited = true;
    finishStoppedOutput();
    return code;
  });
  const timer = startLimitTimer(timeoutMs, () => { timedOut = true; stop(); }); // 0 = no limit, no timer
  const onAbort = (): void => stop();
  if (opts.signal?.aborted) stop();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  const [exited, out, err] = await Promise.all([exit, stdout.result, stderr.result]);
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
