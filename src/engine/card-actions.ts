// The one action path (ADR-0102, spec §3): every card button, from Telegram or the console, becomes a `CardAction`
// and goes through `apply`. The rules live HERE; a surface turns its input into an action, calls `apply` and draws
// the `ActionResult`. This file holds the core (field checks, single-flight, the journal, contained faults) and
// the escalation and decision kinds and the plan, attention, tool and inbox kinds. A kind whose deps are not wired
// (a test, a bot started without them) answers `unavailable`; `deps.handlers` overrides a kind's handler.
//
// The inbox sits behind a seam (`CardInboxDeps`, built in card-inbox.ts): the history code reaches this module's
// import graph, and the customer inbox must never be on it (ADR-0067).
//
// `apply` never throws (ADR-0010): a fault is the result `unavailable`. Every call writes one journal row, with
// no free text: never a command, a reason, a draft or an answer.
import type { Provider, SessionControl } from "../types";
import type { AnswerVia, CardActionRow, Cause, DecisionRow, Ledger, PlanRow } from "./ledger";
import type { Registry } from "./registry";
import type { EscalationDesk } from "./escalation";
import type { CardChange, OperatorBus } from "./operator-bus";
import type { Trace } from "./trace";
import type { Priority } from "./priority";
import type { TodoQueue } from "./todo-queue";
import { applyPlanAction, claimHeldPlanApproval, heldPlanControl, isPlanAction, PLAN_LABELS, planState, refreshCard, type PlanAction, type PlanDeps } from "./plans";
import { applyAttentionAction, isAttentionAction, type AttentionAction, type AttentionActionDeps } from "./attention-actions";
import { controlTool, type ToolControlDeps } from "./tool-control";
import { answerEngineDecision, type EngineDecisionDeps } from "./engine-decisions";
import { answerable, isEscalationRow, textAnswerRefusal } from "./decision-settle";
import { answerText, isComplete, type StructuredAsk } from "./structured-question";
import { routeAnswer } from "./reply-routing";
import { WEB_CHAT } from "./chats";
import { patientApproval, type ApprovalPatience } from "./escalation";
import { TELEGRAM_MAX } from "./format";
import { faults } from "./fault";
import { translator } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";
import type { ResultCode } from "./card-text";

export type { ResultCode } from "./card-text";

export type Surface = "telegram" | "web";
export type { AnswerVia } from "./ledger";

const tEn = translator(EN);

/** Who pressed. `operatorId`: the admin's Telegram id (the console session's user, or ctx.from.id). */
export interface CardActor { surface: Surface; operatorId: number; chatId?: number; channelMsgId?: number }

/** `dismiss`: close a question without answering it (the operator withdraws it); nothing is resumed and nothing is approved. */
export type DecisionAnswer = { text: string } | { option: number } | { picks: number[][] } | { acknowledge: true } | { dismiss: true };

export type CardAction =
  | { kind: "escalation"; id: string; verdict: "allow" | "deny" }
  | { kind: "decision"; id: string; answer: DecisionAnswer }
  | { kind: "plan"; id: number; version: number; action: PlanAction; stamp?: string; text?: string }
  | { kind: "attention"; id: number; action: AttentionAction; stamp?: string }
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

/** An inbox item as the card path reads it (a structural copy of the fields it needs; see the file header). */
export interface CardInboxItem { id: string; status: "new" | "with-agent" | "drafted" | "replied"; from: string; draft: string; draftVersion: number }

export type CardInboxSendOutcome = "sent" | "failed" | "stale" | "busy";

/** The inbox seam (built by card-inbox.ts over the real store and the company brief). */
export interface CardInboxDeps {
  get(id: string): CardInboxItem | undefined;
  /** Stages a draft: the version goes up and the status becomes `drafted`. */
  setDraft(id: string, text: string): void;
  remove(id: string): void;
  /** Runs the company draft (tainted, zero tools). Marks the item `with-agent` before its first await and never
   *  rejects: the result says how it ended. */
  draft(id: string, actor: CardActor, instructions?: string): Promise<{ ok: true } | { ok: false; text: string }>;
  /** Why a draft cannot start at all (customer text needs a zero-tool worker): said before any state changes. */
  draftBlocked?(actor: CardActor, id: string): string | undefined;
  /** Absent: no gateway is configured, so Send is `unavailable` before any card is asked. */
  send?(id: string, text: string, draftVersion: number): Promise<CardInboxSendOutcome>;
  patience: ApprovalPatience;
  /** A line to the operator on both surfaces. */
  say(text: string, priority?: Priority): void;
  operatorChat(): number | undefined;
}

