// The console's card buttons, the parts that need no DOM (ADR-0102 spec §6.3, §8): why a request failed, what state an
// escalation card is in, the who line of an answered card, and what a `card` event on the stream must refresh.
// Every word comes from the console catalogue through the caller's translate function (`tx`: plain text).
import { answerLine, type AnswerLineFact, type Translate } from "../../engine/card-text";

const escHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A request the page cannot continue: the session moved on (a new login, an upgrade) or ended. */
export interface Failure {
  kind: "session" | "signIn";
  text: string;
  /** The label of the one button that fixes it: the page is opened again. */
  button: string;
}

/** A refused state change that is a session problem, worded for the operator; `undefined` for every other reply.
 *  A 403 `csrf` is a tab left open across an upgrade or a new login (Review focus 1): never a bare "failed". */
export function requestFailure(status: number, body: unknown, t: Translate): Failure | undefined {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (status === 403 && error === "csrf") return { kind: "session", text: t("card.session.changed"), button: t("card.session.reload") };
  if (status === 401) return { kind: "signIn", text: t("card.session.signIn"), button: t("card.session.reload") };
  return undefined;
}

export type EscalationState = "live" | "notWaiting" | "closed";

/** An approval card: open with a call waiting (buttons), open with nothing waiting (a restart left it), or closed. */
export function escalationState(d: { answerable: boolean; live?: boolean }): EscalationState {
  if (!d.answerable) return "closed";
  return d.live === false ? "notWaiting" : "live";
}

/** The answer on a closed decision view, as `answerLine` reads it. `undefined` while it is open or when the row does
 *  not say who closed it. An escalation's answer is its verdict; a row closed without an answer is "closed". */
export function answerFactOf(
  d: { answerable: boolean; status: string; answer?: string; answeredVia?: string; answeredAt?: number },
  escalation: boolean,
): AnswerLineFact | undefined {
  if (d.answerable || !d.answeredVia || d.answeredAt === undefined) return undefined;
  const base = { via: d.answeredVia, at: d.answeredAt };
  if (escalation && (d.answer === "allow" || d.answer === "deny")) return { action: d.answer, ...base };
  if (d.status !== "answered") return { action: "closed", ...(d.answer ? { text: d.answer } : {}), ...base };
  return { action: "answered", ...(d.answer ? { text: d.answer } : {}), ...base };
}

/** The who line as markup for the console: the age and the answer's words are isolated, so a number or a Latin word
 *  never reorders inside Arabic text (the numbers rule). */
export function whoLineHtml(fact: AnswerLineFact, t: Translate, now: number): string {
  return answerLine(fact, t, {
    now,
    style: "console",
    isolate: (s, ltr) => (ltr ? `<bdi dir="ltr" class="ref">${escHtml(s)}</bdi>` : `<bdi>${escHtml(s)}</bdi>`),
  });
}

/** What a `card` event refreshes besides the elements that carry its subject (spec §6.3). */
export interface CardEffects { pins: boolean; inbox: boolean; running: boolean }

export function cardEffects(change: { subject: string; event?: string }): CardEffects {
  const kind = change.subject.slice(0, change.subject.indexOf(":"));
  return { pins: kind !== "inbox" && kind !== "tool", inbox: kind === "inbox", running: kind === "tool" };
}
