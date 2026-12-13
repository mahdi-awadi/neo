# Pin the answers to the operator's questions (todo #2011, ADR-0127)

approval: required. This adds one tool to every operator session and a Telegram pin. It is on by default.
**Plan:** `docs/superpowers/plans/2026-12-13-pin-question-answers.md`. **Decision:** ADR-0127.

## The order (operator, verbatim)

"Update neo project, when i ask question like how is charter118 hotel progress, the answer goes with other
information and update neo to be pin such answers"

## Goal

When the operator asks a question, the company's answer is easy to find. It is pinned silently in the Telegram chat
where it was delivered, and it shows in a "Pinned answers" strip in the web console. Acks, progress and digests are
not pinned. Customer work never gets this.

## Terms (CONTEXT.md)

**Pinned answer** (new), **Interactive turn**, **Source**, **Pin** (the needs-you mark; a different thing).

## Design (summary of ADR-0127)

1. Operator sessions get the tool `answer({ text })` (always loaded). The company decides that a message is a
   question and gives its final answer through the tool once.
2. The handler asks `answerTarget(ledger, liveCause, chat)` which operator message this answers. When there is
   one and `claim(asked)` succeeds, it sends the text with `kind: "answer"`, priority `done` and
   `answerTo: asked`. Otherwise it sends the text as a plain line, and the tool result says why there is no pin.
3. The pipeline's `recorded` wrapper calls `pins.recorded(asked, msgId)` for an `answer` line.
4. Telegram `send()` (both the direct path and the web mirror) calls `pins.posted(asked, chat, firstId, port)`.
   This pins silently, then unpins this chat's older Neo pins past `pinMax`.
5. The console reads `pins.list()` through `GET /api/answers`.

## The seam: `src/engine/answer-pins.ts` (new, one module, ledger-meta backed)

```ts
export interface AnswersCfg { pin: boolean; pinMax: number }           // default { pin: true, pinMax: 1 }
export function readAnswersCfg(raw: unknown): AnswersCfg;               // pinMax: integer 1..10, else default
export const ANSWER_TOOL = "answer";
export const ANSWER_DESCRIPTION: string;                                // the company's only instruction
/** The operator message this answer answers, or why it gets no pin. Pure over the ledger. */
export function answerTarget(
  ledger: Pick<Ledger, "messageById">, live: Cause | undefined, chat: number,
): { asked: number } | { noPin: string };
export interface PinPort { pin(chat: number, id: number): Promise<void>; unpin(chat: number, id: number): Promise<void> }
export interface AnswerPins {
  claim(asked: number): boolean;                     // false: this question already has a pinned answer
  recorded(asked: number, answer: number): void;     // the answer's ledger row
  posted(asked: number, chat: number, messageId: number, port: PinPort): Promise<void>; // never throws
  list(): MessageRow[];                              // newest first, at most pinMax, rows that still exist
}
export function createAnswerPins(d: { ledger: Pick<Ledger, "getMeta" | "setMeta" | "messageById">;
  cfg: () => AnswersCfg; now: () => number }): AnswerPins;
```

Rules inside the seam:

- `answerTarget`: `noPin` for the customer or replay chat, or for no live cause. Otherwise it uses
  `operatorTurnMessage(ledger, live)`. When `live.engine` is set, it uses `operatorMessageAmong(ledger,
  [live.threadId])` instead. `noPin` when neither finds an operator-written message (a scheduler or loop root).
- The state is one meta key, `answers:pins`: `{ entries: { asked, answer?, at, tg?: { chat, msg } }[] }`. Each
  change is a synchronous read-modify-write, so two answers in flight cannot interleave. The API calls run after
  the write.
- `posted`: does nothing when `pin` is off or `asked` is not claimed. It pins with `disable_notification`. On a
  failed pin it logs `faults` `telegram.answerPin`, records no `tg` and unpins nothing. When the pin succeeds, it
  sets `tg` and then unpins the oldest entries with `tg.chat === chat` past `pinMax`. Each unpin is guarded. A
  failed unpin (for example, the operator already unpinned it) still clears `tg`.
- Pruning: an entry is kept while it is one of the newest `pinMax` or its `tg` is set.

