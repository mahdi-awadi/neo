# Pin the answers to the operator's questions: implementation plan (todo #2011)

> **For agentic workers:** use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans.
> Each step has a checkbox (`- [x]`). Write the failing test first.

**Goal:** the company's answer to an operator question is pinned silently in Telegram and listed in the console.
Nothing else is pinned, and customer work never is.
**Spec:** `docs/superpowers/specs/2026-12-13-pin-question-answers.md` (AC1-AC10). **Decision:** ADR-0127.
**Stack:** Bun, TypeScript, grammy `api.pinChatMessage` / `api.unpinChatMessage`, Agent SDK `tool(…, { alwaysLoad })`.
No new dependency and no migration. Line numbers are from `dev` at 6a2ecf1.

## Global constraints

- TDD: write the failing test, watch it fail, then write the minimal code. `bunx tsc --noEmit` is clean.
- Run only your step's tests plus the suites named in the step:
  `bun --no-env-file test --timeout 30000 <files>`. Never wrap a test in `timeout`. Run long commands in the
  background.
- One owner per file. Do not edit a file that another step owns. Commit with `git add <your paths>` only.
- Do NOT touch the uncommitted `src/frontends/web/*` or `tests/console-*.test.ts` files (another job's work) before
  S8 is unblocked.
- No push, merge, CI or restart. Every fault is contained with `faults.guard` / `faults.contain` (ADR-0010).

## Order

S1 and S2 run in parallel. Then S3, S4, S6 and S7 run in parallel (they need S1 and S2). S5 needs S4. S8 is gated.

## S1 — the seam: `src/engine/answer-pins.ts` (owner A)

Files: `src/engine/answer-pins.ts` (new), `tests/answer-pins.test.ts` (new).

- [x] Failing tests first, against an in-memory ledger (`createLedger(":memory:")`, as in other tests):
  - `readAnswersCfg`: `undefined` → `{ pin: true, pinMax: 1 }`. `pinMax` 0, 11, 2.5 or `"3"` → 1. `pin: "yes"` →
    true (the default). `{ pin: false, pinMax: 3 }` is kept.
  - `answerTarget`: the customer chat (`CUSTOMER_CHAT`) and the replay chat (`REPLAY_CHAT`) → `noPin`. No cause →
    `noPin`. A cause whose message is operator-written (role `user`, surface `telegram` or `web`) → `{ asked }`.
    An `engine` cause in a thread whose root is operator-written → `{ asked: root }`. An `engine` cause under an
    engine-written root (a loop or scheduler) → `noPin`. An assistant-written cause → `noPin`.
  - `claim`: the first claim is true and the second claim for the same `asked` is false. `pin: false` → false.
  - `posted` with a fake `PinPort` that records calls: it pins `(chat, id)` once, and `pin` receives the
    `disable_notification` intent (the port takes it in S6). An unclaimed `asked` → no call.
  - Cap: `pinMax` 1, two answers in one chat → the second pin, then `unpin(chat, firstId)`. Two chats → no
    cross-chat unpin. Lower `pinMax` from 3 to 1 → the next pin unpins two.
  - Pin throws → no unpin, `tg` is not set, and `posted` resolves. Unpin throws → `tg` is cleared anyway.
  - Restart: a second `createAnswerPins` on the same ledger unpins the first instance's pin.
  - `list`: newest first, at most `pinMax`, and skips an `answer` row id that `messageById` cannot find.
  - Pruning: after 5 answers with `pinMax` 1, the meta record holds at most 1 entry plus the still-pinned ones.
- [x] Implement it as specified in the spec's seam section (`ANSWER_TOOL`, `ANSWER_DESCRIPTION`, `answerTarget`
  reusing `operatorTurnMessage` / `operatorMessageAmong` from `dispatch.ts`, `createAnswerPins` over meta key
  `answers:pins`). Note on the import cycle: if importing from `dispatch.ts` makes a cycle, move the two helpers
  to a new leaf module only with S4's owner agreeing. Otherwise import them; do not copy them.
- [x] `ANSWER_DESCRIPTION` says, in plain words: use it when the operator's message asks a question (status,
  progress, how/what/why/when), once, as the final answer; do not repeat the text afterwards; never use it for an
  ack, a plan or progress.
- [x] Commit: `feat(answers): answer-pins seam (ADR-0127, todo #2011)`.

## S2 — the kind and the identity on the line (owner B)

