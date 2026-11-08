/**
 * Process seams of the deploy shim (ADR-0095). Nothing here goes through a shell: every call takes an argv array.
 * The core only sees `ExecFn` and `SpawnFn`, so tests run with fakes and never start a real process.
 */
import { closeSync, existsSync, openSync } from "node:fs";

export interface ExecResult { exit: number; stdout: string; stderr: string }
export interface ExecOpts { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number }
export type ExecFn = (argv: readonly string[], o?: ExecOpts) => Promise<ExecResult>;
/** Starts a process in a new session with its output in `logFile`; it outlives the caller. */
export type SpawnFn = (argv: readonly string[], o: { logFile: string }) => { pid: number };

/** The only environment a child gets unless the caller passes one: a path, nothing inherited. */
const CHILD_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const childEnv = (): Record<string, string> => ({ PATH: CHILD_PATH });

export const realExec: ExecFn = async (argv, o = {}) => {
  if (argv.length === 0) return { exit: 127, stdout: "", stderr: "empty argv" };
  try {
    const proc = Bun.spawn([...argv], {
      cwd: o.cwd,
      env: o.env ?? childEnv(),
      stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => proc.kill(), o.timeoutMs);
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    if (timer) clearTimeout(timer);
    return { exit, stdout, stderr };
  } catch (e) {
    return { exit: 127, stdout: "", stderr: e instanceof Error ? e.message : "spawn failed" };
  }
};

/**
 * A job must survive the end of the SSH session. `setsid` alone does not do that: the process stays in the session's
 * cgroup scope, and logind with KillUserProcesses=yes kills that scope at logout (a half-done migration). The standard
 * fix is a transient scope of the user manager (`systemd-run --user --scope`, which needs lingering, set by
 * install-host.sh): the program runs in a scope that no session owns. Without a user manager the argv is unchanged.
 */
export function scopedArgv(argv: readonly string[], scope: { systemdRun?: string }): string[] {
  return scope.systemdRun ? [scope.systemdRun, "--user", "--scope", "--quiet", "--collect", "--", ...argv] : [...argv];
}

/** The `systemd-run` path and the runtime dir of the user manager, or undefined when there is no user manager to ask. */
export function userScope(uid: number | undefined = process.getuid?.()): { systemdRun: string; runtimeDir: string } | undefined {
  if (uid === undefined) return undefined;
  const runtimeDir = `/run/user/${uid}`;
  const systemdRun = Bun.which("systemd-run", { PATH: CHILD_PATH });
  return systemdRun && existsSync(`${runtimeDir}/bus`) ? { systemdRun, runtimeDir } : undefined;
}

export const realSpawnDetached: SpawnFn = (argv, o) => {
  const fd = openSync(o.logFile, "a", 0o600);
  try {
    const scope = userScope();
    const env = scope ? { ...childEnv(), XDG_RUNTIME_DIR: scope.runtimeDir } : childEnv();
    const proc = Bun.spawn(scopedArgv(argv, scope ?? {}), { env, stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    proc.unref();
    return { pid: proc.pid };
  } finally {
    closeSync(fd);
  }
};
