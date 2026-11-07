/**
 * The deploy evidence lookup (WCCA W5, spec 2026-11-06-wcca-w5-hosts.md §3.10, AC I.1).
 *
 * A deploy may only be proposed for a sha whose checks passed under the same frozen policy. This reads the W1
 * ledger fact (`passingVerificationAt`, an exact match on folder, sha and policy hash); it is not a second
 * verification path. Fail closed: an empty policy hash, a missing fact or a thrown read is "no evidence".
 */
import type { Ledger } from "./ledger";

/** The newest passing verification of exactly this folder, sha and policy hash: `at` is its end time. */
export function findEvidence(
  ledger: Pick<Ledger, "passingVerificationAt">, folder: string, sha: string, policyHash: string,
): { at: number } | undefined {
  if (folder === "" || sha === "" || policyHash === "") return undefined;
  try {
    const at = ledger.passingVerificationAt(folder, sha, policyHash);
    return typeof at === "number" && Number.isFinite(at) ? { at } : undefined;
  } catch {
    return undefined;
  }
}
