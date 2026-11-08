// Bridge a governor escalation (a risky tool the worker needs the operator to Allow/Deny) into the
// pending-decisions queue. An escalation IS a blocking decision today — it just wasn't tracked, so
// an escalation the operator never answered left no trace. Recording it means it shows in
// /decisions + the secretary digest, and survives a daemon restart (the in-memory Allow/Deny
// resolver is lost on restart, but the row stays OPEN — no silent loss). Pure + AI-free; the
// Telegram frontend calls these so the wiring stays thin and unit-testable without a Bot.
import type { AnswerBy, Cause, DecisionRow, Ledger, NewCorrection } from "./ledger";
import type { AnswerFact, CardChange } from "./operator-bus";
import { isEscalationRow } from "./decision-settle";
import type { Priority } from "./priority";
import { humanAge } from "./liveness";
import { correctionPattern, groupKey } from "./corrections";
import { CORRECTIONS_DEFAULTS, type CorrectionsCfg } from "./learn-cfg";
import { faults } from "./fault";

export interface EscalationContext {
  /** The escalation reason the governor produced (e.g. "risky shell command: rm -rf ..."). */
  reason: string;
  /** The project the escalation came from, when known (bookkeeping / digest grouping). */
  project?: string;
  folder?: string;
  /** The chat the escalation was raised in. */
  chatId?: number;
}

/** Record a governor escalation as a tracked DECISION and return its id (stored against the
 *  Allow/Deny token so a button press can resolve it). */
export function openEscalationDecision(ledger: Pick<Ledger, "openDecision">, ctx: EscalationContext): string {
  return ledger.openDecision({
    kind: "decision",
    question: ctx.reason,
    project: ctx.project,
    folder: ctx.folder,
    chatId: ctx.chatId,
  });
}

/** Close the escalation's decision row when the operator taps Allow/Deny — the answer is the
 *  verdict itself, so /decisions + the digest stop counting it. */
export function resolveEscalationDecision(
  ledger: Pick<Ledger, "resolveDecision">,
  id: string,
  decision: "allow" | "deny",
  at?: number,
): void {
  ledger.resolveDecision(id, decision, at);
}

/** Prompt signals whose waiting call the ENGINE denied (a supersede, a thread close, a timeout, no surface). An
 *  operator's Deny never lands here, so `patientApproval` records a correction only for the operator's own. */
const engineDenied = new WeakSet<AbortSignal>();

/** How long a pending approval may wait before the operator is reminded / it fails closed. */
export interface ApprovalPatience {
  /** Re-notify every this many ms while unanswered. 0 = never. */
  approvalRemindMs: number;
  /** Deny after this many ms unanswered. 0 = wait for the operator. */
  approvalTimeoutMs: number;
}

/** Wait for the operator's answer to an approval, but never silently forever (ADR-0012). While it
 *  is pending, remind the operator on the Decisions surface every `approvalRemindMs`; after
 *  `approvalTimeoutMs`, fail CLOSED (deny), alert the operator, record `approval_timeout`, and abort
 *  `ask`'s signal so the frontend drops its prompt. A rejecting `ask` still rejects (the
 *  canUseTool fail-safe owns that). The one wait every operator-facing escalation goes through. */
