/**
 * Run heads (ADR-0097, spec §4.1): the HEAD of a run's folder at its start and at its end, kept on the order
 * (`orders.base_sha`, `outcomes.head_sha`) whether or not verification is on. An order that made commits has
 * both set and different; the PR link rule reads that (`ledger.ordersByHeads`).
 *
 * Contained like every bookkeeping step (ADR-0010): a fault never reaches the run. A folder that is not a git
 * work tree records nothing. For a lane the folder is its worktree. Generic by design: any lane kind, including
 * the later `pr` lane (T12/T18), gets run heads from the same two call sites in dispatch with no change here.
 */
import { headOf } from "./git-read";
import { faults } from "./fault";
import type { Ledger } from "./ledger";

type HeadsLedger = Pick<Ledger, "orderFacts" | "setOrderStart" | "setOrderEnd">;

/** Shared only between synchronous observers of one launch or completion. */
export interface HeadObservation { folder: string; sha: string | undefined }

export const recordRunHeads = {
  /** Right after `recordOrder`: the start HEAD, unless the order already has a base (W1's earlier-base rule wins). */
  start(ledger: HeadsLedger, orderId: string, folder: string): HeadObservation | undefined {
    return faults.guard("runHeads.start", () => {
      if (ledger.orderFacts(orderId).baseSha !== undefined) return;
      const head = headOf(folder);
      if (head) ledger.setOrderStart(orderId, { baseSha: head });
      return { folder, sha: head };
    }, { folder, orderId });
  },
  /** Right after `recordOutcome` (it is `INSERT OR REPLACE` and would wipe the column): the end HEAD, unless set. */
  end(ledger: HeadsLedger, orderId: string, folder: string): HeadObservation | undefined {
    return faults.guard("runHeads.end", () => {
      if (ledger.orderFacts(orderId).headSha !== undefined) return;
      const head = headOf(folder);
      if (head) ledger.setOrderEnd(orderId, { headSha: head });
      return { folder, sha: head };
    }, { folder, orderId });
  },
};
