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
    draftBlocked: (actor) => ((o.briefDeps(actor).cfg.providers?.ownWork ?? "subscription") !== "subscription" ? new TaintedIsolationUnavailable().message : undefined),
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
