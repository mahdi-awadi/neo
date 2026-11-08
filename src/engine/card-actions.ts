// The one action path (ADR-0102, spec §3): every card button, from Telegram or the console, becomes a `CardAction`
// and goes through `apply`. The rules live HERE; a surface turns its input into an action, calls `apply` and draws
// the `ActionResult`. This file holds the core (field checks, single-flight, the journal, contained faults) and
// the escalation and decision kinds; the plan, attention, tool and inbox kinds register their handlers through
// `deps.handlers` (Task 4) and answer `unavailable` until then.
//
// `apply` never throws (ADR-0010): a fault is the result `unavailable`. Every call writes one journal row, with
// no free text: never a command, a reason, a draft or an answer.
import type { Provider } from "../types";
import type { AnswerBy, AnswerVia, Cause, DecisionRow, Ledger } from "./ledger";
import type { Registry } from "./registry";
import type { EscalationDesk } from "./escalation";
import type { OperatorBus } from "./operator-bus";
import type { Trace } from "./trace";
import type { TodoQueue } from "./todo-queue";
import { answerEngineDecision, type EngineDecisionDeps } from "./engine-decisions";
import { answerable, textAnswerRefusal } from "./decision-settle";
import { answerText, isComplete, type StructuredAsk } from "./structured-question";
import { routeAnswer } from "./reply-routing";
import { WEB_CHAT } from "./chats";
import { TELEGRAM_MAX } from "./format";
import { faults } from "./fault";
import type { ResultCode } from "./card-text";

export type { ResultCode } from "./card-text";

export type Surface = "telegram" | "web";
export type { AnswerVia } from "./ledger";

/** Who pressed. `operatorId`: the admin's Telegram id (the console session's user, or ctx.from.id). */
export interface CardActor { surface: Surface; operatorId: number; chatId?: number; channelMsgId?: number }

export type DecisionAnswer = { text: string } | { option: number } | { picks: number[][] } | { acknowledge: true };

/** The kinds Task 4 adds (plan, attention, tool, inbox) are declared now so a frontend can already name them. */
export type CardAction =
  | { kind: "escalation"; id: string; verdict: "allow" | "deny" }
  | { kind: "decision"; id: string; answer: DecisionAnswer }
  | { kind: "plan"; id: number; version: number; action: string; stamp?: string; text?: string }
  | { kind: "attention"; id: number; action: string; stamp?: string }
  | { kind: "tool"; sessionId: string; toolUseId: string; action: "stop" | "background" }
  | { kind: "inbox"; id: string; action: "draft" | "edit" | "send" | "delete"; stamp?: string; text?: string };

export type Outcome = "applied" | "already" | "busy" | "changed" | "gone" | "refused" | "unavailable" | "invalid";

/** The answer that stands on a card. `text`: a decision's answer (cut to 200 characters). */
export interface AnswerFact { subject: string; action: string; text?: string; via: AnswerVia; at: number }

export interface ActionResult {
  ok: boolean;
  outcome: Outcome;
  code: ResultCode;
  params?: Record<string, string | number>;
  detail?: string;
  answer?: AnswerFact;
  drop?: boolean;
  offer?: "anyway" | "after";
  stamp?: string;
}

export interface Resumer { surface: Surface; owns(chatId: number): boolean; run(brief: string, chatId: number, cause?: Cause): Promise<void> }

export interface CardActions {
  /** Apply one card action. Never throws: a fault is `unavailable` (ADR-0010). Every call is journaled. */
  apply(action: CardAction, actor: CardActor): Promise<ActionResult>;
  /** A surface tells the engine how to run a resumed project on the chats it owns (§3.6). Returns its undo. */
  registerResumer(r: Resumer): () => void;
}

/** What a kind's handler returns: an `ActionResult` without the `ok` flag, which `apply` derives. */
export type HandlerResult = Omit<ActionResult, "ok">;
export type KindHandler<K extends CardAction["kind"]> = (action: Extract<CardAction, { kind: K }>, actor: CardActor) => Promise<HandlerResult> | HandlerResult;