export interface CardActionsDeps {
  ledger: Ledger;
  registry: Registry;
  desk: EscalationDesk;
  bus?: Pick<OperatorBus, "mirror">;
  /** The deps each kind reads at press time (a getter: configuration may change between presses). */
  plans?: () => PlanDeps;
  attention?: () => AttentionActionDeps;
  tools?: () => ToolControlDeps;
  inbox?: CardInboxDeps;
  /** Answers: the worker SDK new sessions run on, the todo queue (a parked continuation) and the engine-decision deps. */
  answers: { worker: Provider; todo?: TodoQueue; engine?: EngineDecisionDeps };
  /** Overrides a kind's handler (a test). Default: the handlers below. */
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

/** Plan card stamp: where the plan is (`awaiting`, `building`, ...). */
export function planStamp(p: Pick<PlanRow, "status" | "gate">): string {
  return planState(p);
}

/** Attention stamp: `<o|s|r>[t<todo id>][h<holder hash>].<last applied journal id>` (open, snoozed or resolved; its todo;
 *  the holder its Stop names; the last card action). */
export function attentionStamp(r: { resolvedAt?: number; snoozedUntil?: number; todoId?: number; facts?: Record<string, string | number> }, lastAppliedId: number, now: number): string {
  const state = r.resolvedAt !== undefined ? "r" : r.snoozedUntil !== undefined && r.snoozedUntil > now ? "s" : "o";
  // A card whose Stop names a holder is stale once that holder changes (ADR-0167).
  const holder = typeof r.facts?.stop === "string" ? `h${Bun.hash(r.facts.stop).toString(36).slice(0, 8)}` : "";
  return `${state}${r.todoId !== undefined ? `t${r.todoId}` : ""}${holder}.${lastAppliedId}`;
}

/** The stamp an attention card should carry now (undefined: the item is gone). */
export function currentAttentionStamp(ledger: Pick<Ledger, "attentionById" | "lastAppliedCardAction">, id: number, now: number): string | undefined {
  const row = ledger.attentionById(id);
  return row ? attentionStamp(row, ledger.lastAppliedCardAction(`att:${id}`)?.id ?? 0, now) : undefined;
}

/** Inbox stamp: the draft version the card showed. */
export function inboxStamp(i: { draftVersion: number }): string {
  return String(i.draftVersion);
}

/** The journal's name for what was pressed: never the text. */
function actionName(a: CardAction): string {
  switch (a.kind) {
    case "escalation": return a.verdict;
    case "decision": return "dismiss" in a.answer ? "dismiss" : "acknowledge" in a.answer ? "acknowledge" : "option" in a.answer ? "option" : "picks" in a.answer ? "picks" : "text";
    case "tool": return a.action;
    default: return a.action;
  }
}

const ANSWER_FACT_CHARS = 200;
/** The most questions and options per question a picks answer may name (a structured ask is far smaller). */
const MAX_PICK_QUESTIONS = 20;
const MAX_PICK_OPTIONS = 50;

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
      const keys = ["text", "option", "picks", "acknowledge", "dismiss"].filter((k) => k in x);
      if (keys.length !== 1) return "answer: exactly one of text, option, picks, acknowledge, dismiss";
      if ("text" in x) {
        const t = typeof x.text === "string" ? x.text.trim() : "";
        return !t || t.length > TELEGRAM_MAX ? `an answer is 1–${TELEGRAM_MAX} characters` : undefined;
      }
      if ("option" in x) return Number.isInteger(x.option) && (x.option as number) >= 0 ? undefined : "option";
      if ("picks" in x) return Array.isArray(x.picks) && x.picks.length <= MAX_PICK_QUESTIONS && x.picks.every((q) => Array.isArray(q) && q.length <= MAX_PICK_OPTIONS && q.every((o) => Number.isInteger(o))) ? undefined : "picks";
      if ("dismiss" in x) return x.dismiss === true ? undefined : "dismiss";
      return x.acknowledge === true ? undefined : "acknowledge";
    }
    case "plan": {
      if (!Number.isInteger(a.id) || !Number.isInteger(a.version) || typeof a.action !== "string" || !isPlanAction(a.action)) return "plan";
      if (a.text !== undefined && (typeof a.text !== "string" || a.text.trim().length > TELEGRAM_MAX)) return `text is at most ${TELEGRAM_MAX} characters`;
      return a.stamp !== undefined && typeof a.stamp !== "string" ? "stamp" : undefined;
    }
    case "attention": return !Number.isInteger(a.id) || typeof a.action !== "string" || !isAttentionAction(a.action) || (a.stamp !== undefined && typeof a.stamp !== "string") ? "attention" : undefined;
    case "tool": return !isId(a.sessionId) || !isId(a.toolUseId) || (a.action !== "stop" && a.action !== "background") ? "tool" : undefined;
    case "inbox": {
      if (!isId(a.id) || !["draft", "edit", "send", "delete"].includes(a.action) || (a.stamp !== undefined && typeof a.stamp !== "string")) return "inbox";
      if (a.text !== undefined && (typeof a.text !== "string" || a.text.trim().length > TELEGRAM_MAX)) return `text is at most ${TELEGRAM_MAX} characters`;
      return a.action === "edit" && !a.text?.trim() ? "an edit needs text" : undefined;
    }
    default: return "kind";
  }
}