## Files and owners (one owner per file; details in the plan)

| Step | Files | Owner |
|---|---|---|
| S1 | `src/engine/answer-pins.ts` (new), `tests/answer-pins.test.ts` (new) | A |
| S2 | `src/engine/ledger.ts` (`MessageKind` + `"answer"`), `src/engine/trace.ts` (`refSuffix`), `src/engine/operator-bus.ts` (`LineIds.answerTo`, `knownIds`), `tests/answer-kind.test.ts` (new) | B |
| S3 | `src/config.ts`, `docs/CONFIG.md`, `tests/config-answers.test.ts` (new) | C |
| S4 | `src/engine/dispatch.ts` (`ReplyMeta.answerTo`, `NeoToolOpts.answer`, `DispatchDeps.answers`, the tool), `tests/answer-tool.test.ts` (new) | D |
| S5 | `src/engine/pipeline.ts`, `tests/pipeline-answer.test.ts` (new) | E |
| S6 | `src/frontends/telegram.ts`, `tests/telegram-answer-pin.test.ts` (new) | F |
| S7 | `src/engine/web-channel.ts`, `src/frontends/web.ts`, `tests/web-answers.test.ts` (new) | G |
| S8 (gated) | `src/frontends/web/app.ts`, `src/frontends/web/locales/{en,ar}/console.json`, `tests/console-answers.test.ts` (new) | H |

S8 waits until the other job commits its uncommitted `src/frontends/web/*` and `tests/console-*` edits. Until then,
nobody touches those files.

## Acceptance criteria

1. **Pinned once, silently.** An operator Telegram message → the company calls `answer` → one `done` line in the DM
   is recorded with kind `answer`. Its first Telegram message is pinned with `disable_notification: true`.
2. **Long answer.** An answer over 4096 characters is sent in chunks. Only the first chunk is pinned.
3. **Operator only.** The tool is absent from dispatch, loop, consult, ingress and replay sessions and from the
   customer chat, and absent everywhere when `answers.pin` is false. On those paths no pin API call is ever made.
4. **No operator message, no pin.** A turn whose cause is a scheduler or loop root, or no cause, gets its text
   delivered as a plain line. Nothing is pinned, and the tool result says why. A dispatch-result turn under an
   operator's thread is pinned.
5. **One per question.** A second `answer` to the same operator message is delivered but not pinned.
6. **Cap.** At most `pinMax` Neo-pinned answers per Telegram chat. The oldest is unpinned with
   `unpinChatMessage(chat, id)`. A message Neo did not pin is never unpinned. `unpinAllChatMessages` is never called.
7. **Fail-soft.** A pin or unpin that throws (no right, 400, 429, network) never stops or delays delivery. It
   logs `telegram.answerPin` and leaves the record consistent. A failed pin unpins nothing.
8. **Web path.** A question asked in the web console is answered in the console. It is listed by `GET /api/answers`
   and pinned in the Telegram DM through the mirror (`answerTo` survives `knownIds` and the bus).
9. **Quiet hours.** An answer held by quiet hours is not pinned (there is no message yet). The console still lists it.
10. **Config and restart.** `readAnswersCfg` falls back to the defaults on bad values, and `docs/CONFIG.md` has the
    row. After a restart (a new `createAnswerPins` on the same ledger), the next pin still unpins the old one.

## Edge cases covered by the criteria

The bot lacks the pin right (AC7). The operator unpinned the message by hand first (AC6/AC7: the unpin error is
logged and `tg` is cleared). Two answers race (synchronous meta write, AC5/AC6). An answer row was deleted (`list`
skips it). `pinMax` is lowered (the next pin unpins down to the new cap). Codex sessions use the same MCP tool, so
nothing is special. The service line "Neo pinned …" in a private chat is expected (ADR-0127).

## Out of scope (follow-ups, not built)

An unpin button in the console. Sending answers to the Decisions group. A golden entry that measures whether the
company uses the tool for questions and not for acks.

## Verification

`bunx tsc --noEmit` is clean. The new test files and the touched existing suites pass
(`bun --no-env-file test --timeout 30000 <files>`). No push, restart or CI. Done = live only after a restart that
the operator approves (ADR-0054).
