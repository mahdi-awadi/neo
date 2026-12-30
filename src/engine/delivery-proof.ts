import { acceptanceDigest } from "./acceptance";
import type { Ledger, TodoRow } from "./ledger";
import type { EvidenceKind, RequiredKind } from "./verdict";

const commit = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const evidenceKind: Record<RequiredKind, EvidenceKind> = {
  checks: "check", review: "review", captures: "capture", migration: "migration", contract: "contract",
  heldout: "heldout", acceptance: "acceptance", reproduction: "reproduction", trailers: "trailers", tester: "tester",
  research: "research", render: "render", rerun: "rerun", browse: "browse",
};

/** Current canonical evidence for this todo and its ordered contract. Sealed and side-lane order folders are distinct. */
export function boundTodoVerification(ledger: Ledger, todo: TodoRow) {
  if (!todo.orderId) return;
  const order = ledger.orderById(todo.orderId);
  const facts = ledger.orderFacts(todo.orderId);
  if (order?.source !== "neo" || order.folder !== todo.folder || facts.todoId !== todo.id || facts.verifyMode !== "enforce" ||
      facts.workKind !== todo.workKind || !commit.test(facts.headSha ?? "") || !commit.test(facts.baseSha ?? "") ||
      !facts.verificationId) return;
  const row = ledger.verificationById(facts.verificationId);
  if (!row || row.orderId !== todo.orderId || row.todoId !== todo.id || row.folder !== todo.folder || row.project !== todo.project ||
      row.workKind !== todo.workKind || row.headSha !== facts.headSha || row.baseSha !== facts.baseSha ||
      row.policyHash !== facts.policyHash || row.acceptanceDigest !== acceptanceDigest(todo.acceptance) ||
      !["settle", "stop", "reverify"].includes(row.trigger)) return;
  return { row, verdict: facts.verdict };
}

/** A missing producer receipt cannot prove a delivery, even if a stored result says pass. */
export function hasDeliveryEvidence(row: NonNullable<ReturnType<typeof boundTodoVerification>>["row"]): boolean {
  if (row.evidence.some(e => !e.ok || e.timedOut) ||
      row.findings.some(f => f.rule === "policy_changed" || f.rule === "history_rewritten")) return false;
  return row.required.every(required => row.evidence.some(e => {
    if (e.kind !== evidenceKind[required]) return false;
    if (required === "captures") return !!e.ref && sha256.test(e.sha256 ?? "");
    if (e.source !== "engine") return false;
    if (required === "review") return e.name === "review" || e.name === "review-vote";
    if (required === "reproduction") return e.name === "reproduced";
    if (required === "heldout") return e.private === true && e.exit === 0;
    return true;
  }));
}
