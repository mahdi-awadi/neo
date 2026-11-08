/**
 * Deploy card surfaces (W5 T26, spec §10.1, ADR-0096): the Telegram card (`createDeployCards`: post to the Decisions
 * channel, edit at each state and step change, open and close the decision row) and the tap adapter
 * (`handleDeployTap`: a thin step from callback data to `DeployRunner.answer`). The adapter holds no rule: the admin,
 * state and hash checks all live in the runner, so a tap on a card whose edit failed is refused there. Console card
 * actions (ADR-0102) can move this adapter into the one engine action path unchanged.
 */
import { cardButtons, cardText, parseCardCallback, type CardAction as TapAction, type CardContext } from "./deploy-card";
import type { CardAction, CardAnswer, CardContextLite, DeployCards, DeployRunner } from "./deploy-runner";
import type { DeployRow, Ledger } from "./ledger";
import type { DeployState } from "./deploy-types";

/** The card's action names to the runner's. */
export const RUNNER_ACTION: Record<TapAction, CardAction> = {
  approve: "approve", reject: "reject", confirm: "confirm", rollback: "rollback_app", rollbackConfirm: "rollback_confirm", keep: "keep_live",
  handled: "handled", retry: "retry_rollback",
};

/** States after which a card shows no buttons and its decision row is closed. */
const FINAL: readonly DeployState[] = ["live", "rolled_back", "failed", "rejected", "expired", "superseded", "cancelled"];

export const OUT_OF_DATE = "This card is out of date. Use the newest card.";

export interface TapFrom { id: number; chatId: number; messageId: number }
export interface TapDeps { runner: Pick<DeployRunner, "answer">; ledger: Pick<Ledger, "deployById">; cards?: Pick<TelegramDeployCards, "heal"> }

/** One tap on a deploy card. Never throws; an unreadable tap is "out of date". */
export async function handleDeployTap(data: string, from: TapFrom, deps: TapDeps): Promise<{ ok: boolean; text: string }> {
  const tap = parseCardCallback(data);
  if (!tap) return { ok: false, text: OUT_OF_DATE };
  const answer: CardAnswer = {
    action: RUNNER_ACTION[tap.action], hash: tap.hash, by: String(from.id), surface: "telegram", ref: `${from.chatId}:${from.messageId}`,
  };
  let out: { ok: boolean; text: string };
  try {
    out = await deps.runner.answer(tap.id, answer);
  } catch {
    return { ok: false, text: "The answer failed inside the engine. Nothing changed." };
  }
  if (!out.ok && deps.cards) {
    // The tapped card may still show old buttons (an edit failed): redraw it from the row.
    try {
      const row = deps.ledger.deployById(tap.id);
      if (row && row.cardChatId === from.chatId && row.cardMessageId === from.messageId) await deps.cards.heal(row);
    } catch { /* the refusal stands */ }
  }
  return out;
}

/** The parts of grammy's `Api` the cards use. */
export interface CardApi {
  sendMessage(chatId: number, text: string, other?: Record<string, unknown>): Promise<{ message_id: number; chat: { id: number } }>;
  editMessageText(chatId: number, messageId: number, text: string, other?: Record<string, unknown>): Promise<unknown>;
}
export interface DeployCardsDeps {
  api: CardApi;
  /** The Decisions channel (else the admin DM); undefined = no channel yet, the card is not posted. */
  chatId: () => number | undefined;
  ledger: Pick<Ledger, "openDecision" | "setDecisionMessage" | "patchDeploy" | "resolveDecision" | "decisionById">;
  now: () => number;
  /** Facts the card shows that the row does not hold (commits, live-since, the start-by window). */
  ctxFor?: (row: DeployRow) => CardContext | undefined;
}
export interface TelegramDeployCards extends DeployCards {
  /** Redraws a card now, whatever was drawn last. */
  heal(row: DeployRow): Promise<void>;
}

const keyboard = (row: DeployRow, ctx?: CardContextLite) =>
  ({ inline_keyboard: cardButtons(row, ctx).map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) });
const notModified = (e: unknown): boolean => /message is not modified/i.test(e instanceof Error ? e.message : String(e));

export function createDeployCards(d: DeployCardsDeps): TelegramDeployCards {
  /** What each card shows, so an edit happens at a state or step change and never per health sample. */
  const drawn = new Map<number, string>();
  const keyOf = (row: DeployRow, ctx?: CardContextLite): string => `${row.state}|${row.step ?? ""}|${row.attempt}|${ctx?.armed ? 1 : 0}`;
  const ctxOf = (row: DeployRow, lite?: CardContextLite): CardContext => ({ ...(d.ctxFor?.(row) ?? {}), ...(lite?.armed ? { armed: true } : {}) });

  function closeDecision(row: DeployRow): void {
    if (!FINAL.includes(row.state) || !row.decisionId) return;
    try {
      const dec = d.ledger.decisionById(row.decisionId);
      if (dec?.status === "open") d.ledger.resolveDecision(dec.id, `Deploy #${row.id} is ${row.state}.`, d.now());
    } catch { /* the card text already says it */ }
  }

  async function draw(row: DeployRow, lite: CardContextLite | undefined, force: boolean): Promise<void> {
    if (row.cardChatId === undefined || row.cardMessageId === undefined) return;
    const key = keyOf(row, lite);
    if (!force && drawn.get(row.id) === key) {
      closeDecision(row);
      return;
    }
    try {
      await d.api.editMessageText(row.cardChatId, row.cardMessageId, cardText(row, d.now(), ctxOf(row, lite)), { reply_markup: keyboard(row, lite) });
    } catch (e) {
      if (!notModified(e)) throw e; // a failed edit is retried by the next one
    }
    drawn.set(row.id, key);
    closeDecision(row);
  }

  return {
    async post(row) {
      const chat = d.chatId();
      if (chat === undefined) return undefined;
      const sent = await d.api.sendMessage(chat, cardText(row, d.now(), ctxOf(row)), { reply_markup: keyboard(row) });
      const at = { chatId: sent.chat.id, messageId: sent.message_id };
      drawn.set(row.id, keyOf(row));
      try {
        // A decision row with no order: a typed reply is refused (textAnswerRefusal "approval"); only the card's buttons answer.
        const id = d.ledger.openDecision({
          kind: "decision", project: row.project, folder: row.folder,
          question: `Deploy #${row.id}: ${row.project} to ${row.env}. Answer with the buttons on the card.`,
        }, d.now());
        d.ledger.setDecisionMessage(id, at.chatId, at.messageId);
        d.ledger.patchDeploy(row.id, row.state, { decisionId: id }, d.now());
      } catch { /* the card stands; the console lists the row */ }
      return at;
    },
    edit: (row, ctx) => draw(row, ctx, false),
    heal: (row) => draw(row, undefined, true),
    async note(row, text) {
      if (row.cardChatId === undefined) return;
      await d.api.sendMessage(row.cardChatId, text, row.cardMessageId !== undefined ? { reply_parameters: { message_id: row.cardMessageId } } : undefined);
    },
  };
}
