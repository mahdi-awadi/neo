/** Shared established security-kit report normalization. Reports already contain filterNew results. */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SecuritySignals } from "./review";
export const UNAVAILABLE_SECURITY_SIGNALS: SecuritySignals = { available: false, incomplete: false, findings: [] };
const UNAVAILABLE = UNAVAILABLE_SECURITY_SIGNALS;
/** Strict protocol is opt-in for neutral workspace evidence. Canonical legacy readers retain
 * their established warning semantics. The kit identity string is diagnostic, never proof. */
export const WORKSPACE_SECURITY_REPORT_PROTOCOL = "neo-security-report-v1";
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function strictReport(j: Record<string, unknown>): boolean {
  return j.reportProtocol === WORKSPACE_SECURITY_REPORT_PROTOCOL &&
    Array.isArray(j.incomplete) && j.incomplete.every(p => record(p) && typeof p.tool === "string" && p.tool.length > 0 && typeof p.detail === "string" && p.detail.length > 0) &&
    Array.isArray(j.findings) && j.findings.every(f => record(f) &&
      typeof f.severity === "string" && ["critical", "high", "medium", "low"].includes(f.severity) &&
      typeof f.tool === "string" && ["semgrep", "gitleaks", "osv", "trivy", "gosec", "hadolint", "zap"].includes(f.tool) &&
      typeof f.rule === "string" && typeof f.message === "string" && typeof f.file === "string" &&
      Number.isSafeInteger(f.line) && Number(f.line) >= 0 && typeof f.fingerprint === "string" && f.fingerprint.length > 0);
}
export function readSecuritySignals(worktree: string, label: string, now: number, options: { strictWorkspaceReport?: boolean } = {}): SecuritySignals {
  const unavailable = options.strictWorkspaceReport ? { ...UNAVAILABLE, incomplete: true } : UNAVAILABLE;
  const dir = join(worktree, ".security", "reports");
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.startsWith(`${label}-`) && n.endsWith(".json")).sort().reverse(); } catch { return unavailable; }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (statSync(p).mtimeMs < now - 1000) continue; // not from this scan
      const j = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown> | null;
      if (!j || !Array.isArray(j.findings) || (options.strictWorkspaceReport && !strictReport(j))) return unavailable;
      const findings = (j.findings as Array<Record<string, unknown>>).map((f) => ({
        severity: String(f.severity ?? "unknown"),
        ...(typeof f.file === "string" ? { file: f.file } : {}),
        ...(typeof f.line === "number" ? { line: f.line } : {}),
        text: String(f.message ?? f.rule ?? ""),
      }));
      const incomplete = j.incomplete === true || (Array.isArray(j.incomplete) && j.incomplete.length > 0);
      return { available: true, incomplete, findings };
    } catch {
      return unavailable;
    }
  }
  return unavailable;
}
