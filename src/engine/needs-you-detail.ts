/** What a pin's Open shows (ADR-0071): the item itself, with everything the operator needs to act on it —
 *  a decision's full question, options and card; a plan card's plan, its state, its actions and the file to
 *  read; an attention item explained, with its own actions and, for a `decision_stale` reminder, the
 *  decision it is about. Plain reads over the ledger, no AI, no file I/O (the plan file is read through
 *  /md-file, ADR-0046). A todo is not here: the console has its own todo sheet. */
import { join } from "node:path";
import type { DecisionRow, Ledger } from "./ledger";
import { answerable, isDeployCardQuestion, textAnswerRefusal } from "./decision-settle";
import { parseRef, staleDecisionOf } from "./needs-you";
import { planActions, planState, type PlanAction, type PlanState } from "./plans";
import { attentionView, type AttentionItemView } from "./project-view";
import { attentionStamp, planStamp } from "./card-actions";
import { isEscalationRow } from "./decision-settle";
import { reasonHtml } from "./feed-line";
import type { AnswerVia } from "./ledger";

export interface DecisionView {
  id: string;
  kind: DecisionRow["kind"];
  status: DecisionRow["status"];
  /** Open (or expired, ADR-0053): an answer is still taken. */
  answerable: boolean;
  /** How it is closed: by a typed answer or a pick (`text`), or only by its own card — a governor approval's
   *  Allow/Deny, an alert's OK — so the console never offers a reply that cannot work. */
  closedBy: "text" | "approval" | "alert";
  project?: string;
  /** A deploy card's decision: only the project's deploy card answers it (the console links there). */
  deployCard?: true;
  question: string;
  options?: string[];
  spec?: DecisionRow["spec"];
  threadId?: number;
  createdAt: number;
  answer?: string;
  /** A governor escalation (ADR-0102): true while a tool call waits on it; false for one a restart left behind. */
  live?: boolean;
  /** A governor escalation's reason as safe HTML (a command is a code block). */
  html?: string;
  /** Who closed it and when: shown as the card's last line (ADR-0102). */
  answeredVia?: AnswerVia;
  answeredAt?: number;
}

export interface PlanCardView {
  id: number;
  version: number;
  title: string;
  project: string;
  state: PlanState;
  actions: PlanAction[];
  /** The plan file as the worker wrote it (relative to the project), and its absolute path for /md-file. */
  path: string;
  file: string;
  /** The card stamp the buttons carry (ADR-0102). */
  stamp: string;
}

export type ItemDetail =
  | { type: "decision"; decision: DecisionView }
  | { type: "plan"; decisionId: string; answerable: boolean; question: string; plan: PlanCardView }
  | { type: "attention"; attention: AttentionItemView; linked?: Exclude<ItemDetail, { type: "attention" }> };

export interface ItemDetailDeps {
  ledger: Pick<Ledger, "decisionById" | "planByCard" | "attentionById" | "listPins" | "decisionSettleFactsByIds" | "openEscalationForSession" | "lastAppliedCardAction">;
  /** True while the escalation desk holds a waiting tool call for the decision (absent: none is live). */
  isLive?: (decisionId: string) => boolean;
}

function decisionView(d: DecisionRow, deps: ItemDetailDeps): DecisionView {
  const ledger = deps.ledger;
  const refusal = textAnswerRefusal(d, ledger);
  const escalation = isEscalationRow(d, ledger);
  return {
    id: d.id,
    kind: d.kind,
    status: d.status,
    answerable: answerable(d),
    closedBy: refusal === "approval" || refusal === "alert" ? refusal : "text",
    ...(d.project ? { project: d.project } : {}),
    ...(isDeployCardQuestion(d.question) ? { deployCard: true as const } : {}),
    question: d.question,
    ...(d.options?.length ? { options: d.options } : {}),
    ...(d.spec ? { spec: d.spec } : {}),
    ...(d.cause?.threadId !== undefined ? { threadId: d.cause.threadId } : {}),
    createdAt: d.createdAt,
    ...(d.answer !== undefined ? { answer: d.answer } : {}),
    ...(escalation ? { live: d.status === "open" && (deps.isLive?.(d.id) ?? false), html: reasonHtml(d.question) } : {}),
    ...(d.answeredVia ? { answeredVia: d.answeredVia } : {}),
    ...(d.answeredAt !== undefined ? { answeredAt: d.answeredAt } : {}),
  };
}

function decisionDetail(deps: ItemDetailDeps, id: string): Exclude<ItemDetail, { type: "attention" }> | undefined {
  const d = deps.ledger.decisionById(id);
  if (!d) return undefined;
  const p = deps.ledger.planByCard(d.id);
  if (!p) return { type: "decision", decision: decisionView(d, deps) };
  return {
    type: "plan",
    decisionId: d.id,
    answerable: answerable(d),
    question: d.question,
    plan: { id: p.id, version: p.version, title: p.title, project: p.project, state: planState(p), actions: planActions(p), path: p.path, file: join(p.folder, p.path), stamp: planStamp(p) },
  };
}

/** The item a pin ref names, or undefined (a bad ref, a gone item, or a todo). */
export function itemDetail(deps: ItemDetailDeps, ref: string, now: number): ItemDetail | undefined {
  const target = parseRef(ref);
  if (!target) return undefined;
  if (target.type === "dec") return decisionDetail(deps, target.id);
  if (target.type !== "att") return undefined;
  const r = deps.ledger.attentionById(target.id);
  if (!r) return undefined;
  const pinned = deps.ledger.listPins().some((p) => p.ref === ref && p.state === "pinned");
  const stale = staleDecisionOf(r, deps.ledger);
  // A stuck approval opens the escalation its session waits on (the open one, if the session asked more than once).
  const stuck = r.kind === "approval_stuck" ? deps.ledger.openEscalationForSession(r.key)?.id : undefined;
  const linkTo = stale ?? stuck;
  const linked = linkTo ? decisionDetail(deps, linkTo) : undefined;
  return { type: "attention", attention: attentionView(r, now, pinned, attentionStamp(r, deps.ledger.lastAppliedCardAction(`att:${r.id}`)?.id ?? 0, now)), ...(linked ? { linked } : {}) };
}
