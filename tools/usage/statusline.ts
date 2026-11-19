// P0 T13 (ADR-0113, probe P5 in docs/sdk-notes.md): the optional second source of the plan windows. An operator-installed
// status line writer (example: tools/usage/statusline-writer.ts; Neo never installs it, decision D1) drops the
// `rate_limits` object of the status line input in a JSON file; `usage.statusLine.path` names it ("" = off).
// Documented input (code.claude.com/docs/en/statusline): `rate_limits.{five_hour,seven_day}.{used_percentage 0-100,
// resets_at epoch s}`. `spend_limit` (a gateway spend cap) is not a plan window and is skipped. The file is untrusted:
// size-capped, parsed in a try, numbers checked.
import { readFileSync, statSync } from "node:fs";
import type { RateLimitSampleData } from "../../src/engine/spend-sink";

/** The writer's file holds one small object; anything larger is not its file. */
export const STATUS_LINE_MAX_BYTES = 64 * 1024;
const WINDOWS = ["five_hour", "seven_day"] as const;

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** One sample per plan window with a percent 0-100 and a reset after `atMs`; the share is a fraction (percent / 100). */
export function statusLineSamples(input: unknown, atMs: number): RateLimitSampleData[] {
  const rl = obj(obj(input)?.rate_limits);
  if (!rl) return [];
  const out: RateLimitSampleData[] = [];
  for (const type of WINDOWS) {
    const w = obj(rl[type]);
    const pct = w?.used_percentage, reset = w?.resets_at;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    if (typeof reset !== "number" || !Number.isInteger(reset) || reset * 1000 <= atMs) continue;
    out.push({ type, utilization: Math.round(pct * 10) / 1000, resetsAt: reset, status: null, via: "statusline" });
  }
  return out;
}

/** The file's write time (`mtimeMs` raw, for the next compare; `at` whole ms, for the events) and its samples, when `path` is set and the file is newer than `lastAt`;
 *  undefined when off, missing, not newer, too large or not JSON. Never throws. */
export function readStatusLineFile(path: string, lastAt: number): { mtimeMs: number; at: number; samples: RateLimitSampleData[] } | undefined {
  if (!path) return undefined;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.mtimeMs <= lastAt || st.size > STATUS_LINE_MAX_BYTES) return undefined;
    const at = Math.floor(st.mtimeMs);
    return { mtimeMs: st.mtimeMs, at, samples: statusLineSamples(JSON.parse(readFileSync(path, "utf8")), at) };
  } catch {
    return undefined;
  }
}