Files: `src/engine/ledger.ts` (`MessageKind` only), `src/engine/trace.ts` (`refSuffix` only),
`src/engine/operator-bus.ts` (`LineIds`, `knownIds`), `tests/answer-kind.test.ts` (new).

- [x] Failing tests: `refSuffix("answer", false, "m12", "auto")` shows the ref (like `result`), and `"off"` hides
  it. `knownIds({ msgId: 1, answerTo: 7 })` keeps `answerTo`. `knownIds({})` adds no key.
- [x] Add `"answer"` to `MessageKind` (`ledger.ts:107`). Add it to `refSuffix`'s list (`trace.ts:83`). Add
  `answerTo?: number` to `LineIds` (`operator-bus.ts:45`) and keep it in `knownIds`.
- [x] Run `tests/answer-kind.test.ts tests/trace.test.ts tests/operator-bus.test.ts tests/ledger-trace.test.ts`
  and `bunx tsc --noEmit`. Fix any exhaustive switch over `MessageKind` that tsc names, in your files only. If
  another owner's file breaks, report it.
- [x] Commit: `feat(answers): answer kind and answerTo on lines (ADR-0127)`.

## S3 — config (owner C; needs S1)

Files: `src/config.ts`, `docs/CONFIG.md`, `tests/config-answers.test.ts` (new).

- [x] Failing test: `loadConfig` with no `answers` → `cfg.answers` equals `{ pin: true, pinMax: 1 }`, and a
  `config.json` value is read through `readAnswersCfg`.
- [x] Add `answers?: AnswersCfg` next to `quietHours` (`config.ts:436`) and `answers: readAnswersCfg(fileCfg.answers)`
  (next to `config.ts:994`).
- [x] `docs/CONFIG.md` row (next to `quietHours`): key `answers`, default `{ pin: true, pinMax: 1 }`, ADR-0127.
  The row says that `pin: false` is today's behaviour, that `pinMax` is 1-10 Neo-pinned answers per Telegram chat
  (the oldest is unpinned), that a bad value keeps the default, and that it is restart-gated.
- [x] Commit: `feat(answers): answers config knob (ADR-0127)`.

## S4 — the `answer` tool (owner D; needs S1, S2)

Files: `src/engine/dispatch.ts`, `tests/answer-tool.test.ts` (new).

- [x] Failing tests (build tools with `neoMcpServers` and call the handler, as the `send_file` and `ask_operator`
  tests do):
  - With `answer: true` and `deps.answers.pin` on, the tool is listed and marked always-loaded. It is absent when
    `answer` is unset, with `profile: "consult"`, for `CUSTOMER_CHAT` and for `REPLAY_CHAT`, or with `pin: false`.
  - With an operator cause, the call makes ONE `deps.reply(chat, text, project, "done", { kind: "answer",
    answerTo, cause })` and the result says it is pinned (AC1).
  - With a loop-root cause, the call makes ONE plain `deps.reply` (no `kind: "answer"`, no `answerTo`), and the
    result names the reason (AC4).
  - A second call for the same operator message → plain line, result "already pinned an answer" (AC5).
  - An empty `text` → an error, and nothing is sent.
- [x] Add `answerTo?: number` to `ReplyMeta` (`dispatch.ts:199`), `answer?: boolean` to `NeoToolOpts`
  (`:3341`), and `answers?: AnswersCfg` to `DispatchDeps`. Push the tool into `tools` only when
  `opts.answer && !consult && replyChat !== CUSTOMER_CHAT && replyChat !== REPLAY_CHAT && deps.answers?.pin`. Use
  `tool(ANSWER_TOOL, ANSWER_DESCRIPTION, { text }, handler, { alwaysLoad: true })`. The handler reads
  `opts.cause?.()` at call time.
- [x] Commit: `feat(answers): the answer tool for operator sessions (ADR-0127)`.

## S5 — wire the pipeline (owner E; needs S1-S4)

Files: `src/engine/pipeline.ts`, `tests/pipeline-answer.test.ts` (new).

- [x] Failing tests (in the style of `tests/trace-pipeline.test.ts`):
  - The company session's and an `/open` session's `neoMcpServers` opts carry `answer: true` (`pipeline.ts:594`,
    `:991`). A dispatch built by `dispatchDepsFrom` gets `answers` from `cfg.answers`.
  - A reply with `{ kind: "answer", answerTo: 5 }` through `recorded` writes a row with kind `answer`, calls
    `pins.recorded(5, rowId)`, and passes `answerTo` to the raw reply meta.
  - A recording fault still delivers the line.
