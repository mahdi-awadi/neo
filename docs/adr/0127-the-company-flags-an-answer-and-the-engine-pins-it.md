# The company flags an answer with a tool; the engine pins it

**Status:** proposed (todo #2011, 13 Dec 2026). Restart-gated.
**Spec:** `docs/superpowers/specs/2026-12-13-pin-question-answers.md`.
**Plan:** `docs/superpowers/plans/2026-12-13-pin-question-answers.md`.
**Builds on:** ADR-0015 (causes and refs), ADR-0065 (pins = "needs you"), ADR-0072 §2.3 and ADR-0125
(`operatorTurnMessage`: "this turn is the operator's"), plan v2 T.2 (quiet hours).

## Context

The operator order (verbatim): "Update neo project, when i ask question like how is charter118 hotel progress, the
answer goes with other information and update neo to be pin such answers".

Facts checked on `dev` at 6a2ecf1:

- The company's prose reaches the operator through `onMessage` in `pipeline.ts` (the `start(...)` block). Each
  text block is sent as a `text` line as it streams. `onTurnEnd` carries no text. The engine cannot tell, when a
  block is sent, whether it is the last one or whether it answers a question.
- Every line goes to the DM firehose with progress lines, acks and digests (`priority.ts` `routeChat`). Nothing
  in `src` calls Telegram `pinChatMessage`.
- `deliverChunked` (`format.ts:402`) returns the FIRST message id of a long line.
- A web-console line reaches Telegram through `bus.mirror("web", {kind:"reply", …LineIds})` and the Telegram sink's
  `send()`. That path carries only `msgId` and `threadId`; it drops `meta.kind`.
- The `pins` table (ADR-0065) means "keep this item in the Pinned — needs you strip". `/pin` is chat focus.
- The SDK supports a per-tool `tool(…, { alwaysLoad: true })` (`sdk.d.ts:10641`).

## Decision

1. **AI decides with a tool.** Operator sessions (the company and a project session the operator opened) get one
   Neo tool, `answer({ text })`. The tool description says: when the operator's message asks a question (status,
   progress, how/what/why/when), give the final answer through this tool once, and do not repeat it as text. The
   tool is always loaded (per-tool `alwaysLoad`), so the instruction survives compaction and costs no ToolSearch.
2. **Code enforces.** The engine pins only when all of these are true. Otherwise it sends the text as an ordinary
   line and the tool result says why there is no pin (fail closed on the pin, never on delivery):
   - the tool exists only where `pipeline.ts` builds an operator session with `answers.pin` on. Dispatch runs,
     loops, consult, ingress, replay and the customer chat never get it;
   - the chat is not the customer or replay chat (checked again in the handler);
   - the live cause traces to a message the operator wrote (`operatorTurnMessage`). For a turn the engine started
     (a dispatch result), the thread root must be an operator-written message (`operatorMessageAmong`). A
     scheduler or loop thread has an engine root, so it gets no pin;
   - that operator message has no pinned answer yet (one pin per question; a second answer is sent unpinned).
3. **One identity travels.** The operator message id (`answerTo`) rides `ReplyMeta` → `LineIds` → the bus mirror →
   Telegram `send()`. The recorded line gets the new `MessageKind` `"answer"` with priority `done`. Routing does
   not change: the answer stays in the DM where the operator asked.
4. **Telegram pins the first chunk.** After `send()` has the first message id, it calls `pinChatMessage(chat, id,
   { disable_notification: true })`. When that succeeds, it unpins that chat's older Neo-pinned answers past
   `answers.pinMax`, oldest first, with `unpinChatMessage(chat, id)`. Neo never unpins a message it did not pin
   and never calls `unpinAllChatMessages`.
5. **State is a ledger meta record** (`answers:pins`): the operator message, the answer row, and the Telegram chat
   and message once pinned. It is bounded to `pinMax` plus what is still pinned. A restart keeps it. No migration
   is needed (`messages.kind` is free text).
6. **The console shows a "Pinned answers" strip** from the same record (newest first, at most `pinMax`), through
   `GET /api/answers`. It is not part of the needs-you strip or the badge.
7. **Config:** `answers: { pin: true, pinMax: 1 }`. The operator ordered the feature, so it is on by default.
   `pinMax` 1 means the newest answer replaces the last one. `pin: false` gives today's behaviour exactly.

## Rejected alternatives

| Option | Why not |
|---|---|
| Pin the last text of every operator turn | It also pins the acks of orders ("queued #2011"). The pinned answer gets lost again |
| Pin turns that dispatched nothing | That also pins clarifying questions and greetings. It is a guess, not a decision |
| Engine classifies the operator text as a question (regex on `?`, keywords) | Prose classification in code. The verbatim order has no `?`. Arabic uses `؟`. AI decides, code enforces |
| A judge model classifies each reply | An extra model call on every operator turn, for a decision the company already makes |
| A no-text `pin_answer()` mark that pins the turn's last text | The model writes its final text after its last tool call, so the engine guesses which block to pin |
| A prose marker (`📌` at the start of the answer) | It cannot be enforced, it shows in the text, and a missing marker fails without a sign |
| Reuse the `pins` table and the needs-you strip | ADR-0065 defines a pin as "needs you". An answer would raise the badge and its count |
| A new ledger table | A small bounded list. Meta is durable and needs no restart-gated migration |
| Route answers to the Decisions group | Not ordered. The group is for decisions and job outcomes. A follow-up if the operator wants it |
| Hold an answer during quiet hours and pin it at the digest | The default hold list does not hold `done`. A held line has no message to pin; the console still lists it |

## Consequences

- In a private chat, Telegram still shows a service line ("Neo pinned …") even with `disable_notification`. The
  bot can pin in a private chat without admin rights. In a group it needs `can_pin_messages`. A refused pin is a
  logged fault (`telegram.answerPin`). The answer is already delivered.
- The company's tool list grows by one always-loaded schema (about 150 tokens, cached).
- A web-asked question is pinned in the Telegram DM too, because the mirror carries `answerTo`.
- Old lines keep their kind. Only new answers are pinned.

## Revisit

If the company pins acks or skips real questions, tighten the tool description first. A golden entry can measure
it. Do not move the decision into code.
