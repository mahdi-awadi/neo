// P0 T13 example: a status line command that saves the plan windows for the meter (`usage.statusLine.path`).
// Neo never installs it (decision D1: the operator's own files stay theirs). To use it, the operator adds to
// ~/.claude/settings.json:
//   "statusLine": { "type": "command", "command": "bun --no-env-file /home/neo/tools/usage/statusline-writer.ts /home/<you>/.claude/neo-rate-limits.json" }
// and sets `usage.statusLine.path` in Neo's config.json to the same file. Keep the file outside any git tree.
// It keeps ONLY `rate_limits` (the input also carries cwd, session ids and PR links), writes a temp file and renames it
// (Claude Code cancels a script that still runs when a new update comes), mode 600, and prints a short status line.
import { chmodSync, renameSync, writeFileSync } from "node:fs";

const MAX_INPUT_BYTES = 1024 * 1024;

/** The line Claude Code shows: the two plan windows as whole percents, or nothing before the first response. */
export function statusText(rl: unknown): string {
  const r = rl && typeof rl === "object" ? (rl as Record<string, { used_percentage?: unknown } | undefined>) : {};
  const part = (label: string, w: { used_percentage?: unknown } | undefined) =>
    typeof w?.used_percentage === "number" && Number.isFinite(w.used_percentage) ? `${label} ${Math.round(w.used_percentage)}%` : "";
  return [part("5h", r.five_hour), part("7d", r.seven_day)].filter(Boolean).join(" · ");
}

/** Saves `{ rate_limits }` from the status line input to `path`; returns the status text. Absent windows save nothing. */
export function saveRateLimits(input: string, path: string): string {
  if (input.length > MAX_INPUT_BYTES) return "";
  let rl: unknown;
  try { rl = (JSON.parse(input) as { rate_limits?: unknown }).rate_limits; } catch { return ""; }
  if (!rl || typeof rl !== "object") return "";
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ rate_limits: rl }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return statusText(rl);
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) { process.stderr.write("usage: statusline-writer.ts <file>\n"); process.exit(2); }
  try { process.stdout.write(`${saveRateLimits(await Bun.stdin.text(), path)}\n`); } catch { process.stdout.write("\n"); }
}
