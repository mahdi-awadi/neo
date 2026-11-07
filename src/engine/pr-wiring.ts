/**
 * The daemon's PR wiring (ADR-0097, W3 T21): the small pieces `daemon.ts` hands the PR gate, the scan and the
 * boot, kept here so they are tested with fakes. Nothing here reads GitHub or writes to it.
 *
 * - `causeOfThread`: a round is filed under its link's thread. A thread's id is its root message's id, so the
 *   Cause is `{ msgId: id, threadId: id }`; a thread that is not in the ledger gives none.
 * - `submitRoundVia`: a `RoundSubmit` becomes one `todo.submit` (a PR lane for `where.kind` "pr", the main queue
 *   for "main"), through the queue's launcher, as the incident sweep does. No launcher yet: it throws and the
 *   round stays pending for the next fire.
 * - `noticePost`: the merge notice goes out by priority, the Decisions chat for `result`, the admin DM otherwise.
 * - `bootPrReconcile`: spec 5.7. Claimed, unsent notices are sent again. Rounds are not submitted at boot: the
 *   gate's next fire rebuilds a pending round. A failure is contained and left to the next fire or sync.
 */
import { faults } from "./fault";
import type { Cause, Ledger } from "./ledger";
import { resendClaimed, type NoticeDeps } from "./pr-notice";
import type { RoundSubmit } from "./pr-reactions";
import { surfaceFor, type Priority } from "./priority";
import type { TodoQueue } from "./todo-queue";

export function causeOfThread(ledger: Pick<Ledger, "threadById">): (threadId: number) => Cause | undefined {
  return (threadId) => (ledger.threadById(threadId) ? { msgId: threadId, threadId } : undefined);
}

export function submitRoundVia(todo: Pick<TodoQueue, "submit" | "launcher">): (r: RoundSubmit) => Promise<string> {
  return async (r) => {
    const launcher = todo.launcher();
    if (!launcher) throw new Error("no todo launcher yet (the operator channel is not ready)");
    return todo.submit(
      {
        project: r.link.folder, brief: r.brief, workClass: "background", workKind: r.workKind, engineSize: r.size,
        prLinkId: r.link.id, prRound: r.round,
        ...(r.where.kind === "pr" ? { lane: "side" as const, kind: "pr" as const } : {}),
        ...(r.cause ? { cause: r.cause } : {}),
      },
      launcher.deps, launcher.replyChat,
    );
  };
}

export function noticePost(d: {
  decisionsChatId: () => number | undefined;
  adminId: () => number | undefined;
  /** The raw Bot API send; absent = nothing can be sent. */
  send?: (chatId: number, text: string) => Promise<unknown>;
}): (text: string, priority: Priority) => Promise<boolean> {
  return async (text, priority) => {
    const target = surfaceFor(priority) === "decisions" ? (d.decisionsChatId() ?? d.adminId()) : d.adminId();
    if (!d.send || target === undefined) return false;
    try {
      await d.send(target, text);
      return true;
    } catch (e) {
      faults.report("prNotice.post", e, { target });
      return false;
    }
  };
}

export interface BootPrDeps {
  notice: NoticeDeps;
}

/** Spec 5.7. Claimed, unsent merge notices are sent again; the count. Boot does NOT submit rounds: a round the last
 *  life counted but never handed to the queue (`rounds > deliveredRound`) is rebuilt and submitted by the gate's
 *  next fire, which reads the PR again and so writes the brief with the allowed text. A boot brief could only name
 *  the events, and would send the worker to `gh pr view --comments`, which shows the comments the gate withheld. */
export async function bootPrReconcile(d: BootPrDeps): Promise<{ resent: number }> {
  let resent = 0;
  try {
    resent = await resendClaimed(d.notice);
  } catch (e) {
    faults.report("prBoot.notice", e);
  }
  return { resent };
}