export function patientApproval(
  ask: (signal: AbortSignal) => Promise<"allow" | "deny">,
  reason: string,
  opts: {
    patience: ApprovalPatience;
    say: (text: string, priority: Priority) => void;
    record?: (kind: string, data: Record<string, unknown>) => void;
    /** The run's own abort (the SDK's canUseTool signal: /kill, stall-abort). Ends the wait
     *  quietly with deny — the run is gone, so no reminder, no alert. */
    signal?: AbortSignal;
    /** Called once when the OPERATOR answers Deny. Never for a timeout, an aborted run or an Allow. */
    onOperatorDeny?: () => void;
  },
): Promise<"allow" | "deny"> {
  const { approvalRemindMs, approvalTimeoutMs } = opts.patience;
  if (opts.signal?.aborted) return Promise.resolve("deny");
  const started = Date.now();
  const prompt = new AbortController();
  // Observer only: a failing channel must never break the wait itself.
  const say = (text: string, priority: Priority) => {
    try {
      opts.say(text, priority);
    } catch {
      /* observer only */
    }
  };
  return new Promise<"allow" | "deny">((resolve, reject) => {
    let remind: ReturnType<typeof setInterval> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (remind !== undefined) clearInterval(remind);
      if (timeout !== undefined) clearTimeout(timeout);
      opts.signal?.removeEventListener("abort", onRunAbort);
      fn();
    };
    // The run is gone (killed / stall-aborted): drop the prompt, deny, and say nothing.
    const onRunAbort = () =>
      finish(() => {
        prompt.abort("run_ended");
        resolve("deny");
      });
    opts.signal?.addEventListener("abort", onRunAbort, { once: true });
    if (approvalRemindMs > 0) {
      remind = setInterval(() => {
        say(`⏳ still waiting for your approval (${humanAge(Date.now() - started)}): ${reason}`, "decision");
      }, approvalRemindMs);
    }
    if (approvalTimeoutMs > 0) {
      timeout = setTimeout(() => {
        finish(() => {
          try {
            opts.record?.("approval_timeout", { reason, waitedMs: Date.now() - started });
          } catch {
            /* observer only */
          }
          say(`⌛ no answer in ${humanAge(Date.now() - started)} — denied: ${reason}`, "alert");
          prompt.abort("timeout");
          resolve("deny");
        });
      }, approvalTimeoutMs);
    }
    ask(prompt.signal).then(
      (d) =>
        finish(() => {
          if (d === "deny" && !engineDenied.has(prompt.signal)) {
            try {
              opts.onOperatorDeny?.();
            } catch {
              /* observer only */
            }
          }
          resolve(d);
        }),
      (e) => finish(() => reject(e)),
    );
  });
}

/** What recording a correction needs (WCCA W7 T30, spec §10.1). */
export interface CorrectionEnv {
  ledger: Pick<Ledger, "recordCorrection" | "recordEvent">;
  /** The `corrections` config; absent = the defaults (recording on, no follow-up window). */
  cfg?: Pick<CorrectionsCfg, "record" | "followUpWindowMs">;
  now: () => number;
}

/** Record one operator correction. A pointer, never text. Never throws, never blocks a run (faults.guard); does
 *  nothing when `corrections.record` is off or for customer-driven work. Returns the row id when one was kept. */
export function noteCorrection(
  env: CorrectionEnv,
  c: Omit<NewCorrection, "groupKey" | "at">,
  opts: { customer?: boolean } = {},
): number | undefined {
  if (opts.customer || !(env.cfg?.record ?? CORRECTIONS_DEFAULTS.record)) return undefined;
  return faults.guard(
    "corrections.record",
    () => {
      const id = env.ledger.recordCorrection({ ...c, groupKey: groupKey(c), at: env.now() });
      env.ledger.recordEvent("correction_recorded", {
        ...(c.orderId ? { orderId: c.orderId } : {}),
        ...(c.folder ? { folder: c.folder } : {}),
        data: { id, kind: c.kind, project: c.project },
      });
      return id;
    },
    { project: c.project },
  );
}

/** The operator denied a tool call: file it under the tool and its `correctionPattern`. */
export function noteDenyCorrection(
  env: CorrectionEnv,
  a: {
    tool: string; input: Record<string, unknown>; project: string; folder: string;
    orderId?: string; todoId?: number; threadId?: number; msgId?: number; customer?: boolean;
  },
): number | undefined {
  const { customer, tool, input, ...rest } = a;
  return noteCorrection(env, { kind: "deny", ...rest, tool, pattern: correctionPattern(tool, input, a.folder) }, { customer });
}

// ---------------------------------------------------------------------------------------------------------
// The escalation desk (ADR-0102): the one home of every waiting approval. Both frontends' askApproval call
// `ask`; Telegram's Allow/Deny taps and the console's buttons call `answer`. The decision row is the truth:
// the first conditional write wins, and the waiting call resolves exactly once.

