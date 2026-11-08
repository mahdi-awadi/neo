/**
 * Per-project job lock (spec §5.6). Bun has no flock binding, so the lock is an exclusive-create file naming the
 * holder's op id and pid; a holder whose pid is gone is stale and is replaced. A file that cannot be read is
 * treated as held until it is older than STALE_UNREADABLE_MS (fail closed: never two jobs for one project).
 */
import { mkdirSync, openSync, closeSync, linkSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NAME_RE } from "../../../src/engine/deploy-protocol";

const STALE_UNREADABLE_MS = 60_000;
interface Holder { opId: string; pid: number }

const lockPath = (stateDir: string, project: string): string => {
  if (!NAME_RE.test(project)) throw new Error("bad project name");
  return join(stateDir, "locks", `${project}.lock`);
};

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function readHolder(p: string, now: number): Holder | "held" | "stale" {
  try {
    const h = JSON.parse(readFileSync(p, "utf8")) as Holder;
    if (typeof h.opId === "string" && Number.isInteger(h.pid) && h.pid > 0) return h;
  } catch { /* fall through */ }
  try { return now - statSync(p).mtimeMs > STALE_UNREADABLE_MS ? "stale" : "held"; } catch { return "stale"; }
}

/** Takes the lock for `opId` (held by the calling process until `setLockPid`). */
export function acquireLock(stateDir: string, project: string, opId: string, now: number, beforeClaim?: () => void): boolean {
  const p = lockPath(stateDir, project);
  mkdirSync(join(stateDir, "locks"), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(p, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify({ opId, pid: process.pid })); } finally { closeSync(fd); }
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const h = readHolder(p, now);
    if (h === "held" || (typeof h === "object" && pidAlive(h.pid))) return false;
    beforeClaim?.(); // test seam: the window between judging the lock stale and taking it
    if (!claimStale(p, h, now)) return false;
  }
  return false;
}

/**
 * Removes a lock judged stale, atomically: the file is renamed to a name only this call knows, then looked at. If it
 * is not the stale holder we judged (another caller replaced it in between), the live lock is put back and this call
 * gives up. A plain unlink would delete the other caller's fresh lock and let two jobs run for one project.
 * Returns true when the stale lock is gone and the caller may try to create its own.
 */
function claimStale(p: string, judged: Holder | "held" | "stale", now: number): boolean {
  const claim = `${p}.claim.${process.pid}.${crypto.randomUUID()}`;
  try { renameSync(p, claim); } catch { return true; } // already gone: nobody holds it, try to create
  const got = readHolder(claim, now);
  const same = typeof judged === "object"
    ? typeof got === "object" && got.opId === judged.opId && got.pid === judged.pid
    : got === "stale";
  if (same) { try { unlinkSync(claim); } catch { /* removed */ } return true; }
  try { linkSync(claim, p); } catch { /* the slot was taken again: that holder keeps it */ }
  try { unlinkSync(claim); } catch { /* removed */ }
  return false;
}

/** Hands the lock to the job process. A no-op when the lock is gone or no longer this op's. */
export function setLockPid(stateDir: string, project: string, opId: string, pid: number): void {
  const p = lockPath(stateDir, project);
  const h = readHolder(p, Date.now());
  if (typeof h !== "object" || h.opId !== opId) return;
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ opId, pid }), { mode: 0o600 });
  renameSync(tmp, p);
}

export function releaseLock(stateDir: string, project: string, opId: string): void {
  const p = lockPath(stateDir, project);
  const h = readHolder(p, Date.now());
  if (typeof h === "object" && h.opId === opId) { try { unlinkSync(p); } catch { /* already gone */ } }
}

/** Projects whose lock is held by a live process. */
export function heldLocks(stateDir: string, now: number): string[] {
  let names: string[];
  try { names = readdirSync(join(stateDir, "locks")); } catch { return []; }
  const out: string[] = [];
  for (const n of names) {
    if (!n.endsWith(".lock")) continue;
    const project = n.slice(0, -5);
    if (!NAME_RE.test(project)) continue;
    const h = readHolder(lockPath(stateDir, project), now);
    if (h === "held" || (typeof h === "object" && pidAlive(h.pid))) out.push(project);
  }
  return out.sort();
}
