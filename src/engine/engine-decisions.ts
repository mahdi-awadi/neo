// Engine decisions (WCCA W3 spec §3.7, §8): a decision raised by engine code, not by a worker, with a typed
// handler. It reuses the one decision path — `raiseOperatorDecision` (passed in through deps, so this module
// never imports dispatch.ts) and `checkDecision` — and adds only: the card shape, the `engine:<kind>:<ref>`
// marker, one open card per (kind, ref), and the answer hook. An engine decision never resumes a session,
// releases a parked todo or seeds a folder; the handler for its kind runs contained (ADR-0010), and a failure
// is one `engine_decision_error` event with nothing else (fail closed).
import EN from "../frontends/web/locales/en/console.json";
import type { Cause, DecisionRow, Ledger } from "./ledger";
import { checkDecision, normalizeAsk, type DecisionInput, type StructuredAsk } from "./structured-question";

export const ENGINE_DECISION_PREFIX = "engine:";
export interface EngineOption { id: string; labelKey: string; explanationKey: string }
export interface EngineCard {
  kind: string; ref: string; titleKey: string; contextKey: string; facts: Record<string, string | number>;
  options: EngineOption[]; recommended: { id: string; reasonKey: string }; project?: string; folder?: string;
  /** Facts derived from the catalogue at render time (a card's text lines, per locale). They are never stored:
   *  the stored `facts` stay keys and numbers, and every locale rebuilds the text from them. */
  expand?: (cat: Catalogue, facts: Record<string, string | number>) => Record<string, string | number>;
}
export type EngineAnswer = { optionId: string } | { typed: string };
export type EngineHandler = (ref: string, answer: EngineAnswer, ctx: { decisionId: string; at: number; cause?: Cause }) => Promise<string>;
/** A nested message catalogue, like the console's `en/console.json`. */
export type Catalogue = Record<string, unknown>;

export interface EngineDecisionDeps {
  ledger: Ledger;
  /** `raiseOperatorDecision` bound to the daemon's deps. */
  raise: (params: {
    project?: string; folder?: string; orderId?: string; chatId: number; question: string; spec?: StructuredAsk;
    now?: () => number; cause?: Cause;
  }) => Promise<string>;
  /** The operator chat the decision is homed to. */
  chatId: number;
  /** Posts a handler's reply line. Absent → the reply is dropped. */
  say?: (chatId: number, text: string) => unknown;
  /** The EN catalogue; default the console's. Tests pass a fixture. */
  catalogue?: Catalogue;
  now?: () => number;
}

const handlers = new Map<string, EngineHandler>();
/** Set by the daemon (T21); tests register fakes. A second registration for a kind replaces the first. */
export function registerEngineHandler(kind: string, h: EngineHandler): void {
  handlers.set(kind, h);
}

export const engineMarker = (kind: string, ref: string): string => `${ENGINE_DECISION_PREFIX}${kind}:${ref}`;

/** `engine:<kind>:<ref>` → its parts. The kind has no colon; the ref may. */
export function parseEngineMarker(orderId: string | undefined): { kind: string; ref: string } | undefined {
  if (!orderId?.startsWith(ENGINE_DECISION_PREFIX)) return undefined;
  const rest = orderId.slice(ENGINE_DECISION_PREFIX.length);
  const at = rest.indexOf(":");
  if (at <= 0 || at === rest.length - 1) return undefined;
  return { kind: rest.slice(0, at), ref: rest.slice(at + 1) };
}

function text(cat: Catalogue, key: string): string {
  let node: unknown = cat;
  for (const part of key.split(".")) node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
  if (typeof node !== "string" || !node) throw new Error(`engine card: catalogue key "${key}" is missing`);
  return node;
}

function fill(template: string, facts: Record<string, string | number>): string {
  // The catalogues are i18next files (`{{fact}}`); the single-brace form is read too.
  return template.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_m, a: string | undefined, b: string | undefined) => {
    const name = (a ?? b)!;
    const v = facts[name];
    if (v === undefined) throw new Error(`engine card: fact "${name}" is missing`);
    return String(v);
  });
}

/** One catalogue text with its `{{fact}}` placeholders filled (the engine's lines inside a card's facts). */
export function engineText(cat: Catalogue, key: string, facts: Record<string, string | number>): string {
  return fill(text(cat, key), facts);
}