- [x] Set `answer: true` at both call sites. Put `answers: deps.cfg.answers` in `dispatchDepsFrom`. In `recorded`,
  after `trace.outbound`, call `createAnswerPins(...).recorded(meta.answerTo, msgId)` inside the existing guard when
  `kind === "answer"`.
- [x] Run `tests/pipeline-answer.test.ts tests/trace-pipeline.test.ts tests/pipeline.test.ts`.
- [x] Commit: `feat(answers): operator sessions get the answer tool; answers are recorded (ADR-0127)`.

## S6 — Telegram pins (owner F; needs S1, S2)

Files: `src/frontends/telegram.ts`, `tests/telegram-answer-pin.test.ts` (new).

- [x] Failing tests (build the bot with a fake `api` that records `sendMessage`, `pinChatMessage` and
  `unpinChatMessage`):
  - A pipeline `reply` with `meta.answerTo` → `pinChatMessage(dm, firstId, { disable_notification: true })` (AC1).
  - A 9000-character answer → three sends, and only the first id is pinned (AC2).
  - A sink `reply` from the web mirror with `answerTo` → pinned in the DM (AC8).
  - A line without `answerTo` → no pin call (AC3).
  - `pinChatMessage` rejects → the message is still sent and a `telegram.answerPin` fault is logged (AC7).
  - Quiet hours hold the line → no pin (AC9).
- [x] In `send()` (`telegram.ts:416`), after `messageId` is known and when `ids.answerTo !== undefined`, call
  `faults.contain("telegram.answerPin", () => pins.posted(ids.answerTo, chatId, messageId, port))`. Build
  `port` over `bot.api` (`pin` passes `{ disable_notification: true }`). Pass `answerTo` from `ReplyMeta` into the
  ids at `telegram.ts:595`.
- [x] Commit: `feat(answers): pin an answer's first Telegram message (ADR-0127)`.

## S7 — console API and the web mirror (owner G; needs S1, S2)

Files: `src/engine/web-channel.ts`, `src/frontends/web.ts`, `tests/web-answers.test.ts` (new).

- [x] Failing tests: a web `reply` with `meta.answerTo` mirrors `{ kind: "reply", …, answerTo }` on the bus.
  `GET /api/answers` (session-gated like `/api/pin`) returns `[{ id, text, at, project }]`, newest first, from
  `pins.list()`. An unauthenticated call → 401, as for the other routes.
- [x] Pass `answerTo` into the mirror ids (`web-channel.ts:322`). Add `channel.answers()`. Add the route next to
  `/api/pin` (`web.ts:454`).
- [x] Commit: `feat(answers): console answers endpoint and mirror flag (ADR-0127)`.

## S8 — console strip (owner H; GATED until the other job commits `src/frontends/web/*`) — DEFERRED, follow-up

> Not built in todo #2011: on 13 Dec `git status` still showed the other job's uncommitted `src/frontends/web/*` and `tests/console-*` files, so the gate did not lift. `GET /api/answers` (S7) is ready for it.

Files: `src/frontends/web/app.ts`, `src/frontends/web/locales/en/console.json`,
`src/frontends/web/locales/ar/console.json`, `tests/console-answers.test.ts` (new).

- [ ] Before you start: `git status --short src/frontends/web tests/console-*` shows nothing uncommitted.
  Otherwise stop and report.
- [ ] Failing tests: the strip renders the `/api/answers` rows newest first. It is hidden when the list is empty.
  Both locales have every new key (`tests/console-i18n.test.ts` style). In `ar`, the time is in an LTR isolate.
- [ ] A "Pinned answers" strip above the chat feed: the first line of the answer, the project tag and the time
  (with the existing `time-format.ts`). A tap opens the thread. It refreshes when a mirrored line carries
  `answerTo`. Keys go under a `answers.*` namespace with AR and EN complete, and no literal strings.
- [ ] Commit: `feat(answers): pinned answers strip in the console (ADR-0127)`.

## Finish

- [x] `bunx tsc --noEmit` and every test file named above (S1-S7) are green. Review fixes: a0529bd, 2fdde04.
- [x] Final review by `planner` against the spec's AC1-AC10 (defects 1-5 fixed; the config import weight left as a follow-up). Report "built on dev, not live" (ADR-0054).
