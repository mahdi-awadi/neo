/**
 * Plan v2 Q.4 (ADR-0120): the todo queue's side of best of N. The queue (`todo-queue.ts`) forks an eligible execution
 * todo into N attempts, each its own todo row and its own W8 main worktree; `runBestOfN` waits for them and picks one.
 * This file holds what the queue needs that is not queue state: the seam the composition supplies, the sibling row,
 * and the measured facts of one ended attempt. No model call, no git, no filesystem.
 */
import type { Ledger, NewTodo, TodoRow } from "./ledger";
import type { TodoEnd } from "./dispatch";
import { totalTokens } from "./session-runner";
import type { AttemptFacts, BestOfNCfg, BestOfNFacts } from "./best-of-n";
import type { MainWorkspace } from "./main-workspace-types";
import { parseDiff } from "./size-guard";

/** What the composition gives the queue, read live at each launch. Absent, or `cfg.enabled` false: the queue reads
 *  nothing else and every order runs once (today's path, byte for byte). */
export interface BestOfNQueueSeam {
  cfg: BestOfNCfg;
  /** The facts known before launch (size, verify mode, risk hits, pace) and the project's configured main slots.
   *  Undefined = a fact could not be read: run once. W8 placement is decided by the queue's own claims. */
  facts(t: TodoRow): (Omit<BestOfNFacts, "slots"> & { configuredSlots: number }) | undefined;
  /** The lines an ended attempt changed in its worktree against its base (`changedLinesOf` of W8's private numstat),
   *  read before the pick and before any discard removes the worktree. Absent, undefined or a throw = not measured:
   *  that tie-break is skipped, never guessed. */
  changedLines?(workspace: MainWorkspace): Promise<number | undefined>;
}

/** Lines added plus deleted in a `git diff --numstat --summary -z` output (the size guard's parser): a rename counts
 *  its lines once, a binary row (`-`) adds 0, the summary lines add nothing. Pure. */
export function changedLinesOf(numstat: string): number {
  let n = 0;
  for (const v of parseDiff(numstat, "").lines.values()) n += v;
  return n;
}

/** The sibling row of attempt `k`: the same brief and checks, background work (so the budget reserve holds it), and
 *  `bestOf` = the original todo, so the queue never starts it on its own. No plan link: the plan stays on the
 *  original row and moves to the kept attempt with its other links. */
export function siblingTodo(t: TodoRow, brief: string, k: number, n: number): NewTodo {
  return {
    project: t.project, folder: t.folder, brief, team: t.team, workClass: "background", createdBy: t.createdBy, cause: t.cause,
    summary: `attempt ${k} of ${n} for #${t.id}`, size: t.size, sizeBy: t.sizeBy, workKind: t.workKind,
    ...(t.acceptance.length ? { acceptance: t.acceptance } : {}), bestOf: t.id,
  };
}

/** The measured facts of attempt `attempt`, from its end (absent = it never reported one) and the ledger. The verdict
 *  and its verification come from the end, else from the order's recorded outcome (the same durable facts).
 *  `changedLines` is the caller's measure of the attempt's worktree (absent = not measured). */
export function attemptFactsFor(ledger: Pick<Ledger, "verificationById" | "openFindings" | "orderTokens" | "orderFacts">, attempt: number, orderId: string | undefined, end: TodoEnd | undefined, changedLines?: number): AttemptFacts {
  if (!end || !orderId) return { attempt, ended: "crashed", kept: { blocker: 0, major: 0 }, costUsd: 0 };
  const recorded = ledger.orderFacts(orderId);
  const verdict = end.verdict?.verdict ?? recorded.verdict;
  const vid = end.verdict?.verificationId ?? recorded.verificationId;
  const kept = ledger.openFindings({ orderId }).filter((f) => f.kept);
  const tokens = ledger.orderTokens(orderId);
  return {
    attempt, ended: end.ok ? "ok" : "failed",
    ...(verdict ? { verdict } : {}),
    ...(vid !== undefined && ledger.verificationById(vid) ? { verification: ledger.verificationById(vid)!.result } : {}),
    kept: { blocker: kept.filter((f) => f.severity === "blocker").length, major: kept.filter((f) => f.severity === "major").length },
    // Not measured per attempt here; the pick does not read it.
    costUsd: 0,
    ...(tokens ? { tokens: totalTokens(tokens) } : {}),
    ...(changedLines !== undefined && Number.isSafeInteger(changedLines) && changedLines >= 0 ? { changedLines } : {}),
  };
}
