// The inbox seam of the card path (ADR-0102): builds `CardInboxDeps` over the real customer inbox, the company
// brief and the gateway. It lives apart from `card-actions.ts` because the history code reaches that module's import
// graph, and the customer inbox must never be on it (ADR-0067, tests/history-firewall.test.ts). Only the daemon and
// the frontends import this file.
import type { Inbox } from "./inbox";
import { draftInboxReply, sendInboxReply } from "./inbox-actions";
import { TaintedIsolationUnavailable, type IngressDeps } from "./ingress";
import type { CardActor, CardInboxDeps } from "./card-actions";
import type { ApprovalPatience } from "./escalation";
import type { Priority } from "./priority";
import type { OperatorBus } from "./operator-bus";

export interface CardInboxOpts {
  inbox: Inbox;
  /** The deps the tainted drafting brief runs with; its reply goes to the surface that pressed Draft. */
  briefDeps: (actor: CardActor) => IngressDeps;
  /** Absent: no gateway, so Send is `unavailable`. */
  gateway?: { url: string; secret: string };
  fetch?: typeof fetch;
  patience: ApprovalPatience;
  say: (text: string, priority?: Priority) => void;
  operatorChat: () => number | undefined;
}

export function createCardInbox(o: CardInboxOpts): CardInboxDeps {
  const { inbox } = o;
  return {
    get: (id) => inbox.get(id),
    setDraft: (id, text) => inbox.setDraft(id, text),
    remove: (id) => inbox.delete(id),
    draftBlocked(actor, id) {
      const cfg = o.briefDeps(actor).cfg;
      if (cfg.geminiEmailModel && inbox.get(id)?.channel === "email") {
        return cfg.solo?.enabled || !cfg.geminiApiKey || cfg.providers.customerWork !== "gemini"
          ? "Gemini email drafting is unavailable." : undefined;
      }
      return (cfg.providers?.ownWork ?? "subscription") !== "subscription" ? new TaintedIsolationUnavailable().message : undefined;
    },
    async draft(id, actor, instructions = "") {
      try {
        // draftInboxReply marks the item with-agent before its first await, so a second press sees it at once.
        const draft = await draftInboxReply(inbox, id, instructions, o.briefDeps(actor));
        return draft === undefined ? { ok: false, text: "That message is no longer in the inbox." } : { ok: true };
      } catch (e) {
        if (e instanceof TaintedIsolationUnavailable) return { ok: false, text: e.message };
        return { ok: false, text: `The draft failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
    ...(o.gateway
      ? { send: (id: string, text: string, draftVersion: number) => sendInboxReply(inbox, id, text, o.gateway!, o.fetch ?? fetch, { draftVersion }) }
      : {}),
    patience: o.patience,
    say: o.say,
    operatorChat: o.operatorChat,
  };
}

/** The drafting brief's reply line (ADR-0102). A Telegram press answers in its own chat; a console press shows the line
 *  on the console. `mirror("engine")` skips no sink, so the web sink gets it (it was skipped when the origin was "web"). */
export function draftReplyLine(
  d: { bus: Pick<OperatorBus, "mirror">; sendToChat?: (chatId: number, text: string, project?: string) => unknown },
  actor: CardActor,
  text: string,
  project?: string,
): void {
  if (actor.surface === "telegram" && d.sendToChat && actor.chatId !== undefined) void d.sendToChat(actor.chatId, text, project);
  else d.bus.mirror("engine", { kind: "notice", text: project ? `#${project} ${text}` : text });
}

/** A line to the operator on both surfaces, once each: the alert reaches Telegram, so the bus line skips the Telegram sink. */
export function inboxSayLine(d: { bus: Pick<OperatorBus, "mirror">; alert: (text: string) => void }, text: string): void {
  d.alert(text);
  d.bus.mirror("telegram", { kind: "notice", text });
}