export interface EscalationRequest {
  chatId: number; reason: string; project?: string; folder?: string; sessionId?: string; cause?: Cause;
  /** The reason carries customer input (an inbox Send): the row is marked so no prompt ever includes it. */
  tainted?: boolean;
}
export interface PendingEscalation { id: string; reason: string; project?: string; since: number }
export type DeskAnswer =
  | { outcome: "applied"; verdict: "allow" | "deny"; row: DecisionRow }
  | { outcome: "already"; row: DecisionRow }
  | { outcome: "notWaiting"; row: DecisionRow }
  | { outcome: "gone" };
export interface EscalationDesk {
  ask(req: EscalationRequest, signal?: AbortSignal): Promise<"allow" | "deny">;
  /** Synchronous: nothing awaits between the check and the resolve, so two answers in one tick cannot both win. */
  answer(id: string, verdict: "allow" | "deny", by: AnswerBy): DeskAnswer;
  isLive(id: string): boolean;
  pending(): PendingEscalation[];
  /** Boot cleanup: supersede every open escalation row made before `at`. Returns how many. */
  closeOrphans(at: number): number;
}
export interface EscalationDeskDeps {
  ledger: Ledger;
  /** Telegram's escalation card poster (built once by the daemon over the operator Bot API). */
  post?: (card: { id: string; reason: string; project?: string }) => Promise<{ chatId: number; messageId: number } | undefined>;
  /** True while the console's web server is bound. */
  consoleLive: () => boolean;
  announce: (change: CardChange) => void;
  now?: () => number;
}

/** What the row says when the waiting call ends without an operator (the abort reason of `patientApproval`). */
const ENGINE_DENY: Record<string, string> = {
  timeout: "deny — no answer in time, denied by the engine",
  run_ended: "deny — the run stopped, so the command is no longer waiting",
};
const NO_SURFACE = "deny — no surface could show it";
const NOT_WAITING = "not answered: the engine restarted, so the command that asked is no longer waiting";
const NOT_WAITING_NOW = "not answered: the command that asked is no longer waiting";

/** The answer fact of a closed escalation row, for the card line. */
function factOf(row: DecisionRow, at: number): AnswerFact {
  const answer = row.answer ?? "";
  const answered = row.status === "answered";
  const verdict = /^allow\b/i.test(answer) ? "allow" : "deny";
  const dash = answer.indexOf(" — ");
  const text = answered ? (dash >= 0 ? answer.slice(dash + 3) : undefined) : answer || undefined;
  return { subject: `dec:${row.id}`, action: answered ? verdict : "closed", ...(text ? { text } : {}), via: row.answeredVia ?? "engine", at: row.answeredAt ?? at };
}

