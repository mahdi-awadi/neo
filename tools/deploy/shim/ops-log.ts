/**
 * The append-only ops log (spec §5.6): one JSON line per call, rotated at a size cap. At most `keep` files exist
 * (the active one plus keep-1 archives named ops.jsonl.1 .. ops.jsonl.<keep-1>, newest first).
 * Every line has a `seq`: 1, 2, 3 ... with no repeat and no gap, kept in `ops.seq` so it survives rotation. The engine
 * keeps the last seq it judged and can tell when a status window no longer reaches it (a line it never saw).
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface OpsEntry {
  seq: number; at: number; opId: string; verb: string; project?: string; ok: boolean; error?: string;
  /** A job verb sent again with an op id the host already knew: it ran nothing and is logged apart from the first call. */
  replay?: true;
}
export interface OpsLimits { opsLogMaxBytes: number; opsLogKeep: number }

const file = (stateDir: string, i = 0) => join(stateDir, i === 0 ? "ops.jsonl" : `ops.jsonl.${i}`);

function rotate(stateDir: string, keep: number): void {
  if (keep <= 1) { unlinkSync(file(stateDir)); return; }
  const oldest = file(stateDir, keep - 1);
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let i = keep - 2; i >= 0; i--) if (existsSync(file(stateDir, i))) renameSync(file(stateDir, i), file(stateDir, i + 1));
}

const seqFile = (stateDir: string) => join(stateDir, "ops.seq");
const lockFile = (stateDir: string) => join(stateDir, "ops.seq.lock");
const LOCK_TRIES = 200;
const LOCK_WAIT_MS = 5;
const LOCK_STALE_MS = 10_000;

const lastSeqOnDisk = (stateDir: string, keep: number): number => {
  let best = 0;
  for (let i = 0; i < Math.max(keep, 1); i++) {
    let text: string;
    try { text = readFileSync(file(stateDir, i), "utf8"); } catch { continue; }
    for (const l of text.split("\n")) {
      try { const e = JSON.parse(l) as { seq?: unknown }; if (typeof e.seq === "number" && e.seq > best) best = e.seq; } catch { /* torn line */ }
    }
  }
  return best;
};

function readCounter(stateDir: string, keep: number): number {
  try {
    const n = Number(readFileSync(seqFile(stateDir), "utf8").trim());
    if (Number.isSafeInteger(n) && n >= 0) return n;
  } catch { /* no counter yet, or unreadable: rebuild it from the log */ }
  return lastSeqOnDisk(stateDir, keep);
}

/** Runs `fn` while holding the counter lock (exclusive create). A lock left by a dead shim is broken after LOCK_STALE_MS. */
function withSeqLock<T>(stateDir: string, fn: () => T): T {
  const lock = lockFile(stateDir);
  for (let i = 0; i < LOCK_TRIES; i++) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      try { return fn(); } finally { try { unlinkSync(lock); } catch { /* already gone */ } }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch { /* raced */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
  throw new Error("ops log is locked");
}

/** Appends one line with the next seq. Never throws: a full disk must not turn a verb into a crash. Returns whether it was written. */
export function appendOps(stateDir: string, e: Omit<OpsEntry, "seq">, lim: OpsLimits): boolean {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    return withSeqLock(stateDir, () => {
      const seq = readCounter(stateDir, lim.opsLogKeep) + 1;
      const line = `${JSON.stringify({ seq, ...e })}\n`;
      const p = file(stateDir);
      if (existsSync(p) && statSync(p).size + Buffer.byteLength(line) > lim.opsLogMaxBytes && statSync(p).size > 0) {
        rotate(stateDir, lim.opsLogKeep);
      }
      appendFileSync(p, line, { mode: 0o600 });
      const tmp = `${seqFile(stateDir)}.${process.pid}.tmp`;
      writeFileSync(tmp, String(seq), { mode: 0o600 });
      renameSync(tmp, seqFile(stateDir));
      return true;
    });
  } catch {
    return false;
  }
}

/** Where the log stands: the newest seq given out, and the oldest seq still on disk (head + 1 when the log is empty). */
export function opsRange(stateDir: string, keep: number): { head: number; floor: number } {
  const head = readCounter(stateDir, keep);
  for (let i = Math.max(keep, 1) - 1; i >= 0; i--) {
    let text: string;
    try { text = readFileSync(file(stateDir, i), "utf8"); } catch { continue; }
    for (const l of text.split("\n")) {
      try { const e = JSON.parse(l) as { seq?: unknown }; if (typeof e.seq === "number") return { head, floor: e.seq }; } catch { /* torn line */ }
    }
  }
  return { head, floor: head + 1 };
}

/** The newest `limit` entries (newest first) whose verb is in `verbs`, across the rotated files; `cut` = more matched than returned. */
export function readOpsWindow(stateDir: string, keep: number, limit: number, verbs: readonly string[]): { entries: OpsEntry[]; cut: boolean } {
  const out: OpsEntry[] = [];
  for (let i = 0; i < Math.max(keep, 1) && out.length <= limit; i++) {
    let text: string;
    try { text = readFileSync(file(stateDir, i), "utf8"); } catch { continue; }
    const lines = text.split("\n").filter(Boolean);
    for (let j = lines.length - 1; j >= 0 && out.length <= limit; j--) {
      try {
        const e = JSON.parse(lines[j] as string) as OpsEntry;
        if (typeof e.verb === "string" && verbs.includes(e.verb)) out.push(e);
      } catch { /* a torn line is skipped */ }
    }
  }
  return { entries: out.slice(0, limit), cut: out.length > limit };
}

export const readOps = (stateDir: string, keep: number, limit: number, verbs: readonly string[]): OpsEntry[] =>
  readOpsWindow(stateDir, keep, limit, verbs).entries;