/** The card as a `DecisionInput` from the EN catalogue, `{fact}` placeholders filled. Numbers are not isolated:
 *  Telegram is LTR; the AR console rendering isolates them (T20). Throws on a missing key or fact. */
export function renderEngineCard(card: EngineCard, en: Catalogue): DecisionInput {
  const facts = card.expand ? { ...card.facts, ...card.expand(en, card.facts) } : card.facts;
  const f = (key: string) => fill(text(en, key), facts);
  const options = card.options.map((o) => ({ label: f(o.labelKey), explanation: f(o.explanationKey) }));
  const pick = card.options.findIndex((o) => o.id === card.recommended.id);
  if (pick < 0) throw new Error(`engine card: recommended option "${card.recommended.id}" is not an option`);
  return {
    title: f(card.titleKey),
    context: f(card.contextKey),
    options,
    recommended: { option: options[pick]!.label, reason: f(card.recommended.reasonKey) },
  };
}

export function openEngineDecision(ledger: Ledger, kind: string, ref: string): DecisionRow | undefined {
  const open = ledger.openDecisionsForOrder(engineMarker(kind, ref))[0];
  return open ? ledger.decisionById(open.id) : undefined;
}

/** Close a card whose question is gone (ADR-0053), keeping `reason` as its answer. */
export function closeEngineDecision(ledger: Ledger, id: string, reason: string): void {
  ledger.supersedeDecision(id, reason);
}

/** Raise the card (one open card per kind and ref: a second raise returns the open one). */
export async function raiseEngineDecision(d: EngineDecisionDeps, card: EngineCard, cause?: Cause): Promise<string> {
  const open = openEngineDecision(d.ledger, card.kind, card.ref);
  if (open) return open.id;
  const input = renderEngineCard(card, d.catalogue ?? (EN as Catalogue));
  const checked = checkDecision(input);
  if (!checked.ok) throw new Error(`engine card ${card.kind}:${card.ref} fails the decision check: ${checked.problems.join(" ")}`);
  const q0 = checked.ask.questions[0]!;
  const spec = normalizeAsk({
    ...checked.ask,
    questions: [{ ...q0, optionIds: card.options.map((o) => o.id) }],
    i18n: {
      titleKey: card.titleKey, contextKey: card.contextKey,
      optionKeys: card.options.map((o) => o.labelKey), explanationKeys: card.options.map((o) => o.explanationKey),
      reasonKey: card.recommended.reasonKey, facts: card.facts,
    },
  });
  if (!spec?.i18n || !spec.questions[0]?.optionIds) throw new Error(`engine card ${card.kind}:${card.ref} could not be stored`);
  return d.raise({
    project: card.project, folder: card.folder, orderId: engineMarker(card.kind, card.ref), chatId: d.chatId,
    question: input.title, spec, now: d.now, cause,
  });
}

/** The answer path's hook: true when `dec` is an engine decision. The handler then runs contained, off the
 *  caller's path; its reply line is posted, and any failure is one `engine_decision_error` event. */
export function answerEngineDecision(
  d: EngineDecisionDeps,
  dec: Pick<DecisionRow, "id"> & Partial<Pick<DecisionRow, "orderId" | "spec" | "cause" | "chatId">>,
  answer: string,
): boolean {
  const marker = parseEngineMarker(dec.orderId);
  if (!marker) return false;
  const q = dec.spec?.questions[0];
  const at = q ? q.options.indexOf(answer) : -1;
  const optionId = at >= 0 ? q?.optionIds?.[at] : undefined;
  const parsed: EngineAnswer = optionId !== undefined ? { optionId } : { typed: answer };
  const fail = (error: unknown) => {
    try {
      d.ledger.recordEvent("engine_decision_error", {
        cause: dec.cause, at: d.now?.(),
        data: { id: dec.id, kind: marker.kind, ref: marker.ref, error: error instanceof Error ? error.message : String(error) },
      });
    } catch { /* the record is best-effort (ADR-0010) */ }
  };
  const handler = handlers.get(marker.kind);
  if (!handler) {
    fail(`no handler for kind "${marker.kind}"`);
    return true;
  }
  void (async () => {
    try {
      const line = await handler(marker.ref, parsed, { decisionId: dec.id, at: (d.now ?? Date.now)(), cause: dec.cause });
      if (line) await d.say?.(dec.chatId ?? d.chatId, line);
    } catch (e) {
      fail(e);
    }
  })();
  return true;
}