/** The console's request body as a `CardAction`, or the field that is wrong. Only the known fields are copied (an
 *  extra key is dropped); the bounds are the ones `apply` checks, so a surface and the engine never disagree. */
export function parseCardAction(body: unknown): CardAction | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "body" };
  const b = body as Record<string, unknown>;
  const has = (...keys: string[]): string | undefined => keys.find((k) => b[k] === undefined);
  let built: CardAction;
  switch (b.kind) {
    case "escalation": {
      const missing = has("id", "verdict");
      if (missing) return { error: missing };
      built = { kind: "escalation", id: b.id as string, verdict: b.verdict as "allow" | "deny" };
      break;
    }
    case "decision": {
      if (b.id === undefined) return { error: "id" };
      const x = b.answer;
      if (typeof x !== "object" || x === null || Array.isArray(x)) return { error: "answer" };
      const a = x as Record<string, unknown>;
      const picked: Record<string, unknown> = {};
      for (const k of ["text", "option", "picks", "acknowledge", "dismiss"]) if (k in a) picked[k] = a[k];
      built = { kind: "decision", id: b.id as string, answer: picked as DecisionAnswer };
      break;
    }
    case "plan": {
      const missing = has("id", "version", "action");
      if (missing) return { error: missing };
      built = { kind: "plan", id: b.id as number, version: b.version as number, action: b.action as PlanAction, ...(b.stamp !== undefined ? { stamp: b.stamp as string } : {}), ...(b.text !== undefined ? { text: b.text as string } : {}) };
      break;
    }
    case "attention": {
      const missing = has("id", "action");
      if (missing) return { error: missing };
      built = { kind: "attention", id: b.id as number, action: b.action as AttentionAction, ...(b.stamp !== undefined ? { stamp: b.stamp as string } : {}) };
      break;
    }
    case "tool": {
      const missing = has("sessionId", "toolUseId", "action");
      if (missing) return { error: missing };
      built = { kind: "tool", sessionId: b.sessionId as string, toolUseId: b.toolUseId as string, action: b.action as "stop" | "background" };
      break;
    }
    case "inbox": {
      const missing = has("id", "action");
      if (missing) return { error: missing };
      built = { kind: "inbox", id: b.id as string, action: b.action as "draft" | "edit" | "send" | "delete", ...(b.stamp !== undefined ? { stamp: b.stamp as string } : {}), ...(b.text !== undefined ? { text: b.text as string } : {}) };
      break;
    }
    default: return { error: "kind" };
  }
  const problem = fieldProblem(built);
  return problem ? { error: `${built.kind}: ${problem}` } : built;
}

