/** Shared established security-kit report normalization. Reports already contain filterNew results. */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SecuritySignals } from "./review";
export const UNAVAILABLE_SECURITY_SIGNALS: SecuritySignals = { available: false, incomplete: false, findings: [] };
const UNAVAILABLE = UNAVAILABLE_SECURITY_SIGNALS;
export function readSecuritySignals(worktree: string, label: string, now: number): SecuritySignals {
  const dir = join(worktree, ".security", "reports");
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.startsWith(`${label}-`) && n.endsWith(".json")).sort().reverse(); } catch { return UNAVAILABLE; }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (statSync(p).mtimeMs < now - 1000) continue; // not from this scan
      const j = JSON.parse(readFileSync(p, "utf8")) as { incomplete?: unknown; findings?: unknown } | null;
      if (!j || !Array.isArray(j.findings)) return UNAVAILABLE;
      const findings = (j.findings as Array<Record<string, unknown>>).map((f) => ({
        severity: String(f.severity ?? "unknown"),
        ...(typeof f.file === "string" ? { file: f.file } : {}),
        ...(typeof f.line === "number" ? { line: f.line } : {}),
        text: String(f.message ?? f.rule ?? ""),
      }));
      const incomplete = j.incomplete === true || (Array.isArray(j.incomplete) && j.incomplete.length > 0);
      return { available: true, incomplete, findings };
    } catch {
      return UNAVAILABLE;
    }
  }
  return UNAVAILABLE;
}