export interface CardActionsDeps {
  ledger: Ledger;
  registry: Registry;
  desk: EscalationDesk;
  bus?: Pick<OperatorBus, "mirror">;
  /** Answers: the worker SDK new sessions run on, the todo queue (a parked continuation) and the engine-decision deps. */
  answers: { worker: Provider; todo?: TodoQueue; engine?: EngineDecisionDeps };
  /** Handlers for the plan, attention, tool and inbox kinds (Task 4). A kind with none answers `unavailable`. */
  handlers?: { [K in "plan" | "attention" | "tool" | "inbox"]?: KindHandler<K> };
  trace?: Trace;
  now?: () => number;
}

/** The card a press belongs to: `dec:<id>` | `plan:<id>` | `att:<id>` | `tool:<toolUseId>` | `inbox:<id>`. */
export function subjectOf(a: CardAction): string {
  switch (a.kind) {
    case "escalation":
    case "decision": return `dec:${a.id}`;
    case "plan": return `plan:${a.id}`;
    case "attention": return `att:${a.id}`;
    case "tool": return `tool:${a.toolUseId}`;
    case "inbox": return `inbox:${a.id}`;
  }
}

/** The journal's name for what was pressed: never the text. */
function actionName(a: CardAction): string {
  switch (a.kind) {
    case "escalation": return a.verdict;
    case "decision": return "acknowledge" in a.answer ? "acknowledge" : "option" in a.answer ? "option" : "picks" in a.answer ? "picks" : "text";
    case "tool": return a.action;
    default: return a.action;
  }
}

const ANSWER_FACT_CHARS = 200;

const fail = (outcome: Outcome, code: ResultCode, detail?: string): HandlerResult => ({ outcome, code, ...(detail ? { detail } : {}) });
const isId = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 128;

/** Field checks (spec §3.3 step 1). Returns the problem, or undefined when the action is well formed. */
function fieldProblem(a: CardAction): string | undefined {
  if (typeof a !== "object" || a === null) return "no action";
  switch (a.kind) {
    case "escalation":
      return !isId(a.id) ? "id" : a.verdict !== "allow" && a.verdict !== "deny" ? "verdict" : undefined;
    case "decision": {
      if (!isId(a.id)) return "id";
      const x = a.answer as Record<string, unknown> | undefined;
      if (typeof x !== "object" || x === null) return "answer";
      const keys = ["text", "option", "picks", "acknowledge"].filter((k) => k in x);
      if (keys.length !== 1) return "answer: exactly one of text, option, picks, acknowledge";
      if ("text" in x) {
        const t = typeof x.text === "string" ? x.text.trim() : "";
        return !t || t.length > TELEGRAM_MAX ? `an answer is 1–${TELEGRAM_MAX} characters` : undefined;
      }
      if ("option" in x) return Number.isInteger(x.option) && (x.option as number) >= 0 ? undefined : "option";
      if ("picks" in x) return Array.isArray(x.picks) && x.picks.every((q) => Array.isArray(q) && q.every((o) => Number.isInteger(o))) ? undefined : "picks";
      return x.acknowledge === true ? undefined : "acknowledge";
    }
    case "plan": return !Number.isInteger(a.id) || !Number.isInteger(a.version) || typeof a.action !== "string" ? "plan" : undefined;
    case "attention": return !Number.isInteger(a.id) || typeof a.action !== "string" ? "attention" : undefined;
    case "tool": return !isId(a.sessionId) || !isId(a.toolUseId) || (a.action !== "stop" && a.action !== "background") ? "tool" : undefined;
    case "inbox": return !isId(a.id) || typeof a.action !== "string" ? "inbox" : undefined;
    default: return "kind";
  }
}