export function createCardActions(deps: CardActionsDeps): CardActions {
  const { ledger, desk } = deps;
  const now = deps.now ?? (() => Date.now());
  const resumers: Resumer[] = [];
  /** Plan, attention, tool and inbox subjects only: a decision or escalation subject is guarded by its conditional write. */
  const inFlight = new Map<string, { surface: Surface; action: string; since: number }>();

  /** One card change to every sink (ADR-0102 §6.1). Contained: a sink that fails never fails the action. */
  const announce = (change: CardChange): void => {
    if (!deps.bus) return;
    try {
      deps.bus.mirror("engine", { kind: "card", change });
    } catch (e) {
      faults.report("cards.announce", e, { subject: change.subject });
    }
  };

  // A decision that leaves `open` by ANY path (a tap, the sweep, a supersede, a boot cleanup) tells every surface, with
  // the row's answer, surface and time. A governor escalation is announced by the desk, which also knows its waiting call.
  ledger.onDecisionClosed((e) => {
    try {
      const row = ledger.decisionById(e.id);
      if (!row || isEscalationRow(row, ledger)) return;
      // A close by the engine (a thread closed, a sweep) is "closed", never an operator's acknowledgement.
      const action = row.status === "answered" ? "answered" : row.status === "dismissed" && row.answeredVia !== "engine" ? (row.kind === "alert" ? "acknowledge" : "dismiss") : "closed";
      announce({ subject: `dec:${row.id}`, event: row.status === "answered" ? "answered" : "closed", answer: factOf(row, action), ...(row.project ? { project: row.project } : {}) });
    } catch (err) {
      faults.report("cards.announce", err, { decision: e.id });
    }
  });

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
    // Only a governor escalation: the kind on an ordinary decision's id must never close it.
    const target = ledger.decisionById(a.id);
    if (!target || !isEscalationRow(target, ledger)) return { outcome: "gone", code: "gone", drop: true };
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
    const withdraw = "dismiss" in a.answer;
    if (refusal === "alert") {
      if (!ack && !withdraw) return fail("refused", "ackOnly");
      if (!ledger.dismissDecision(row.id, { via: actor.surface, operatorId: actor.operatorId })) return alreadyFrom(ledger.decisionById(row.id) ?? row);
      return { outcome: "applied", code: "acknowledged", drop: true, answer: { subject: `dec:${row.id}`, action: "acknowledge", via: actor.surface, at: now() } };
    }
    if (ack) return fail("invalid", "invalid", "acknowledge applies to an alert only");
    if (refusal === "approval") return fail("refused", "useAllowDeny");
    // The operator withdraws an ordinary question (order #1436): closed as dismissed, no answer text, so nothing is
    // routed, resumed or approved. A plan card is dropped with its plan's own button, never here.
    if (withdraw) {
      if (refusal === "plan") return fail("refused", "usePlanButtons");
      if (!ledger.dismissDecision(row.id, { via: actor.surface, operatorId: actor.operatorId })) return alreadyFrom(ledger.decisionById(row.id) ?? row);
      // A todo parked on it would wait for ever (only a boot releases orphans): cancel it now, as the boot does.
      for (const t of ledger.todosWaitingOn(row.id)) {
        ledger.updateTodo(t.id, { status: "cancelled", endedAt: now(), result: `its decision #${row.id.slice(0, 8)} closed (dismissed)`, waitingOn: null });
      }
      return { outcome: "applied", code: "dismissed", drop: true, answer: { subject: `dec:${row.id}`, action: "dismiss", via: actor.surface, at: now() } };
    }
    // A plan card follows its plan: only a typed text (a change request) closes it here; Task 4 hands that
    // text to the plan's `changes` action.
    if (refusal === "plan" && !("text" in a.answer)) return fail("refused", "usePlanButtons");

    const answer = answerOf(row, a.answer);
    if (!("text" in answer)) return answer;
    const by = { via: actor.surface, operatorId: actor.operatorId };
    // A plan card follows its plan: a typed text is the plan's change request.
    if (refusal === "plan") {
      const plan = ledger.planByCard(row.id);
      if (!plan) return fail("refused", "usePlanButtons");
      return planHandler({ kind: "plan", id: plan.id, version: plan.version, action: "changes", text: answer.text }, actor);
    }
    const claim = ledger.claimDecision(row.id, answer.text, by, { from: ["open", "expired"] });
    if (!claim.won) return claim.row ? alreadyFrom(claim.row) : fail("gone", "gone");
    return commit(row, answer.text, actionName(a), actor);
  };

  /** After a claim was won: route the answer (an engine handler, a loop, a parked todo, or a seeded resume of the
   *  folder) and run a resume brief on the home chat's surface, detached (spec §3.4 decision rules 7-8). */
  const commit = (row: DecisionRow, text: string, action: string, actor: CardActor, privateWriter?: SessionControl): HandlerResult => {
    const { worker, todo, engine } = deps.answers;
    const fallbackChat = actor.chatId ?? (actor.surface === "web" ? WEB_CHAT : row.chatId ?? 0);
    const routed = privateWriter ? undefined : routeAnswer(
      { registry: deps.registry, ledger, now, worker, ...(todo ? { parked: (d, ans) => !!todo.decisionAnswered(d.id, d.question, ans) } : {}), ...(engine ? { engine: (d, ans) => answerEngineDecision(engine, d, ans) } : {}) },
      row,
      text,
      fallbackChat,
    );
    // The answer is an operator line in the decision's thread, bound to the message it was typed in.
    const cause = deps.trace
      ? faults.guard("cards.inbound", () =>
          deps.trace!.inbound({ chatId: fallbackChat, text, surface: actor.surface, ...(actor.channelMsgId !== undefined ? { channelMsgId: actor.channelMsgId } : {}), ...(row.cause?.threadId !== undefined ? { threadId: row.cause.threadId } : {}) }),
        )
      : undefined;
    if (routed) {
      const resumer = pickResumer(routed.homeChat);
      if (resumer) faults.contain("cards.resume", () => resumer.run(routed.brief, routed.homeChat, cause), { project: row.project });
      else faults.report("cards.resume", new Error("no surface registered to resume the project"), { project: row.project });
    }
    if (privateWriter) faults.guard("cards.resumePrivatePlan", () => privateWriter.followUp(text, "steer", cause), { project: row.project });
    if (actor.surface === "web") deps.bus?.mirror("web", { kind: "notice", text: tEn("card.notice.answered", { project: row.project ?? "Neo", question: row.question.slice(0, 120) }) });
    const fact: AnswerFact = { subject: `dec:${row.id}`, action, text: text.slice(0, ANSWER_FACT_CHARS), via: actor.surface, at: now() };
    return routed || privateWriter
      ? { outcome: "applied", code: "resuming", params: { project: row.project ?? "the project" }, drop: true, answer: fact }
      : { outcome: "applied", code: "answered", drop: true, answer: fact };
  };

  /** "Already": the journal's last applied action on a non-decision subject, with its surface and age. */
  const alreadyFromJournal = (subject: string, last: CardActionRow, label?: string): HandlerResult => ({
    outcome: "already", code: "already", drop: true,
    answer: { subject, action: last.action, via: last.via, at: last.at },
    params: { answer: label ?? last.action, surface: last.via, ageMs: Math.max(0, now() - last.at) },
  });

  const unavailable: HandlerResult = fail("unavailable", "unavailable");

  // ── Plan ──────────────────────────────────────────────────────────────────────────────────────────────────
  const planHandler: KindHandler<"plan"> = async (a, actor) => {
    if (!deps.plans) return unavailable;
    const plans = deps.plans();
    const p = ledger.planById(a.id);
    if (!p) return fail("gone", "gone");
    if (a.version !== p.version) return fail("changed", "changed", `this card is v${a.version} — the newest is v${p.version}; use that card`);
    const state = planState(p);
    if (a.stamp !== undefined && a.stamp !== state) {
      const last = ledger.lastAppliedCardAction(`plan:${p.id}`);
      return last ? alreadyFromJournal(`plan:${p.id}`, last, PLAN_LABELS[last.action as PlanAction]) : fail("changed", "changed", `this plan is ${state} now`);
    }
    const by = { via: actor.surface, operatorId: actor.operatorId };
    const dec = p.decisionId ? ledger.decisionById(p.decisionId) : undefined;
    if (a.action === "changes") {
      const text = a.text?.trim();
      if (!text) return fail("invalid", "invalid", "Changes needs your text");
      if (state !== "awaiting") return fail("refused", "refused", `a plan that is ${state} cannot be changed here`);
      if (!dec || dec.status !== "open") return fail("refused", "refused", "This plan's review is closed.");
      const privatePlan = ledger.mainWorkspaceAtPath(p.folder);
      const privateWriter = privatePlan ? heldPlanControl(plans, p) : undefined;
      if (privatePlan && !privateWriter) {
        return fail("refused", "refused", "The private writer is unavailable. Cancel this plan and request a fresh review in the project.");
      }
      const claim = ledger.claimDecision(dec.id, text, by, { from: ["open"] });
      if (!claim.won) return claim.row ? alreadyFrom(claim.row) : fail("gone", "gone");
      const r = commit(dec, text, "changes", actor, privateWriter);
      return { ...r, stamp: planStamp(p) };
    }
    const builds = a.action === "approve" || a.action === "execute" || a.action === "anyway" || a.action === "after";
    // A plan under revision is never built from the old text: its review was answered with changes.
    // Only while a worker is revising it: one that ended without editing the file leaves the plan to Approve or Drop.
    const revising = deps.registry.findByFolder(p.folder)?.status === "running";
    if (builds && revising && state === "awaiting" && dec?.status === "answered" && dec.answer !== undefined && !Object.values(PLAN_LABELS).includes(dec.answer) && !dec.answer.startsWith("Approved by the operator.")) {
      return alreadyFrom({ ...dec });
    }
    const r = await applyPlanAction(plans, a.id, a.action, a.version, { canResume: true, by });
    if (!r.ok) return { outcome: "refused", code: "refused", detail: r.text, ...(r.offer ? { offer: r.offer } : {}) };
    if (r.resume) {
      const claimed = claimHeldPlanApproval(plans, a.id, a.version, r.resume, by);
      if (!claimed) return fail("refused", "refused", "The held plan changed. Review the current version before building.");
      commit(claimed.decision, r.resume.answer, a.action, actor, claimed.privateWriter);
      await refreshCard(plans, claimed.building, by);
    }
    const after = ledger.planById(a.id);
    return { outcome: "applied", code: "done", detail: r.text, ...(r.offer ? { offer: r.offer } : {}), ...(after && !["draft", "awaiting", "approved", "building", "info"].includes(planState(after)) ? { drop: true } : {}) };
  };

  // ── Attention ─────────────────────────────────────────────────────────────────────────────────────────────
  const lastId = (subject: string): number => ledger.lastAppliedCardAction(subject)?.id ?? 0;
  const attentionHandler: KindHandler<"attention"> = async (a, actor) => {
    if (!deps.attention) return unavailable;
    const subject = `att:${a.id}`;
    const row = ledger.attentionById(a.id);
    if (!row) return fail("gone", "gone");
    if (a.stamp !== undefined && a.stamp !== attentionStamp(row, lastId(subject), now())) {
      const last = ledger.lastAppliedCardAction(subject);
      return last ? alreadyFromJournal(subject, last) : fail("changed", "changed", "this item changed since the card was drawn");
    }
    const by = `operator (${actor.surface === "web" ? "console" : "telegram"})`;
    const r = await applyAttentionAction(deps.attention(), a.id, a.action, now(), by);
    if (r.ok) return { outcome: "applied", code: "done", detail: r.text, ...(r.drop ? { drop: true } : {}) };
    if (r.drop) {
      const last = ledger.lastAppliedCardAction(subject);
      return last ? alreadyFromJournal(subject, last) : { outcome: "gone", code: "gone", detail: r.text, drop: true };
    }
    return { outcome: "refused", code: "refused", detail: r.text };
  };

  // ── Tool call ─────────────────────────────────────────────────────────────────────────────────────────────
  const toolHandler: KindHandler<"tool"> = async (a, actor) => {
    if (!deps.tools) return unavailable;
    const r = await controlTool(deps.tools(), { sessionId: a.sessionId, toolUseId: a.toolUseId, action: a.action, by: { kind: "operator", surface: actor.surface } });
    // `params` flags what a surface may want to say in a line of its own: a backgrounded call's log, and extras
    // (container processes, survivors) the text already names.
    const params: Record<string, string | number> = { ...(r.log ? { log: r.log } : {}), ...(r.extras?.length ? { extras: r.extras.length } : {}) };
    if (r.outcome === "stopped" || r.outcome === "backgrounded") return { outcome: "applied", code: "done", detail: r.text, drop: true, ...(Object.keys(params).length ? { params } : {}) };
    if (r.outcome === "not_running") return { outcome: "gone", code: "gone", detail: r.text, drop: true };
    return { outcome: "refused", code: "refused", detail: r.text };
  };

  // ── Inbox ─────────────────────────────────────────────────────────────────────────────────────────────────
  /** Items whose Send waits for Allow/Deny (or runs): one per item, whichever surface pressed it. */
  const sending = new Map<string, Surface>();
  const SEND_RESULT: Record<CardInboxSendOutcome, (to: string) => string> = {
    sent: (to) => `✅ replied to ${to}.`,
    failed: () => "⚠️ send failed — the reply was not delivered.",
    stale: () => "Not sent — the draft changed or was already sent while it waited.",
    busy: () => "Not sent — a send for this message is already in progress.",
  };

  /** A draft or a send ended: every surface redraws the item (spec §3.4), with the status it has now. */
  const announceInbox = (id: string): void => {
    const i = deps.inbox?.get(id);
    announce({ subject: `inbox:${id}`, event: "changed", ...(i ? { stamp: inboxStamp(i) } : {}), answer: { subject: `inbox:${id}`, action: "update", via: "engine", at: now() } });
  };

  const inboxHandler: KindHandler<"inbox"> = async (a, actor) => {
    const inbox = deps.inbox;
    if (!inbox) return unavailable;
    if (a.action === "send" && !inbox.send) return fail("unavailable", "unavailable", "the gateway is not configured");
    const subject = `inbox:${a.id}`;
    const item = inbox.get(a.id);
    if (!item) return fail("gone", "gone");
    if (a.action === "delete") {
      inbox.remove(a.id);
      return { outcome: "applied", code: "done", detail: "removed", drop: true };
    }
    if (a.action === "send" && item.status === "replied") {
      const last = ledger.lastAppliedCardAction(subject);
      return last ? alreadyFromJournal(subject, last) : { outcome: "already", code: "already", drop: true, params: { answer: "replied", surface: "engine", ageMs: 0 } };
    }
    if (a.stamp !== undefined && a.stamp !== inboxStamp(item)) return fail("changed", "changed", "the draft changed since this card was drawn");
    switch (a.action) {
      case "draft": {
        if (item.status !== "new" && item.status !== "drafted") return fail("refused", "refused", item.status === "with-agent" ? "A draft is already running." : "That message was already replied to.");
        const blocked = inbox.draftBlocked?.(actor, a.id);
        if (blocked) return fail("refused", "refused", blocked);
        const run = inbox.draft(a.id, actor, a.text?.trim() || undefined); // marks with-agent before its first await
        faults.contain("cards.inboxDraft", async () => {
          const out = await run;
          announceInbox(a.id);
          inbox.say(out.ok ? `✍️ A reply to ${item.from} is drafted — open it in /inbox.` : out.text);
        }, { item: a.id });
        return { outcome: "applied", code: "drafting" };
      }
      case "edit": {
        if (item.status === "with-agent" || item.status === "replied") return fail("refused", "refused", item.status === "replied" ? "That message was already replied to." : "A draft is running — wait for it.");
        inbox.setDraft(a.id, a.text!.trim());
        return { outcome: "applied", code: "done", detail: "reply staged", stamp: inboxStamp(inbox.get(a.id) ?? item) };
      }
      case "send": {
        const held = sending.get(a.id);
        if (held) return { outcome: "busy", code: "busy", params: { surface: held } };
        if (item.status === "with-agent") return fail("refused", "refused", "A draft is running — wait for it.");
        if (a.text?.trim() && a.text.trim() !== item.draft) {
          inbox.setDraft(a.id, a.text.trim());
        }
        const fresh = inbox.get(a.id) ?? item;
        if (!fresh.draft.trim()) return fail("refused", "refused", "Nothing to send yet — draft a reply first.");
        const approved = { draft: fresh.draft, version: fresh.draftVersion, to: fresh.from };
        sending.set(a.id, actor.surface);
        // The approval is answered by a LATER press: it runs detached, so this call never holds the update queue
        // that press arrives through. Nothing is sent before Allow; the send names the approved draft version.
        faults.contain("cards.inboxSend", async () => {
          try {
            const question = `Send this reply to ${approved.to}?\n\n${approved.draft}`;
            const verdict = await patientApproval((signal) => desk.ask({ chatId: inbox.operatorChat() ?? actor.chatId ?? 0, reason: question, tainted: true }, signal), question, {
              patience: inbox.patience,
              say: (text, priority) => inbox.say(text, priority),
              record: (kind, data) => ledger.recordEvent(kind, { data: { inboxItem: a.id, ...data } }),
            });
            if (verdict !== "allow") return inbox.say("Send cancelled.");
            const outcome = await inbox.send!(a.id, approved.draft, approved.version);
            inbox.say(SEND_RESULT[outcome](approved.to));
          } finally {
            sending.delete(a.id);
            announceInbox(a.id);
          }
        }, { item: a.id });
        return { outcome: "applied", code: "sendAsked" };
      }
    }
  };

  /** The stamp of a subject after an action: computed after the journal row is written (attention stamps hold its id). */
  const stampOf = (a: CardAction): string | undefined => {
    switch (a.kind) {
      case "plan": { const p = ledger.planById(a.id); return p ? planStamp(p) : undefined; }
      case "attention": { const r = ledger.attentionById(a.id); return r ? attentionStamp(r, lastId(`att:${a.id}`), now()) : undefined; }
      case "inbox": { const i = deps.inbox?.get(a.id); return i ? inboxStamp(i) : undefined; }
      default: return undefined;
    }
  };

  const dispatch = async (a: CardAction, actor: CardActor): Promise<HandlerResult> => {
    switch (a.kind) {
      case "escalation": return escalation(a, actor);
      case "decision": return decision(a, actor);
      case "plan": return (deps.handlers?.plan ?? planHandler)(a, actor);
      case "attention": return (deps.handlers?.attention ?? attentionHandler)(a, actor);
      case "tool": return (deps.handlers?.tool ?? toolHandler)(a, actor);
      case "inbox": return (deps.handlers?.inbox ?? inboxHandler)(a, actor);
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
      // The stamp the subject carries now (after the journal row, which the attention stamp counts).
      if (r.outcome === "applied" && !r.stamp) {
        const st = faults.guard("cards.stamp", () => stampOf(action));
        if (st) r = { ...r, stamp: st };
      }
      // A decision's close is announced by the ledger hook; every other applied action is announced here.
      if (r.outcome === "applied" && (action as { kind?: string })?.kind !== "decision" && (action as { kind?: string })?.kind !== "escalation" && subject !== "unknown") {
        announce({ subject, event: r.drop ? "closed" : "changed", ...(r.stamp ? { stamp: r.stamp } : {}), answer: r.answer ?? { subject, action: name, via: actor.surface, at: now() } });
      }
      // The console's plan and attention actions tell Telegram too (the old web-channel notice).
      if (r.outcome === "applied" && actor.surface === "web" && (action.kind === "plan" || action.kind === "attention") && subject !== "unknown") {
        faults.guard("cards.notice", () => deps.bus?.mirror("web", { kind: "notice", text: tEn("card.notice.action", { action: name, subject }) }));
      }
      return { ok: r.outcome === "applied", ...r };
    },
  };
}
