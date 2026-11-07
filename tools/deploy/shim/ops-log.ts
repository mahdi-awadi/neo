/**
 * The append-only ops log (spec §5.6): one JSON line per call, rotated at a size cap. At most `keep` files exist
 * (the active one plus keep-1 archives named ops.jsonl.1 .. ops.jsonl.<keep-1>, newest first).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export interface OpsEntry { at: number; opId: string; verb: string; project?: string; ok: boolean; error?: string }
export interface OpsLimits { opsLogMaxBytes: number; opsLogKeep: number }

const file = (stateDir: string, i = 0) => join(stateDir, i === 0 ? "ops.jsonl" : `ops.jsonl.${i}`);

function rotate(stateDir: string, keep: number): void {
  if (keep <= 1) { unlinkSync(file(stateDir)); return; }
  const oldest = file(stateDir, keep - 1);
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let i = keep - 2; i >= 0; i--) if (existsSync(file(stateDir, i))) renameSync(file(stateDir, i), file(stateDir, i + 1));
}

/** Appends one line. Never throws: a full disk must not turn a verb into a crash. Returns whether it was written. */
export function appendOps(stateDir: string, e: OpsEntry, lim: OpsLimits): boolean {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify(e)}\n`;
    const p = file(stateDir);
    if (existsSync(p) && statSync(p).size + Buffer.byteLength(line) > lim.opsLogMaxBytes && statSync(p).size > 0) {
      rotate(stateDir, lim.opsLogKeep);
    }
    appendFileSync(p, line, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** The newest `limit` entries (newest first) whose verb is in `verbs`, across the rotated files. */
export function readOps(stateDir: string, keep: number, limit: number, verbs: readonly string[]): OpsEntry[] {
  const out: OpsEntry[] = [];
  for (let i = 0; i < Math.max(keep, 1) && out.length < limit; i++) {
    let text: string;
    try { text = readFileSync(file(stateDir, i), "utf8"); } catch { continue; }
    const lines = text.split("\n").filter(Boolean);
    for (let j = lines.length - 1; j >= 0 && out.length < limit; j--) {
      try {
        const e = JSON.parse(lines[j] as string) as OpsEntry;
        if (typeof e.verb === "string" && verbs.includes(e.verb)) out.push(e);
      } catch { /* a torn line is skipped */ }
    }
  }
  return out;
}
