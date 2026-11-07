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
 * - `bootPrReconcile`: spec 5.7. Rounds the last life queued but never submitted are submitted, and claimed,
 *   unsent notices are sent again. Every step is contained: a failure leaves the work to the next fire or sync.
 */
import { faults } from "./fault";
import type { Cause, Ledger } from "./ledger";
import type { PrCfg } from "./pr-cfg";
import { resendClaimed, type NoticeDeps } from "./pr-notice";
import { decideWhere, type RoundSubmit } from "./pr-reactions";
import { roundBrief } from "./pr-rounds";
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
  ledger: Ledger;
  cfg: () => PrCfg;
  submitRound: (r: RoundSubmit) => Promise<string>;
  cause: (threadId: number) => Cause | undefined;
  checkedOut: Parameters<typeof decideWhere>[2];
  remoteFor: Parameters<typeof decideWhere>[3];
  ownWork: () => string | undefined;
  notice: NoticeDeps;
}

/** Spec 5.7. The count of rounds handed to the queue and of notices sent. */
export async function bootPrReconcile(d: BootPrDeps): Promise<{ submitted: number; resent: number }> {
  let submitted = 0;
  let resent = 0;
  const pr = d.cfg();
  if (pr.links.enabled) {
    for (const link of d.ledger.prLinks({ state: "open" })) {
      try {
        if (link.rounds < 1 || d.ledger.todoForRound(link.id, link.rounds)) continue;
        const events = d.ledger.prEvents(link.id, ["queued"]).filter((e) => e.round === link.rounds);
        if (events.length === 0) continue;
        const where = decideWhere(link, d.ownWork(), d.checkedOut, d.remoteFor);
        if (where.kind === "blocked") continue; // the gate raises the `pr_round_blocked` item at its next fire
        // The stored events hold no third-party text and the commit list is not read here: the brief names the
        // round and its events; the worker reads the rest with `gh`. The gate builds the full brief when it fires.
        const brief = roundBrief({
          link, round: link.rounds, where: where.kind, remote: where.remote, cfg: pr.reactions, commits: [],
          events: events.map((e) => ({ key: e.key, kind: e.kind, state: "new" as const, ...(e.headSha ? { headSha: e.headSha } : {}), ...(e.author ? { author: e.author } : {}), ...(e.association ? { association: e.association } : {}) })),
        });
        const cause = link.threadId !== undefined ? d.cause(link.threadId) : undefined;
        const todo = link.todoId !== undefined ? d.ledger.todoById(link.todoId) : undefined;
        await d.submitRound({
          link, round: link.rounds, brief, where, workKind: todo?.workKind ?? "feature", size: pr.reactions.size,
          ...(link.threadId !== undefined ? { threadId: link.threadId } : {}), ...(cause ? { cause } : {}),
        });
        submitted++; // handed to the queue; one that makes no todo (held) is found again by the gate's next fire
      } catch (e) {
        faults.report("prBoot.round", e, { linkId: link.id });
      }
    }
  }
  try {
    resent = await resendClaimed(d.notice);
  } catch (e) {
    faults.report("prBoot.notice", e);
  }
  return { submitted, resent };
}
