// The reserved (pseudo) chat ids an order or a message is recorded under. A leaf module with no
// imports, so the ledger and the task history (ADR-0067) read them without an import cycle through
// dispatch.ts, which re-exports them. Real operator chats are Telegram ids; 0 is the web console.

/** Reserved chat id for dispatched sub-projects, so they never hijack the operator's free-text
 *  routing (which always falls back to the default project). */
export const SUB_CHAT = -2;
/** Reserved chat id for company runs driven by a customer brief (never a real operator chat). */
export const CUSTOMER_CHAT = -3;
/** The pseudo-chat side-lane orders are recorded under (ADR-0057): never the folder's resume point,
 *  reload snapshot or consult fork, which all read SUB_CHAT. */
export const SIDE_CHAT = -5;
/** The pseudo-chat replay orders run under (W4 replay): the task-history firewall excludes it, so a replay never
 *  counts as a task. Taken ids: -1 loop, judge and review runs; -2 SUB_CHAT; -3 CUSTOMER_CHAT; -4 the engine's trace (ENGINE_CHAT_ID);
 *  -5 SIDE_CHAT; -6 this; -7 todo summaries. */
export const REPLAY_CHAT = -6;
/** The web console's pseudo-chat (real operator chats are Telegram ids; they are never 0). A decision raised from
 *  the console is homed here, and the console's resumer owns it (ADR-0102). */
export const WEB_CHAT = 0;
