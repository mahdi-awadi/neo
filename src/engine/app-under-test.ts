// The app under test (ADR-0115 decision 9, spec §6 1.8): the engine starts the project's app from the frozen
// policy's `app` section in the verification worktree, on a free 127.0.0.1 port, waits for its ready path, and
// kills the whole process group at the end. The process runs through the one bounded runner (`runCommand`:
// argv only, scrubbed env, group kill on abort). Never throws.
import { runCommand, type RunCommandResult } from "./run-command";
import type { AppSpec } from "./verify-policy";

export type { AppSpec } from "./verify-policy";

export interface AppDeps {
  /** Run argv until it exits or `signal` aborts (then the process group is killed). `runCommand` in production. */
  spawn(argv: string[], o: { cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<RunCommandResult>;
  fetch(url: string, init: { signal: AbortSignal }): Promise<{ status: number }>;
  freePort(): Promise<number>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface StartAppOpts {
  /** `verify.env`: merged over the scrubbed base env; `PORT` is set last. */
  env?: Record<string, string>;
  /** Used when the spec has no `ready.timeoutMs` (`verify.tester.appStartTimeoutMs`). */
  startTimeoutMs?: number;
  /** The most a stop waits for the exit after the group kill (`verify.tester.appStopTimeoutMs`). */
  stopTimeoutMs?: number;
  /** Aborting stops the app (the verification was cancelled). */
  signal?: AbortSignal;
}

export type StartedApp =
  | { ok: true; url: string; stop(): Promise<void>; log(): string }
  | { ok: false; reason: string; log: string };

const LOG_TAIL_CHARS = 4_000;
const POLL_MS = 200;
const PROBE_MS = 2_000;
const DEFAULT_START_MS = 120_000;
const DEFAULT_STOP_MS = 10_000;

const tail = (r: RunCommandResult | undefined): string => {
  if (!r) return "";
  const t = [r.stdout, r.stderr, r.spawnError ?? ""].filter((x) => x !== "").join("\n");
  return t.length > LOG_TAIL_CHARS ? t.slice(-LOG_TAIL_CHARS) : t;
};

/** Start the app, wait for a 2xx on `ready.path`, and hand back its loopback URL and a stop. */
export async function startApp(spec: AppSpec, worktree: string, d: AppDeps, o: StartAppOpts = {}): Promise<StartedApp> {
  if (o.signal?.aborted) return { ok: false, reason: "the app did not start: cancelled", log: "" };
  let port: number;
  try { port = await d.freePort(); } catch (e) { return { ok: false, reason: `the app did not start: no free port (${(e as Error).message})`, log: "" }; }
  const p = String(port);
  const argv = spec.start.map((w) => w.split("{port}").join(p));
  // Always 127.0.0.1: "localhost" may resolve to ::1, and the app must be reached on loopback only.
  const url = spec.url.split("{port}").join(p).replace(/^http:\/\/localhost(?=:)/, "http://127.0.0.1");
  const base = url.replace(/\/+$/, "");
  const ac = new AbortController();
  let result: RunCommandResult | undefined;
  let exited = false;
  let run: Promise<RunCommandResult>;
  try {
    run = d.spawn(argv, { cwd: worktree, env: { ...(o.env ?? {}), PORT: p }, signal: ac.signal });
  } catch (e) {
    return { ok: false, reason: `the app did not start: ${(e as Error).message}`, log: "" };
  }
  const done = run.then(
    (r) => { result = r; exited = true; return r; },
    (e: unknown) => { result = { exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: String(e), durationMs: 0 }; exited = true; return result; },
  );

  const stopMs = o.stopTimeoutMs ?? DEFAULT_STOP_MS;
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      ac.abort();
      await Promise.race([done, d.sleep(stopMs)]);
    })();
    return stopping;
  };
  const onAbort = (): void => { void stop(); };
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const fail = async (reason: string): Promise<StartedApp> => {
    o.signal?.removeEventListener("abort", onAbort);
    await stop();
    return { ok: false, reason, log: tail(result) };
  };

  const timeoutMs = spec.ready.timeoutMs ?? o.startTimeoutMs ?? DEFAULT_START_MS;
  const end = d.now() + timeoutMs;
  for (;;) {
    if (o.signal?.aborted) return fail("the app did not start: cancelled");
    if (exited) return fail(`the app exited before ready (exit ${result?.exit ?? "none"})`);
    const probe = new AbortController();
    const t = setTimeout(() => probe.abort(), PROBE_MS);
    let status = 0;
    try { status = (await d.fetch(`${base}${spec.ready.path}`, { signal: probe.signal })).status; } catch { /* not up yet */ }
    clearTimeout(t);
    if (status >= 200 && status < 300 && !exited) break;
    if (d.now() >= end) return fail(`the app was not ready on ${spec.ready.path} within ${timeoutMs} ms`);
    await Promise.race([d.sleep(POLL_MS), done]);
  }
  return { ok: true, url: base, stop, log: () => tail(result) };
}

/** A free TCP port on 127.0.0.1 (bind port 0, read it, release it). */
async function freeLoopbackPort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

export const realAppDeps: AppDeps = {
  spawn: (argv, o) => runCommand(argv, { cwd: o.cwd, env: o.env, signal: o.signal, timeoutMs: 0 }),
  fetch: async (url, init) => { const r = await fetch(url, { signal: init.signal, redirect: "manual" }); return { status: r.status }; },
  freePort: freeLoopbackPort,
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
};