export function createCardActions(deps: CardActionsDeps): CardActions {
  const { ledger, desk } = deps;
  const now = deps.now ?? (() => Date.now());
  const resumers: Resumer[] = [];
  /** Plan, attention, tool and inbox subjects only: a decision or escalation subject is guarded by its conditional write. */
  const inFlight = new Map<string, { surface: Surface; action: string; since: number }>();

  const factOf = (row: DecisionRow, action: string): AnswerFact => ({
    subject: `dec:${row.id}`,
    action,
    ...(row.answer ? { text: row.answer.slice(0, ANSWER_FACT_CHARS) } : {}),
    via: row.answeredVia ?? "engine",
    at: row.answeredAt ?? now(),
  });

  /** The first answer, as the loser of a race sees it. */
  const alreadyFrom = (row: DecisionRow): HandlerResult => {
    const fact = factOf(row, "answered");
    return {
      outcome: "already", code: "already", drop: true, answer: fact,
      params: { answer: fact.text ?? row.status, surface: fact.via, ageMs: Math.max(0, now() - fact.at) },
    };
  };

  const escalation: KindHandler<"escalation"> = (a, actor) => {
    const out = desk.answer(a.id, a.verdict, { via: actor.surface, operatorId: actor.operatorId });
    switch (out.outcome) {
      case "applied": return { outcome: "applied", code: a.verdict === "allow" ? "allowed" : "denied", drop: true, answer: factOf(out.row, a.verdict) };
      case "already": return alreadyFrom(out.row);
      case "notWaiting": return { outcome: "gone", code: "notWaiting", drop: true };
      case "gone": return { outcome: "gone", code: "gone", drop: true };
    }
  };

  /** The answer text a decision action means, or why it cannot (spec §3.4 decision rule 5). */
  const answerOf = (row: DecisionRow, answer: DecisionAnswer): { text: string } | HandlerResult => {
    const ask: StructuredAsk | undefined = row.spec;
    if ("option" in answer) {
      const oneQuestion = ask && ask.questions.length === 1 ? ask.questions[0]! : undefined;
      const options = oneQuestion ? oneQuestion.options : row.options;
      const chosen = options?.[answer.option];
      return chosen === undefined ? fail("invalid", "invalid", "option") : { text: chosen };
    }
    if ("picks" in answer) {
      const picks = answer.picks;
      // Every pick an option of its question, at most one for a single-select question, none twice.
      const valid =
        !!ask &&
        picks.length === ask.questions.length &&
        picks.every((q, i) => q.every((o) => o >= 0 && o < ask.questions[i]!.options.length) && new Set(q).size === q.length && (ask.questions[i]!.multiSelect || q.length <= 1));
      if (!ask || !valid || !isComplete(ask, picks)) return fail("invalid", "invalid", "pick an answer for every question");
      return { text: answerText(ask, picks) };
    }
    if ("text" in answer) return { text: answer.text.trim() };
    return fail("invalid", "invalid", "acknowledge");
  };

  const pickResumer = (chatId: number): Resumer | undefined => resumers.find((r) => r.owns(chatId)) ?? resumers[0];

  const decision: KindHandler<"decision"> = (a, actor) => {
    const row = ledger.decisionById(a.id);
    if (!row) return fail("gone", "gone");
    if (!answerable(row)) return alreadyFrom(row);
    // The shared rule (also the company's `decision` tool and the console sheet): an approval is answered by its
    // card's Allow/Deny, an alert by its OK, a plan card by its plan.
    const refusal = textAnswerRefusal(row, ledger);
    const ack = "acknowledge" in a.answer;
    if (refusal === "alert") {
      if (!ack) return fail("refused", "ackOnly");
      if (!ledger.dismissDecision(row.id, { via: actor.surface, operatorId: actor.operatorId })) return alreadyFrom(ledger.decisionById(row.id) ?? row);
      return { outcome: "applied", code: "acknowledged", drop: true, answer: { subject: `dec:${row.id}`, action: "acknowledge", via: actor.surface, at: now() } };
    }
    if (ack) return fail("invalid", "invalid", "acknowledge applies to an alert only");
    if (refusal === "approval") return fail("refused", "useAllowDeny");
    // A plan card follows its plan: only a typed text (a change request) closes it here; Task 4 hands that
    // text to the plan's `changes` action.
    if (refusal === "plan" && !("text" in a.answer)) return fail("refused", "usePlanButtons");

    const answer = answerOf(row, a.answer);
    if (!("text" in answer)) return answer;
    const claim = ledger.claimDecision(row.id, answer.text, { via: actor.surface, operatorId: actor.operatorId }, { from: ["open", "expired"] });
    if (!claim.won) return claim.row ? alreadyFrom(claim.row) : fail("gone", "gone");

    const { worker, todo, engine } = deps.answers;
    const fallbackChat = actor.chatId ?? (actor.surface === "web" ? WEB_CHAT : row.chatId ?? 0);
    const routed = routeAnswer(
      { registry: deps.registry, ledger, now, worker, ...(todo ? { parked: (d, ans) => !!todo.decisionAnswered(d.id, d.question, ans) } : {}), ...(engine ? { engine: (d, ans) => answerEngineDecision(engine, d, ans) } : {}) },
      row,
      answer.text,
      fallbackChat,
    );
    // The answer is an operator line in the decision's thread, bound to the message it was typed in.
    const cause = deps.trace
      ? faults.guard("cards.inbound", () =>
          deps.trace!.inbound({ chatId: fallbackChat, text: answer.text, surface: actor.surface, ...(actor.channelMsgId !== undefined ? { channelMsgId: actor.channelMsgId } : {}), ...(row.cause?.threadId !== undefined ? { threadId: row.cause.threadId } : {}) }),
        )
      : undefined;
    if (routed) {
      const resumer = pickResumer(routed.homeChat);
      if (resumer) faults.contain("cards.resume", () => resumer.run(routed.brief, routed.homeChat, cause), { project: row.project });
      else faults.report("cards.resume", new Error("no surface registered to resume the project"), { project: row.project });
    }
    if (actor.surface === "web") deps.bus?.mirror("web", { kind: "notice", text: `✅ answered (web console) — ${row.project ?? "Neo"}: ${row.question.slice(0, 120)}` });
    const fact: AnswerFact = { subject: `dec:${row.id}`, action: actionName(a), text: answer.text.slice(0, ANSWER_FACT_CHARS), via: actor.surface, at: now() };
    return routed
      ? { outcome: "applied", code: "resuming", params: { project: row.project ?? "the project" }, drop: true, answer: fact }
      : { outcome: "applied", code: "answered", drop: true, answer: fact };
  };

  const unavailable: HandlerResult = fail("unavailable", "unavailable");

  const dispatch = async (a: CardAction, actor: CardActor): Promise<HandlerResult> => {
    switch (a.kind) {
      case "escalation": return escalation(a, actor);
      case "decision": return decision(a, actor);
      case "plan": return deps.handlers?.plan ? deps.handlers.plan(a, actor) : unavailable;
      case "attention": return deps.handlers?.attention ? deps.handlers.attention(a, actor) : unavailable;
      case "tool": return deps.handlers?.tool ? deps.handlers.tool(a, actor) : unavailable;
      case "inbox": return deps.handlers?.inbox ? deps.handlers.inbox(a, actor) : unavailable;
    }
  };

  const journal = (subject: string, action: string, r: HandlerResult, actor: CardActor): void => {
    faults.guard("cards.journal", () =>
      ledger.recordCardAction({ subject, action, outcome: r.outcome, code: r.code, via: actor.surface, ...(Number.isFinite(actor.operatorId) ? { operatorId: actor.operatorId } : {}), at: now() }),
    );
  };

  return {
    registerResumer(r) {
      resumers.push(r);
      return () => {
        const at = resumers.indexOf(r);
        if (at >= 0) resumers.splice(at, 1);
      };
    },
    async apply(action, actor) {
      let subject = "unknown";
      let name = "unknown";
      let slot: string | undefined;
      let r: HandlerResult;
      try {
        const problem = fieldProblem(action);
        if (problem) r = fail("invalid", "invalid", problem);
        else {
          subject = subjectOf(action);
          name = actionName(action);
          if (action.kind !== "escalation" && action.kind !== "decision") {
            const held = inFlight.get(subject);
            if (held) r = { outcome: "busy", code: "busy", params: { surface: held.surface } };
            else {
              slot = subject;
              inFlight.set(subject, { surface: actor.surface, action: name, since: now() });
              r = await dispatch(action, actor);
            }
          } else r = await dispatch(action, actor);
        }
      } catch (e) {
        faults.report("cards.apply", e, { subject });
        r = unavailable;
      } finally {
        if (slot) inFlight.delete(slot);
      }
      journal(subject, name, r, actor);
      return { ok: r.outcome === "applied", ...r };
    },
  };
}
