// Host processes of ONE tool call (ADR-0058): found by the call's marker in /proc/<pid>/environ, walked
// as trees, and killed with a grace. Never by name — this host is shared (no pkill). The /proc reader
// and the signal sender are injectable, so the logic is tested without touching real processes.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { MARKER_ENV, type RunningCall } from "./tool-calls";

export interface ProcFs {
  list(): number[];
  /** The NUL-separated environment, undefined when unreadable (gone, or not ours). */
  environ(pid: number): string | undefined;
  cmdline(pid: number): string[] | undefined;
  ppid(pid: number): number | undefined;
  cwd(pid: number): string | undefined;
  /** When the process started (clock ticks since boot, /proc/<pid>/stat field 22). Optional. */
  start?(pid: number): number | undefined;
}

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The real /proc. */
export const realProcFs: ProcFs = {
  list: () => {
    try {
      return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number);
    } catch {
      return [];
    }
  },
  environ: (pid) => read(`/proc/${pid}/environ`),
  cmdline: (pid) => read(`/proc/${pid}/cmdline`)?.split("\0").filter(Boolean),
  // /proc/<pid>/stat: "pid (comm) state ppid …" — comm may hold spaces and parens, so read after the last ")".
  ppid: (pid) => {
    const s = read(`/proc/${pid}/stat`);
    const rest = s ? s.slice(s.lastIndexOf(")") + 2).split(" ") : undefined;
    return rest ? Number(rest[1]) : undefined;
  },
  cwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  },
  start: (pid) => {
    const s = read(`/proc/${pid}/stat`);
    const rest = s ? s.slice(s.lastIndexOf(")") + 2).split(" ") : undefined;
    return rest ? Number(rest[19]) : undefined; // field 22 overall = index 19 after "pid (comm)"
  },
};

/** The processes of this call: its marker in their environment, or — for the call's own shell, whose
 *  environment predates the `export` — the exact `export <marker>;` in their command line. */
export function markedPids(fs: ProcFs, toolUseId: string): number[] {
  return fs.list().filter(markerCheck(fs, [toolUseId]));
}

function markerCheck(fs: ProcFs, ids: string[]): (pid: number) => boolean {
  const markers = new Set(ids.map(id => `${MARKER_ENV}=${id}`));
  const exports = [...markers].map(marker => `export ${marker};`);
  return pid => {
    if ((fs.environ(pid) ?? "").split("\0").some(entry => markers.has(entry))) return true;
    return (fs.cmdline(pid) ?? []).some(arg => exports.some(prefix => arg.includes(prefix)));
  };
}

// Keep only a bounded set of candidate PIDs per reader. No environment or liveness
// result survives an observation. Marker checks for process control always scan afresh.
const candidates = new WeakMap<ProcFs, Map<string, number>>();

/** The dispatch stall limit and operator status use the same evidence. A task ID alone
 *  proves nothing. Stop at the first matching process and scan the host at most once. */
export function runningCallAlive(calls: readonly RunningCall[], fs: ProcFs, background: readonly unknown[] = []): boolean {
  if (background.length) return true;
  if (!calls.length) return false;
  const ids = calls.map(c => c.toolUseId);
  const matches = markerCheck(fs, ids);
  const key = JSON.stringify(ids);
  let hints = candidates.get(fs);
  if (!hints) { hints = new Map(); candidates.set(fs, hints); }
  const last = hints.get(key);
  if (last !== undefined && matches(last)) return true;
  hints.delete(key);
  const pid = fs.list().find(matches);
  if (pid === undefined) return false;
  if (hints.size >= 64) hints.delete(hints.keys().next().value!);
  hints.set(key, pid);
  return true;
}

/** `root` and every descendant of it. */
export function treeOf(fs: ProcFs, root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const pid of fs.list()) {
    const pp = fs.ppid(pid);
    if (pp !== undefined) kids.set(pp, [...(kids.get(pp) ?? []), pid]);
  }
  const out: number[] = [];
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    if (out.includes(p)) continue;
    out.push(p);
    stack.push(...(kids.get(p) ?? []));
  }
  return out;
}

export interface KillOps {
  /** Re-checked right before each signal: a pid that is no longer ours (reused) is left alone. */
  stillOurs?(pid: number): boolean;
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): boolean;
  alive(pid: number): boolean;
  graceMs: number;
  sleep(ms: number): Promise<void>;
}

/** The real signal sender and liveness check. */
export const realKill: Pick<KillOps, "signal" | "alive"> = {
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  },
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
};

/** SIGTERM every pid; after the grace, SIGKILL the ones still alive. */
export async function killPids(pids: number[], o: KillOps): Promise<{ killed: number[]; survived: number[] }> {
  const uniq = [...new Set(pids)].filter((p) => p > 1 && p !== process.pid);
  const ours = (p: number) => o.stillOurs?.(p) ?? true;
  for (const p of uniq) if (ours(p)) o.signal(p, "SIGTERM");
  const left = uniq.filter((p) => o.alive(p));
  if (left.length) {
    await o.sleep(o.graceMs);
    for (const p of left.filter((x) => o.alive(x) && ours(x))) o.signal(p, "SIGKILL");
  }
  return { killed: uniq.filter((p) => !o.alive(p)), survived: uniq.filter((p) => o.alive(p)) };
}