export function createEscalationDesk(deps: EscalationDeskDeps): EscalationDesk {
  const { ledger } = deps;
  const now = deps.now ?? Date.now;
  const waiting = new Map<string, { resolve: (d: "allow" | "deny") => void; reason: string; project?: string; since: number; signal?: AbortSignal }>();

  /** Tell the surfaces a row is closed (a post that lands late calls this too, so its card loses the buttons). */
  const announceClosed = (row: DecisionRow): void => {
    try {
      deps.announce({ subject: `dec:${row.id}`, event: row.status === "answered" ? "answered" : "closed", answer: factOf(row, now()), ...(row.project ? { project: row.project } : {}) });
    } catch (err) {
      faults.report("escalation.announce", err, { project: row.project });
    }
  };

  // A row that closes by any path: release its waiting call with deny, and tell the surfaces. The desk's own
  // claims take the entry out of the map first, so this finds nothing to release for them.
  ledger.onDecisionClosed((e) => {
    const w = waiting.get(e.id);
    if (w) {
      waiting.delete(e.id);
      if (w.signal) engineDenied.add(w.signal);
      w.resolve("deny");
    }
    const row = ledger.decisionById(e.id);
    if (!row || (!w && !isEscalationRow(row, ledger))) return;
    announceClosed(row);
  });

  /** The engine ends a waiting call: take the entry out first, claim the row as a denial, resolve. */
  const engineDeny = (id: string, answer: string): void => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (w.signal) engineDenied.add(w.signal);
    ledger.claimDecision(id, answer, { via: "engine" }, { from: ["open"] });
    w.resolve("deny");
  };

  return {
    ask(req, signal) {
      return new Promise<"allow" | "deny">((resolve) => {
        if (signal?.aborted) return resolve("deny");
        const at = now();
        const id = ledger.openDecision(
          { kind: "decision", question: req.reason, project: req.project, folder: req.folder, sessionId: req.sessionId, chatId: req.chatId, ...(req.cause ? { cause: req.cause } : {}), ...(req.tainted ? { tainted: true } : {}) },
          at,
        );
        waiting.set(id, { resolve, reason: req.reason, project: req.project, since: at, ...(signal ? { signal } : {}) });
        signal?.addEventListener(
          "abort",
          () => engineDeny(id, ENGINE_DENY[String(signal.reason)] ?? ENGINE_DENY.run_ended!),
          { once: true },
        );
        try {
          deps.announce({ subject: `dec:${id}`, event: "opened", reason: req.reason, ...(req.project ? { project: req.project } : {}) });
        } catch (err) {
          faults.report("escalation.announce", err, { project: req.project });
        }
        // An approval nobody can see can never be answered: when no surface shows it, fail closed (deny).
        const noPost = (err?: unknown): void => {
          if (err !== undefined) faults.report("escalation.post", err, { project: req.project });
          ledger.recordEvent("escalation_post_failed", { data: { id, project: req.project, console: deps.consoleLive() } });
          if (!deps.consoleLive()) engineDeny(id, NO_SURFACE);
        };
        if (!deps.post) {
          if (!deps.consoleLive()) engineDeny(id, NO_SURFACE);
          return;
        }
        deps.post({ id, reason: req.reason, ...(req.project ? { project: req.project } : {}) }).then(
          (m) => {
            if (!m) return noPost();
            faults.guard("escalation.card", () => ledger.setDecisionMessage(id, m.chatId, m.messageId));
            // The row closed while the post was in flight: the card was drawn with buttons nobody can use.
            const row = ledger.decisionById(id);
            if (row && row.status !== "open") announceClosed(row);
          },
          (err) => noPost(err),
        );
      });
    },

    answer(id, verdict, by) {
      const row = ledger.decisionById(id);
      if (!row) return { outcome: "gone" };
      const w = waiting.get(id);
      if (!w) {
        if (row.status !== "open") return { outcome: "already", row };
        ledger.supersedeDecision(id, NOT_WAITING_NOW);
        return { outcome: "notWaiting", row: ledger.decisionById(id) ?? row };
      }
      waiting.delete(id);
      let claim: ReturnType<Ledger["claimDecision"]>;
      try {
        claim = ledger.claimDecision(id, verdict, by, { from: ["open"] });
      } catch (err) {
        // The call must never stay pending for a write that failed: fail closed, then let the caller see the error.
        if (w.signal) engineDenied.add(w.signal);
        w.resolve("deny");
        throw err;
      }
      if (claim.won) {
        w.resolve(verdict);
        return { outcome: "applied", verdict, row: claim.row! };
      }
      w.resolve(claim.row?.answer === "allow" ? "allow" : "deny");
      return { outcome: "already", row: claim.row ?? row };
    },

    isLive: (id) => waiting.has(id),
    pending: () => [...waiting].map(([id, w]) => ({ id, reason: w.reason, ...(w.project ? { project: w.project } : {}), since: w.since })),

    closeOrphans(at) {
      let closed = 0;
      ledger.transaction(() => {
        for (const row of ledger.listOpenDecisions()) {
          if (row.createdAt >= at || waiting.has(row.id) || !isEscalationRow(row, ledger)) continue;
          ledger.supersedeDecision(row.id, NOT_WAITING, at);
          closed++;
        }
      });
      if (closed > 0) ledger.recordEvent("escalations_orphaned", { data: { count: closed } });
      return closed;
    },
  };
}
