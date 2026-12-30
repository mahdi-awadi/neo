import { createHash } from "node:crypto";
import type { GoldenEntry } from "./golden";
import type { GoldenGrade, GradeDeps } from "./golden-grade";
import type { ReplayRun } from "./ledger";
import type { VerifyMode } from "./verify-cfg";
import { policyHash } from "./verify-policy";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
function entryDigest(entry: GoldenEntry): string {
  return digest(JSON.stringify([
    entry.cohort, entry.todoId, entry.label, entry.project, entry.folder, entry.workKind, entry.size, entry.brief,
    entry.baseSha, entry.headSha, entry.policyHash, entry.verifyMode, entry.orderIds, entry.how, entry.overlay,
  ]));
}
const objectId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v);
const digestId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

export function gradingContract(entry: GoldenEntry, deps: GradeDeps, verifyMode: VerifyMode): string | undefined {
  if (!deps.policy || !deps.executionContract || policyHash(deps.policy) !== entry.policyHash) return undefined;
  return digest(JSON.stringify([entry.policyHash, verifyMode, deps.projectChecks, deps.bug, deps.executionContract]));
}

interface GradeReceipt {
  version: 3;
  runId: number;
  resultHead: string;
  entry: string;
  grade: string;
  required: string[];
  contract: string;
  binding?: string;
}
const bindReceipt = (r: GradeReceipt): string =>
  digest(JSON.stringify([r.version, r.runId, r.resultHead, r.entry, r.grade, r.required, r.contract]));

export function goldenReceipt(
  entry: GoldenEntry, runId: number, resultHead: string, grade: GoldenGrade, gradeJson: string, deps: GradeDeps, contract: string,
): string | undefined {
  if (!objectId(resultHead) || grade.resultHead !== resultHead || !deps.policy) return undefined;
  const required = deps.policy.checks.map((check) => check.name);
  const receipt: GradeReceipt = { version: 3, runId, resultHead, entry: entryDigest(entry), grade: digest(gradeJson), required, contract };
  return JSON.stringify({ ...receipt, binding: bindReceipt(receipt) });
}

type Attempt = { kind: "verified" | "failed" | "unavailable" | "incomplete"; contract?: string };

export function goldenAttemptResult(entry: GoldenEntry, run: ReplayRun): Attempt {
  if (run.state === "running" || run.state === "queued" || run.endedAt === undefined) return { kind: "incomplete" };
  if (run.state === "unavailable" || run.state === "skipped" || run.grade === "unavailable") return { kind: "unavailable" };
  // Known launch failures remain visible even if there is no settled grade. Their missing
  // receipt makes the set ineligible for efficiency claims.
  if (run.state === "failed" && !run.grade) return { kind: "failed" };
  if (run.state !== "done" || !run.gradeReceipt || !run.gradeJson) return { kind: "incomplete" };
  try {
    const receipt = JSON.parse(run.gradeReceipt) as GradeReceipt;
    const grade = JSON.parse(run.gradeJson) as GoldenGrade;
    if (receipt.version !== 3 || receipt.binding !== bindReceipt(receipt) ||
        receipt.runId !== run.id || receipt.entry !== entryDigest(entry) ||
        receipt.grade !== digest(run.gradeJson) || !objectId(receipt.resultHead) || !digestId(receipt.contract) ||
        receipt.resultHead !== grade.resultHead || grade.grade !== run.grade) return { kind: "incomplete" };
    const contract = receipt.contract;
    if (grade.grade === "fail") return { kind: "failed", contract };
    if (grade.grade !== "pass" || grade.tests !== "pass" || !run.verdict || receipt.resultHead === entry.baseSha ||
        grade.uncommitted !== 0 || !Array.isArray(receipt.required) || !Array.isArray(grade.checks) ||
        receipt.required.length !== grade.checks.length) return { kind: "incomplete" };
    for (const [index, check] of grade.checks.entries()) {
      if (!check || check.name !== receipt.required[index] || typeof check.ok !== "boolean") return { kind: "incomplete" };
    }
    const ok = grade.checks.every((check) => check.ok) && ["ready", "no_change_needed"].includes(run.verdict);
    return { kind: ok ? "verified" : "failed", contract };
  } catch { return { kind: "incomplete" }; }
}
