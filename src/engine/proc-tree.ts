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
  /** CPU time used (clock ticks): the process's own and that of the children it has reaped. Optional. */
  cpuTicks?(pid: number): number | undefined;
  /** Whether it holds an ESTABLISHED TCP connection, loopback included; undefined = unknown. Optional. */
  established?(pid: number): boolean | undefined;
  /** Optional, read-only evidence about inherited input. Never used for process control. */
  children?(pid: number): number[];
  stdinSocket?(pid: number): string | undefined;
  readingStdin?(pid: number): boolean;
}

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const gone = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";

/** The socket inodes of its descriptors, matched against the TCP tables of ITS network namespace
 *  (a container has its own). State 01 is ESTABLISHED. Anything unreadable is unknown. */
function establishedTcp(pid: number): boolean | undefined {
  try {
    const inodes = new Set<string>();
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        if (inode) inodes.add(inode);
      } catch (e) {
        if (!gone(e)) return undefined; // a descriptor closed meanwhile holds nothing
      }
    }
    if (!inodes.size) return false;
    for (const table of ["tcp", "tcp6"]) {
      let rows: string;
      try {
        rows = readFileSync(`/proc/${pid}/net/${table}`, "utf8");
      } catch (e) {
        if (table === "tcp6" && gone(e)) continue; // IPv6 is off
        return undefined;
      }
      for (const row of rows.split("\n").slice(1)) {
        const f = row.trim().split(/\s+/);
        if (f[3] === "01" && inodes.has(f[9]!)) return true;
      }
    }
    return false;
  } catch {
    return undefined;
  }
}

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
  children: pid => read(`/proc/${pid}/task/${pid}/children`)?.trim().split(/\s+/).map(Number).filter(n => n > 1) ?? [],
  stdinSocket: pid => {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/0`);
      return /^socket:\[\d+\]$/.test(target) ? target : undefined;
    } catch { return undefined; }
  },
  readingStdin: pid => {
    // Linux syscall numbers differ by ABI. Unsupported or restricted /proc gives no evidence.
    const nr = process.arch === "x64" ? "0" : process.arch === "arm64" ? "63" : undefined;
    if (!nr || read(`/proc/${pid}/wchan`)?.trim() !== "unix_stream_data_wait") return false;
    const fields = read(`/proc/${pid}/syscall`)?.trim().split(/\s+/, 2);
    return fields?.[0] === nr && fields[1] === "0x0";
  },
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
  cpuTicks: (pid) => {
    const s = read(`/proc/${pid}/stat`);
    // utime, stime, cutime, cstime: fields 14-17 overall.
    const ticks = s ? s.slice(s.lastIndexOf(")") + 2).split(" ").slice(11, 15).map(Number) : [];
    return ticks.length === 4 && ticks.every(Number.isFinite) ? ticks.reduce((a, b) => a + b, 0) : undefined;
  },
  established: establishedTcp,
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
  return background.length > 0 || runningCallPid(calls, fs) !== undefined;
}

// Most foreground shells are direct children of an SDK worker. Start with
// recent children. These are only hints, never a limit on the full search.
function nearbyShell(fs: ProcFs, matches: (pid: number) => boolean): number | undefined {
  if (!fs.children) return undefined;
  try {
    for (const worker of fs.children(process.pid).slice(-32).reverse()) {
      const shell = fs.children(worker).slice(-32).reverse().find(matches);
      if (shell !== undefined) return shell;
    }
  } catch { /* Missing or restricted task lists still get the normal lookup. */ }
  return undefined;
}

function runningCallPid(calls: readonly RunningCall[], fs: ProcFs): number | undefined {
  const ids = calls.filter(c => c.tool === "Bash").map(c => c.toolUseId);
  if (!ids.length) return undefined;
  const matches = markerCheck(fs, ids);
  const key = JSON.stringify(ids);
  let hints = candidates.get(fs);
  if (!hints) { hints = new Map(); candidates.set(fs, hints); }
  const last = hints.get(key);
  if (last !== undefined && matches(last)) return last;
  hints.delete(key);
  const pid = nearbyShell(fs, matches) ?? fs.list().find(matches);
  if (pid === undefined) return undefined;
  if (hints.size >= 64) hints.delete(hints.keys().next().value!);
  hints.set(key, pid);
  return pid;
}

/** A single marked foreground shell and its child share fd 0 with no input
 * source. A pipe or file, ambiguous ownership, or a process that disappears
 * while reading /proc can never establish this. Do not retain any descriptor,
 * command or environment data. */
function inheritedInputWait(call: RunningCall, pid: number, fs: ProcFs): boolean {
  if (call.tool !== "Bash" || !fs.stdinSocket || !fs.readingStdin) return false;
  const marker = `${MARKER_ENV}=${call.toolUseId}`;
  const shell = (p: number) => fs.cmdline(p)?.some(arg => arg.includes(`export ${marker};`));
  const parent = shell(pid) ? pid : fs.ppid(pid);
  if (!parent || (parent !== pid && !shell(parent))) return false;
  const socket = fs.stdinSocket(parent);
  if (!socket) return false;
  const children = parent === pid ? fs.children?.(pid) ?? [] : [pid];
  for (const child of children.slice(0, 16)) {
    if (fs.readingStdin(child) && fs.stdinSocket(child) === socket && fs.ppid(child) === parent
        && fs.environ(child)?.split("\0").includes(marker)) return true;
  }
  return false;
}

export function runningCallEvidence(calls: readonly RunningCall[], fs: ProcFs, background: readonly unknown[] = []): {
  liveCommand?: true; stdinBlocked?: true;
} {
  // An unrelated background job can explain silence but cannot rule out
  // a blocked foreground reader. Only one foreground Bash call is actionable.
  const checkInput = calls.length === 1 && calls[0]!.tool === "Bash" && fs.stdinSocket && fs.readingStdin;
  if (background.length && !checkInput) return { liveCommand: true };
  let live = background.length > 0;
  try {
    const pid = runningCallPid(calls, fs);
    if (pid !== undefined) {
      live = true;
      if (checkInput && inheritedInputWait(calls[0]!, pid, fs)) return { liveCommand: true, stdinBlocked: true };
    }
  } catch { /* Missing input evidence must not hide a verified live command. */ }
  return live ? { liveCommand: true } : {};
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
