// The seam for pinned answers (ADR-0127): which operator message an `answer` tool call answers, one pinned
// answer per question, and at most `pinMax` answers pinned by Neo per Telegram chat. State is one ledger meta key
// (`answers:pins`), so a restart still knows what to unpin. Every change is a synchronous read-modify-write; the
// Telegram calls run after the write and never throw (a pin or unpin that fails is logged, never blocks delivery).
import { CUSTOMER_CHAT, REPLAY_CHAT } from "./chats";
import { operatorMessageAmong, operatorTurnMessage } from "./dispatch";
import { faults } from "./fault";
import type { Cause, Ledger, MessageRow } from "./ledger";

export interface AnswersCfg { pin: boolean; pinMax: number }

const DEFAULT_CFG: AnswersCfg = { pin: true, pinMax: 1 };
const PIN_MAX_LIMIT = 10;
const META_KEY = "answers:pins";

/** Pure, key by key: a bad value is its default (a bad `pin` never turns pinning off). */
export function readAnswersCfg(raw: unknown): AnswersCfg {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const max = o.pinMax;
  return {
    pin: typeof o.pin === "boolean" ? o.pin : DEFAULT_CFG.pin,
    pinMax: typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= PIN_MAX_LIMIT ? max : DEFAULT_CFG.pinMax,
  };
}

export const ANSWER_TOOL = "answer";
export const ANSWER_DESCRIPTION =
  "Give the operator's answer. Use it when the operator's message asks a question (status, progress, how, what, why, when): " +
  "call it once, as your final answer, with the full answer text. Do not repeat the text afterwards. " +
  "Never use it for an acknowledgement, a plan or progress.";

/** The operator message this answer answers, or why it gets no pin. Pure over the ledger. */
export function answerTarget(
  ledger: Pick<Ledger, "messageById">, live: Cause | undefined, chat: number,
): { asked: number } | { noPin: string } {
  if (chat === CUSTOMER_CHAT) return { noPin: "the customer chat is never pinned" };
  if (chat === REPLAY_CHAT) return { noPin: "a replay is never pinned" };
  if (!live) return { noPin: "no operator message behind this turn" };
  const m = live.engine ? operatorMessageAmong(ledger, [live.msgId, live.threadId]) : operatorTurnMessage(ledger, live);
  return m ? { asked: m.id } : { noPin: "this turn was not started by an operator message" };
}

export interface PinPort { pin(chat: number, id: number): Promise<void>; unpin(chat: number, id: number): Promise<void> }

export interface AnswerPins {
  /** False: this question already has a pinned answer (or pinning is off). */
  claim(asked: number): boolean;
  /** The answer's ledger row. */
  recorded(asked: number, answer: number): void;
  /** Pin the first Telegram message of the answer, then unpin the oldest past `pinMax`. Never throws. */
  posted(asked: number, chat: number, messageId: number, port: PinPort): Promise<void>;
  /** Newest first, at most `pinMax`, rows that still exist. */
  list(): MessageRow[];
}

interface Entry { asked: number; answer?: number; at: number; tg?: { chat: number; msg: number } }
interface State { entries: Entry[] }

const DONE_KEY = "answers:done";
const DONE_MAX = 200;

export function createAnswerPins(d: {
  ledger: Pick<Ledger, "getMeta" | "setMeta" | "messageById">; cfg: () => AnswersCfg; now: () => number;
}): AnswerPins {
  /** Asked ids whose pin call is in flight: never pruned, so the result always finds its entry. */
  const pinning = new Set<number>();
  const read = (): State => {
    const v = d.ledger.getMeta(META_KEY)?.value as Partial<State> | undefined;
    return { entries: Array.isArray(v?.entries) ? v.entries.filter((e) => e && typeof e.asked === "number") : [] };
  };
  const readDone = (): number[] => {
    const v = d.ledger.getMeta(DONE_KEY)?.value;
    return Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : [];
  };
  /** Keep the newest `pinMax` entries, every entry still pinned and every entry whose pin is in flight. */
  const prune = (s: State): State => {
    const keepFrom = s.entries.length - d.cfg().pinMax;
    return { entries: s.entries.filter((e, i) => i >= keepFrom || e.tg || pinning.has(e.asked)) };
  };
  const write = (s: State): void => {
    s.entries.sort((a, b) => a.at - b.at);
    d.ledger.setMeta(META_KEY, prune(s), d.now());
  };
  /** Read, change one entry, write: synchronous, so two answers in flight cannot interleave. A missing entry
   *  (pruned meanwhile) is put back from `fallback` when given, so a settled pin or line is never lost. */
  const update = (asked: number, change: (e: Entry) => void, fallback?: Entry): Entry | undefined => {
    const s = read();
    let e = s.entries.find((x) => x.asked === asked);
    if (!e && fallback) { e = { ...fallback }; s.entries.push(e); }
    if (e) { change(e); write(s); }
    return e;
  };

  return {
    claim(asked) {
      if (!d.cfg().pin) return false;
      const s = read();
      const done = readDone();
      if (done.includes(asked) || s.entries.some((e) => e.asked === asked)) return false;
      d.ledger.setMeta(DONE_KEY, [...done, asked].slice(-DONE_MAX), d.now());
      s.entries.push({ asked, at: d.now() });
      write(s);
      return true;
    },
    recorded(asked, answer) {
      update(asked, (e) => { e.answer = answer; }, { asked, at: d.now() });
    },
    async posted(asked, chat, messageId, port) {
      if (!d.cfg().pin) return;
      // A claim pruned before its message posted is older than every survivor: put it back as the oldest (`at: 0`).
      const claimed = read().entries.find((e) => e.asked === asked) ?? (readDone().includes(asked) ? { asked, at: 0 } : undefined);
      if (!claimed || claimed.tg) return;
      pinning.add(asked);
      try {
        await port.pin(chat, messageId);
      } catch (err) {
        faults.report("telegram.answerPin", err, { chat, messageId });
        return;
      } finally {
        pinning.delete(asked);
      }
      update(asked, (e) => { e.tg = { chat, msg: messageId }; }, claimed);
      const pinned = read().entries.filter((e) => e.tg?.chat === chat);
      const stale = pinned.slice(0, Math.max(0, pinned.length - d.cfg().pinMax));
      for (const e of stale) {
        const msg = e.tg!.msg;
        try {
          await port.unpin(chat, msg);
        } catch (err) {
          faults.report("telegram.answerPin", err, { chat, messageId: msg, op: "unpin" });
        }
        update(e.asked, (x) => { delete x.tg; });
      }
    },
    list() {
      const rows: MessageRow[] = [];
      const entries = read().entries;
      for (let i = entries.length - 1; i >= 0 && rows.length < d.cfg().pinMax; i--) {
        const id = entries[i]!.answer;
        const row = id === undefined ? undefined : d.ledger.messageById(id);
        if (row) rows.push(row);
      }
      return rows;
    },
  };
}
