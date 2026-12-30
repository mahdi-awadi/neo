import { createHash } from "node:crypto";
import type { GoldenEntry } from "./golden";
import type { GoldenGrade, GradeDeps } from "./golden-grade";
import type { ReplayRun } from "./ledger";

/** An engine receipt binds the grade to the observed replay HEAD, current entry and frozen checks. */
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
function entryDigest(entry: GoldenEntry): string {
  return digest(JSON.stringify([
    entry.cohort, entry.todoId, entry.label, entry.project, entry.folder, entry.workKind, entry.size, entry.brief,
    entry.baseSha, entry.headSha, entry.policyHash, entry.verifyMode, entry.orderIds, entry.how, entry.overlay,
  ]));
}
const objectId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v);

export function goldenReceipt(
  entry: GoldenEntry, runId: number, resultHead: string | undefined, grade: GoldenGrade, gradeJson: string, deps: GradeDeps,
): string | undefined {
  if (!objectId(resultHead) || resultHead === entry.baseSha || grade.resultHead !== resultHead || !deps.policy) return undefined;
  const required = deps.policy.checks.map((check) => check.name);
  return JSON.stringify({ version: 2, runId, resultHead, entry: entryDigest(entry), grade: digest(gradeJson), required });
}

export function goldenAttemptResult(entry: GoldenEntry, run: ReplayRun): "verified" | "failed" | "unavailable" | "incomplete" {
  if (run.state === "running" || run.state === "queued" || run.endedAt === undefined) return "incomplete";
  if (run.state === "unavailable" || run.state === "skipped" || run.grade === "unavailable") return "unavailable";
  if (run.state === "failed" || run.grade === "fail" || (run.verdict && !["ready", "no_change_needed"].includes(run.verdict))) return "failed";
  if (run.state !== "done" || run.grade !== "pass" || !run.verdict || !run.gradeReceipt || !run.gradeJson) return "incomplete";
  try {
    const receipt = JSON.parse(run.gradeReceipt);
    const grade = JSON.parse(run.gradeJson) as GoldenGrade;
    if (receipt.version !== 2 || receipt.runId !== run.id || receipt.entry !== entryDigest(entry) ||
        receipt.grade !== digest(run.gradeJson) || !objectId(receipt.resultHead) || receipt.resultHead === entry.baseSha ||
        receipt.resultHead !== grade.resultHead || grade.grade !== "pass" || grade.tests !== "pass" ||
        grade.uncommitted !== 0 || !Array.isArray(receipt.required) || !Array.isArray(grade.checks) ||
        receipt.required.length !== grade.checks.length) return "incomplete";
    for (const [index, check] of grade.checks.entries()) {
      if (!check || check.name !== receipt.required[index] || typeof check.ok !== "boolean") return "incomplete";
      if (!check.ok) return "failed";
    }
    return "verified";
  } catch { return "incomplete"; }
}
