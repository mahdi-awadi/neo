/**
 * Run heads (ADR-0097, spec §4.1): the HEAD of a run's folder at its start and at its end, kept on the order
 * (`orders.base_sha`, `outcomes.head_sha`) whether or not verification is on. An order that made commits has
 * both set and different; the PR link rule reads that (`ledger.ordersByHeads`).
 *
 * Git observation failures are contained (ADR-0010). Errors committing the order or its outcome still
 * reach the caller. For a lane the folder is its worktree. Generic by design: any lane kind, including
 * the later `pr` lane (T12/T18), gets run heads from the same two call sites in dispatch with no change here.
 */
import { headOf, launchWorktreeFacts } from "./git-read";
import { faults } from "./fault";
import type { Cause, Ledger, OrderEndFacts } from "./ledger";
import type { Order, Provider } from "../types";

type HeadsLedger = Pick<Ledger, "orderFacts" | "setOrderStart" | "setOrderEnd">;

/** Shared only between synchronous observers of one launch or completion. */
export interface HeadObservation { folder: string; sha: string | undefined; mainWorktree?: string }

/** Sample before taking the write lock. In a private workspace the only allowed
 * source is the supplied reader, even if it fails or has no HEAD. */
function observe(order: Order, read?: () => string | undefined): HeadObservation {
  const { id: orderId, folder } = order;
  return { folder, sha: faults.guard("runHeads.observe", read ?? (() => headOf(folder)), { orderId, folder }) };
}

/** Persist a canonical launch and its initial facts in a single SQLite commit.
 * A private launch already has its own binding transaction and Git authority. */
export function recordStartedOrder(ledger: Ledger, order: Order, links?: { cause?: Cause; parentOrderId?: string }, todoId?: number, sampleMainWorktree = false): HeadObservation {
  const worktrees = sampleMainWorktree
    ? faults.guard("runHeads.worktrees", () => launchWorktreeFacts(order.folder), { orderId: order.id, folder: order.folder })
    : undefined;
  const sampled = observe(order, worktrees?.head ? () => worktrees.head : undefined);
  if (worktrees) sampled.mainWorktree = worktrees.mainWorktree;
  ledger.transaction(() => {
    ledger.recordOrder(order, links);
    recordRunHeads.start(ledger, order.id, order.folder, sampled);
    if (todoId !== undefined) ledger.setOrderStart(order.id, { todoId });
  });
  return sampled;
}

/** Make the resumable session and result visible together. The verified HEAD
 * can supersede the observation, but commit attribution needs the observed HEAD. */
export function recordFinishedOrder(ledger: Ledger, order: Order, result: {
  status: "done" | "error" | "stopped";
  summary: string;
  sessionId?: string;
  provider?: Provider;
  facts?: OrderEndFacts;
  readHead?: () => string | undefined;
}): HeadObservation {
  const sampled = observe(order, result.readHead);
  ledger.transaction(() => {
    if (result.sessionId) ledger.recordSession(order.id, result.sessionId, result.provider);
    ledger.recordOutcome(order.id, result.status, result.summary);
    recordRunHeads.end(ledger, order.id, order.folder, sampled);
    // An optional observer failure must not discard a completed worker's durable result.
    const facts = result.facts;
    if (facts) faults.guard("runHeads.facts", () => ledger.setOrderEnd(order.id, facts), { orderId: order.id });
  });
  return sampled;
}

export const recordRunHeads = {
  /** Right after `recordOrder`: the start HEAD, unless the order already has a base (W1's earlier-base rule wins). */
  start(ledger: HeadsLedger, orderId: string, folder: string, sampled?: HeadObservation): HeadObservation | undefined {
    return faults.guard("runHeads.start", () => {
      if ((sampled && sampled.folder !== folder) || ledger.orderFacts(orderId).baseSha !== undefined) return;
      const head = sampled ? sampled.sha : headOf(folder);
      if (head) ledger.setOrderStart(orderId, { baseSha: head });
      return { folder, sha: head };
    }, { folder, orderId });
  },
  /** Right after `recordOutcome` (it is `INSERT OR REPLACE` and would wipe the column): the end HEAD, unless set. */
  end(ledger: HeadsLedger, orderId: string, folder: string, sampled?: HeadObservation): HeadObservation | undefined {
    return faults.guard("runHeads.end", () => {
      if ((sampled && sampled.folder !== folder) || ledger.orderFacts(orderId).headSha !== undefined) return;
      const head = sampled ? sampled.sha : headOf(folder);
      if (head) ledger.setOrderEnd(orderId, { headSha: head });
      return { folder, sha: head };
    }, { folder, orderId });
  },
};
