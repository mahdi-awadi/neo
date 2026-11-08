---
approval: required
---
# Console card actions — build plan (ADR-0102, proposed)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to build this plan task by task. The lead plans, verifies and commits; each task is one
> brief for the `implementer` subagent (ADR-0083). Steps use checkbox (`- [ ]`) syntax. **Progress is ticked in this
> file.**

**Goal:** every button a Telegram card has works in the console with the same effect, through one engine action
path; the first answer wins, and the other surface's card shows the answer, where it came from and when.

**Architecture:** one deep engine module, `src/engine/card-actions.ts` (`apply(action, actor)`), over the engine
functions that exist today; an escalation desk in `src/engine/escalation.ts` that owns every waiting approval; one
conditional ledger write for decision answers, plus single-flight and card stamps for the other kinds; a `card` line on
the operator bus that both surfaces draw (Telegram edits its cards, the console gets SSE events); a CSRF token and an
admin check on every console state change; one console route for card actions.

**Tech stack:** Bun + TypeScript, `bun:sqlite`, `bun:test`, grammy, i18next (the console catalogues),
`playwright-core` with the local Chromium. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-07-console-card-actions.md` — every "§" below is a section of it and every
"AC" an item of its §14. **ADR:** `docs/adr/0102-every-card-button-runs-through-one-engine-action-path-and-the-first-answer-wins.md`.

## Before you start (the lead)

- The operator approves this plan (Approve & build) first.
- Build on `dev` in `/home/neo`. Other sessions' uncommitted work is in this tree. On 2026-11-07 these files that this
  plan edits were dirty with it (W7, ledger v22): `src/engine/ledger.ts`, `src/engine/ledger-migrations.ts`,
  `src/engine/dispatch.ts`, `src/engine/pipeline.ts`, `src/engine/attention-actions.ts`, `src/daemon.ts`,
  `src/config.ts`, `docs/CONFIG.md` and both `console.json` catalogues. Start a task only when `git status` shows its
  files clean or holding only this plan's changes. If another session's hunks are in them, stop and ask for that work
  to be committed first. Never `git stash`, reset, checkout or clean files you did not write; never commit another
  session's hunks.
- The ledger migration takes the next free version: the highest `version` in `MIGRATIONS` plus one, read in Task 1
  (v22 is W7's; W4's plan reserves v23 but takes it only if its code is in the file).

## Global constraints

- **One action path** (spec §0, §3): nothing under `src/frontends/**` and nothing in `src/engine/web-channel.ts` holds
  a rule. Frontends turn input into a `CardAction`, call `apply`, and draw the `ActionResult`. Telegram's input modes
  (next-message answers, multi-select ticks, Stop's confirm tap) stay in Telegram.
- **TDD:** write the task's failing tests first, run them and see them fail, then write the code. A task is done when
  its tests and `bunx tsc --noEmit` pass. The full `bun test` passes at the end of Tasks 4, 8 and 11.
- **Contained errors (ADR-0010):** `apply` never throws; a fault is the result `unavailable`.
- **Text:** every console string comes from `src/frontends/web/locales/{en,ar}/console.json` (the parity test checks
  both); Telegram's new lines come from the EN file; numbers, times, ids and commands are LTR isolates.
- **Security:** the checks of spec §7 have no switch. The action journal never holds a token, a reason, a command, a
  draft or an answer text.
- **Unchanged:** the customer fence, the governor, trust and approval patience (spec §10).
- **Config:** new values live in `config.json` under `cards` with defaults, documented in `docs/CONFIG.md`.
- **Commits:** one local commit per task, conventional message, no AI attribution. Nothing leaves this host
  (ADR-0081).
- **Plan wording:** step lines avoid the words the plan gate reads as operator-only steps.

## Review focus

1. A console tab left open across the upgrade sends no CSRF token: its actions are refused, and the operator must see
   "Your console session changed. Open the page again.", never a bare "failed". Test in Task 9.
2. A Telegram card edit that fails (the message was deleted, or is too old) must not fail the action or retry for
   ever: one fault report, and the card heals on its next tap. Test in Task 5.
3. A reason over 4096 characters with an Arabic project tag: the edited Telegram card keeps the answer line whole and
   stays within 4096 UTF-16 units. Test in Task 5.
4. An escalation from a dispatched run must carry the dispatch's project and session, not the focused session's
   (today's guess, `telegram.ts:560`). Test in Task 2.
5. A boot after a crash loop with hundreds of open escalation rows: `closeOrphans` closes them in one pass with one
   event. Test in Task 2.

## File map

| File | Change | Task |
|---|---|---|
| `src/engine/ledger.ts`, `src/engine/ledger-migrations.ts` | claim, answer surface, journal, card posts, migration | 1 |
| `src/engine/escalation.ts` | the escalation desk; `patientApproval` abort reasons | 2 |
| `src/engine/operator-bus.ts` | the `card` line, `CardChange`, `AnswerFact` | 2 |
| `src/engine/decision-settle.ts`, `src/engine/waiting-work.ts` | `isEscalationRow`; an escalation is the operator's | 2 |
| `src/engine/pipeline.ts`, `src/engine/dispatch.ts` | `askApproval` context; the company's tools claim | 2, 4 |
| `src/engine/card-actions.ts` (new) | the one action path | 3, 4, 5, 8 |
| `src/engine/card-text.ts` (new, leaf) | `ResultCode`, `resultText`, `answerLine` | 3, 5 |
| `src/engine/reply-routing.ts`, `src/engine/chats.ts` | `routeAnswer`; `WEB_CHAT` | 3 |
| `src/engine/plans.ts`, `src/engine/attention-actions.ts` | `by` on plan actions and captions; `attentionDepsFrom` | 4, 5 |
| `src/frontends/telegram.ts`, `src/frontends/telegram-tool-cards.ts` | callbacks to `apply`; poster; card edits; list rows | 2–6 |
| `src/config.ts` | `cards` block | 6 |
| `src/engine/web-session.ts`, `src/frontends/web.ts`, `src/frontends/web/index.html` | security checks; one route | 7, 8 |
| `src/engine/needs-you.ts`, `needs-you-detail.ts`, `project-view.ts` | escalation kind, stamps, live, who, linked escalation | 8 |
| `src/engine/governor.ts`, `src/engine/feed-line.ts` | publication reason builder and split | 8 |
| `src/engine/web-channel.ts` | desk; SSE `card`; per-kind methods removed; resumer | 2–5, 8 |
| `src/frontends/web/app.ts`, `src/frontends/web/card-ui.ts` (new), locales | the console | 7, 9 |
| `src/daemon.ts` | wiring, boot orphans, digest posts, daily prune | 2–6 |
| `tools/console-demo/demo.ts`, `tests/console-card-actions.e2e.test.ts` (new) | real-browser check | 11 |
| `CONTEXT.md`, `docs/CONFIG.md`, ADRs, `docs/HISTORY.md` | terms and references | 10 |

---

### Task 1: Ledger — the first answer, the answer surface, the action journal, card posts

Covers AC3.1, AC3.5, AC5.5 (record) and spec §5.1, §5.4, §11.

**Files:**
- Modify: `src/engine/ledger-migrations.ts` (one migration, `card actions`, at version N)
- Modify: `src/engine/ledger.ts`
- Test: `tests/ledger-card-actions.test.ts` (new)

**Interfaces — Produces:**
```ts
export type AnswerVia = "telegram" | "web" | "company" | "engine";
export interface AnswerBy { via: AnswerVia; operatorId?: number }
// DecisionRow gains: answeredVia?: AnswerVia; answeredBy?: number
claimDecision(id: string, answer: string, by: AnswerBy, opts?: { from?: Array<"open" | "expired">; at?: number }): { won: boolean; row?: DecisionRow };
resolveDecision(id: string, answer: string, at?: number, by?: AnswerBy): boolean;   // conditional; default by = { via: "engine" }
dismissDecision(id: string, by?: AnswerBy): boolean;                                 // conditional
onDecisionClosed(l: (e: { id: string; threadId?: number; status: DecisionRow["status"]; via?: AnswerVia }) => void): () => void;
export interface CardActionRow { id: number; subject: string; action: string; outcome: string; code: string; via: "telegram" | "web"; operatorId?: number; at: number }
recordCardAction(r: Omit<CardActionRow, "id">): number;
lastAppliedCardAction(subject: string): CardActionRow | undefined;
pruneCardActions(before: number): number;
export interface CardPostRow { chatId: number; messageId: number; row: number; subject: string; actions: string[]; kind: "attention_list" | "digest" | "inbox_view"; postedAt: number; settledAt?: number }
recordCardPosts(p: { chatId: number; messageId: number; kind: CardPostRow["kind"]; rows: Array<{ subject: string; actions: string[] }>; at: number }): void;
cardPostsFor(subject: string, limit: number): CardPostRow[];       // newest first
cardPostRows(chatId: number, messageId: number): CardPostRow[];    // row order
settleCardPost(chatId: number, messageId: number, subject: string, at: number): void;
pruneCardPosts(before: number): number;
openEscalationForSession(sessionId: string): DecisionRow | undefined;
```

- [x] **Step 1: Read `MIGRATIONS` in `src/engine/ledger-migrations.ts` and write N (the highest version plus one) into this step.**
- [x] **Step 2: Write the failing tests in `tests/ledger-card-actions.test.ts`.** The first in full:

```ts
test("claimDecision: the first answer wins; the loser sees the winner's answer, surface and time", () => {
  const l = openLedger(":memory:");
  const id = l.openDecision({ kind: "decision", question: "risky shell command: rm -rf build" });
  expect(l.claimDecision(id, "allow", { via: "telegram", operatorId: 7 }, { from: ["open"], at: 1_000 }).won).toBe(true);
  const lost = l.claimDecision(id, "deny", { via: "web", operatorId: 7 }, { from: ["open"], at: 1_001 });
  expect(lost.won).toBe(false);
  expect(lost.row).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram", answeredBy: 7, answeredAt: 1_000 });
});
```
  The others, by name and assertion:
  - "claimDecision from ['open'] leaves an expired row; from ['open','expired'] answers it" — `won` false, then true.
  - "resolveDecision and dismissDecision never overwrite a closed row" — both return `false` on an answered row; the
    first answer and its `answeredVia` stay; `supersedeDecision` and `expireDecision` write `answeredVia: "engine"`.
  - "onDecisionClosed fires once per close of an open or expired row, with status and via" — a claim, a resolve, a
    dismiss, a supersede, an expire then a claim of that expired row, and a second claim: exactly 6 events.
  - "lastAppliedCardAction is the newest applied row of a subject; busy, already and refused rows do not count".
  - "cardPostsFor is newest first and capped; cardPostRows keeps row order; settle marks one subject; prune drops old
    rows".
  - "openEscalationForSession finds the open row of that session that has no order".
  - "the migration adds the two columns and two tables once; a ledger one version older upgrades in place" — run
    `migrate` with `MIGRATIONS.filter((m) => m.version < N)`, then with the full list; run it a third time: no error.
- [x] **Step 3: Run `bun test tests/ledger-card-actions.test.ts`.** Expected: FAIL (`claimDecision is not a function`).
- [x] **Step 4: Write the migration** of spec §11 (two `ALTER TABLE decisions ADD COLUMN`, `card_actions`,
  `card_posts`, their indexes) and register `{ version: N, name: "card actions", up: cardActions }`.
- [x] **Step 5: Write the ledger methods.** `claimDecision` is one `UPDATE … WHERE id = ? AND status IN (…) RETURNING *`;
  a lost claim reads the row. `resolveDecision` and `dismissDecision` close only `open` or `expired` rows, take `by`,
  and return whether they closed one. `supersedeDecision`, `expireDecision` and the thread close write
  `answered_via = 'engine'`. `noteClosed` fires for every row that left `open` or `expired`, with
  `{ id, threadId, status, via }`. `mapDecisionRow` reads the two new columns.
- [x] **Step 6: Run** `bun test tests/ledger-card-actions.test.ts tests/decisions.test.ts tests/decision-settle.test.ts tests/decision-threads.test.ts tests/escalation-decision.test.ts tests/ledger-migrations.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 7: Commit** (`git add` the two source files and the test by path):
  `feat(ledger): the first answer wins — claimDecision, answer surface, action journal, card posts (ADR-0102)`.

---

### Task 2: The escalation desk — one home for every waiting approval

Covers AC2.2, AC3.1 (escalations), AC3.5, AC8.1 and spec §4. Moves Telegram's `pending` map (`telegram.ts:323`) and
the web channel's (`web-channel.ts:201-202`) into the engine.

**Files:**
- Modify: `src/engine/escalation.ts` — `createEscalationDesk` and its types; `patientApproval` aborts its prompt with
  the reason `"timeout"` or `"run_ended"`
- Modify: `src/engine/operator-bus.ts` — `AnswerFact`, `CardChange`, the `card` bus line
- Modify: `src/engine/decision-settle.ts` — `isEscalationRow`, used by `textAnswerRefusal`
- Modify: `src/engine/waiting-work.ts` — an escalation: owner `operator`, next `allow` (new `WaitingNext` value)
- Modify: `src/engine/pipeline.ts`, `src/engine/dispatch.ts` — `askApproval`'s fifth parameter `ctx`, filled by both
  `onEscalation` handlers and passed on by `recorded()`
- Modify: `src/frontends/telegram.ts` — `askApproval` calls `desk.ask`; the `pending` map, the `a:`/`d:` resolver and
  the "⏳ approval pending" mirror line go (an old `a:<token>` tap still answers "No longer pending"); new exported
  `escalationCardText` and `createEscalationPoster`; an `esc:a:<id>` or `esc:d:<id>` tap calls `desk.answer` (Task 3
  routes it through `apply`); `makeTelegramSink` handles the `card` line explicitly (nothing to draw until Task 5)
- Modify: `src/engine/web-channel.ts` — `askApproval` calls `desk.ask`; its `pending` map goes; `resolveApproval`
  calls `desk.answer` (removed in Task 8); its sink turns a `card` `opened` change into today's `escalation` event,
  keyed by the decision id, and stops replaying it on `answered` or `closed`
- Modify: `src/frontends/web.ts` — `WebAppDeps.desk`
- Modify: `src/daemon.ts` — build the desk once; give it to `startTelegram` and `WebAppDeps`; `closeOrphans` at boot,
  once both frontends have registered their sinks (so stored cards get edited)
- Test: `tests/escalation-desk.test.ts` (new); update `tests/escalation-decision.test.ts` (an ignored escalation now
  closes at the next boot), `tests/web-channel.test.ts` (escalation ids are decision ids), the Telegram approval tests

**Interfaces — Consumes:** Task 1 (`claimDecision`, `onDecisionClosed`, `AnswerBy`, `AnswerVia`). **Produces:**
```ts
// operator-bus.ts
export interface AnswerFact { subject: string; action: string; text?: string; via: AnswerVia; at: number }
export interface CardChange { subject: string; event: "opened" | "answered" | "closed" | "changed"; stamp?: string; answer?: AnswerFact; project?: string; reason?: string }
// BusLine gains | { kind: "card"; change: CardChange }
// escalation.ts: EscalationRequest, PendingEscalation, DeskAnswer, EscalationDesk, EscalationDeskDeps exactly as spec §4
export function createEscalationDesk(deps: EscalationDeskDeps): EscalationDesk;
// decision-settle.ts
export function isEscalationRow(d: Pick<DecisionRow, "id" | "kind" | "orderId" | "question">, ledger: Pick<Ledger, "decisionSettleFactsByIds">): boolean;
// pipeline.ts PipelineDeps and dispatch.ts DispatchDeps
askApproval: (chatId: number, reason: string, signal?: AbortSignal, cause?: Cause, ctx?: { project?: string; folder?: string; sessionId?: string }) => Promise<"allow" | "deny">;
// telegram.ts
export function escalationCardText(project: string | undefined, reason: string, tail?: string): string;
export function createEscalationPoster(api: Pick<Api, "sendMessage">, target: () => number | undefined): NonNullable<EscalationDeskDeps["post"]>;
```
The daemon builds the desk with `post: createEscalationPoster(operatorApi, () => cfg.decisionsChatId ?? admin.adminId())`,
`consoleLive: () => webBound` (set in `startWeb`'s `onBound`), and
`announce: (change) => bus.mirror("engine", { kind: "card", change })`.

- [x] **Step 1: Write the failing tests in `tests/escalation-desk.test.ts`** (a real in-memory ledger, a fake `post`, a
  `consoleLive` flag, an `announce` collector). The race in full:

```ts
test("two answers in one tick: the waiting call resolves once, with the first verdict", async () => {
  const f = deskFixture();
  const verdict = f.desk.ask({ chatId: 42, reason: "risky shell command: gh run rerun 1", project: "waselni", sessionId: "s1" });
  const id = f.openIds()[0]!;
  const a = f.desk.answer(id, "allow", { via: "telegram", operatorId: 42 });
  const b = f.desk.answer(id, "deny", { via: "web", operatorId: 42 });
  expect([a.outcome, b.outcome]).toEqual(["applied", "already"]);
  expect(await verdict).toBe("allow");
  expect(f.ledger.decisionById(id)).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram" });
});
```
  The others, by name and assertion:
  - "ask opens one row with project, folder, session and thread, posts one card, stores its message and announces
    opened" — the row's `decisionMessageId` is the fake post's id; one `opened` change with the reason.
  - "a patience timeout denies by the engine" — `patientApproval` with `approvalTimeoutMs: 5`: the verdict is `deny`;
    the row's answer starts with `deny` and names the timeout; `answeredVia` is `engine`.
  - "the run's abort ends the ask with deny and says nothing" — the row says the run stopped; no reminder line.
  - "a row closed elsewhere releases the waiting call with deny" — `closeThread` on the row's thread.
  - "the Telegram post fails: denied at once when the console is not bound; still waiting when it is" — and one
    `escalation_post_failed` event either way.
  - "an answer on a row with no waiting call supersedes it" — `notWaiting`; the row is `superseded`.
  - "closeOrphans supersedes 500 open escalation rows made before boot in one pass and one event; a worker question, a
    plan card, an engine decision and an alert stay open" (Review focus 5).
  - "a dispatched run's escalation carries the dispatch's project, folder and session" (Review focus 4) — drive
    `dispatch.ts`'s `onEscalation` with a fake `askApproval` that records its `ctx`, with a different session focused.
  - "waitingWork gives an escalation to the operator with next 'allow', never to the sweep".
  - Telegram: "createEscalationPoster posts esc:a:<id> and esc:d:<id>, the #project tag, and a text cut to 4096 with
    the console note".
  - Telegram: "an esc:a:<id> tap answers through the desk and drops the buttons; an old a:<token> says No longer
    pending".
  - Web channel: "an escalation from a console session is answered by a Telegram tap, and the console stops replaying
    it".
- [x] **Step 2: Run `bun test tests/escalation-desk.test.ts`.** Expected: FAIL (`createEscalationDesk` is missing).
- [x] **Step 3: Write `createEscalationDesk`** as spec §4 says: a synchronous `answer` that takes the waiting entry
  out of its map before it claims (its own claim fires the close hook); an `onDecisionClosed` listener that releases a
  waiting call when its row closes elsewhere; `closeOrphans(at)` over rows created before `at` that `isEscalationRow`
  matches, with one `escalations_orphaned` event.
- [x] **Step 4: Give `patientApproval`'s prompt abort a reason** (`"timeout"`, `"run_ended"`) and map it to the row's
  answer text in the desk.
- [x] **Step 5: Pass `ctx` through** `pipeline.ts` (`project`, `order.folder`, `registryId`), `dispatch.ts` (`name`,
  `folder`, `session.id`) and `recorded()`.
- [x] **Step 6: Switch both frontends' `askApproval` to the desk;** delete both waiting maps and the "⏳ approval
  pending" mirror lines; add the poster and the `esc:` callback; handle the `card` line in both sinks.
- [x] **Step 7: Build the desk in `src/daemon.ts`** and call `closeOrphans(bootAt)` once both frontends have
  registered their sinks.
- [x] **Step 8: Run** `bun test tests/escalation-desk.test.ts tests/escalation-decision.test.ts tests/approval-patience.test.ts tests/approval-resilience.test.ts tests/web-channel.test.ts tests/telegram-sink.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 9: Commit:** `feat(escalation): one escalation desk for Telegram and the console (ADR-0102)`.

---

### Task 3: The one action path — core, escalations and decisions

Covers AC1.2 (part), AC2.3, AC3.1, AC3.2, AC3.4, AC3.6 and spec §3.1–§3.6 (escalation, decision).

**Files:**
- Create: `src/engine/card-actions.ts`
- Create: `src/engine/card-text.ts` (a leaf: no imports but types) — `ResultCode`, `resultText`
- Modify: `src/engine/reply-routing.ts` — `routeAnswer` (today's `answerDecision` without its ledger write);
  `answerDecision` is deleted
- Modify: `src/engine/chats.ts` — `export const WEB_CHAT = 0;`
- Modify: `src/frontends/telegram.ts` — the `esc:` taps, the decision taps (an option, Submit, the "Other" next
  message) and a reply to a decision card call `cards.apply` with `{ surface: "telegram", operatorId: ctx.from.id,
  chatId, channelMsgId }`; the toast is `resultText` over the EN catalogue (≤ 200 characters; a longer detail is also
  posted as a line); `answerAndResume` goes; the Telegram resumer is registered
- Modify: `src/engine/web-channel.ts` — `resolveApproval` and `answerDecision` call `cards.apply` (removed in Task
  8); the console resumer is registered
- Modify: `src/frontends/web.ts` — `WEB_CHAT_ID` becomes `WEB_CHAT`; `WebAppDeps.cards`
- Modify: `src/daemon.ts` — `createCardActions` once, given to both frontends
- Test: `tests/card-actions.test.ts` (new); update `tests/decision-answer.test.ts`, `tests/web-channel.test.ts` and
  the Telegram decision tests

**Interfaces — Consumes:** Task 1, Task 2 (`EscalationDesk`, `CardChange`). **Produces:** spec §3.1 exactly, plus:
```ts
export function createCardActions(deps: CardActionsDeps): CardActions;
export interface CardActionsDeps {
  ledger: Ledger; registry: Registry; desk: EscalationDesk; bus?: Pick<OperatorBus, "mirror">;
  plans: () => PlanDeps; attention: () => AttentionActionDeps; tools: () => ToolControlDeps; inbox?: CardInboxDeps;
  answers: { worker: Provider; todo?: TodoQueue; engine?: EngineDecisionDeps }; trace?: Trace; now?: () => number;
}
export interface CardInboxDeps {
  store: Inbox; gateway?: { url: string; secret: string }; ingress: () => IngressDeps; patience: ApprovalPatience;
  say: (text: string, priority?: Priority) => void; operatorChat: () => number | undefined; fetch?: typeof fetch;
}
export function subjectOf(a: CardAction): string;    // "dec:<id>" | "plan:<id>" | "att:<id>" | "tool:<toolUseId>" | "inbox:<id>"
// card-text.ts
export type ResultCode = "allowed" | "denied" | "answered" | "resuming" | "acknowledged" | "done" | "drafting" | "sendAsked"
  | "already" | "busy" | "changed" | "gone" | "notWaiting" | "useAllowDeny" | "usePlanButtons" | "ackOnly" | "refused" | "unavailable" | "invalid";
export function resultText(r: { code: ResultCode; params?: Record<string, string | number>; detail?: string }, t: (key: string, p?: Record<string, string | number>) => string): string;
// reply-routing.ts
export function routeAnswer(deps: FolderDeliveryDeps & { parked?: (dec: Pick<DecisionRow, "id" | "question">, answer: string) => boolean; engine?: (dec: Pick<DecisionRow, "id" | "orderId" | "spec">, answer: string) => boolean }, dec: Pick<DecisionRow, "id" | "folder" | "question" | "chatId"> & Partial<Pick<DecisionRow, "orderId" | "spec">>, answer: string, chatId: number): { brief: string; homeChat: number } | undefined;
```
Until Task 4, the plan, attention, tool and inbox kinds answer `unavailable`.

- [x] **Step 1: Write the failing tests in `tests/card-actions.test.ts`.** The decision race in full:

```ts
test("decision race: one resume; the loser is already with the winner's answer, surface and time", async () => {
  const f = cardsFixture(); // real ledger and registry; fake resumers that count their runs
  const id = f.ledger.openDecision({ kind: "decision", question: "Which provider?", options: ["Qi", "ZainCash"], folder: f.folder, orderId: "o1", chatId: 42 });
  const [a, b] = await Promise.all([
    f.cards.apply({ kind: "decision", id, answer: { option: 0 } }, f.telegram),
    f.cards.apply({ kind: "decision", id, answer: { option: 1 } }, f.web),
  ]);
  expect([a.outcome, b.outcome].sort()).toEqual(["already", "applied"]);
  const [won, lost] = a.outcome === "applied" ? [a, b] : [b, a];
  expect(lost.answer).toMatchObject({ text: won.answer!.text, via: won.answer!.via });
  await f.idle();
  expect(f.resumes).toHaveLength(1);
});
```
  The others, by name and assertion:
  - "escalation: Allow from the console releases the waiting call; one journal row with via web and the operator id".
  - "escalation race through apply: a telegram allow and a web deny give one applied and one already; the call
    resolves once".
  - "decision: an option, picks, a text and an acknowledge each answer through one path" — four rows, four states.
  - "decision: a text on an escalation is useAllowDeny and the row stays open" (AC3.6).
  - "decision: the resume runs on the resumer that owns the home chat, detached; with no owner, on the other one".
  - "parity: twin decisions answered by a telegram actor and a web actor give the same outcome, code and row, except
    answered_via" (AC1.2).
  - "busy: a second action on a plan, attention, tool or inbox subject while the first runs is busy at once, naming
    the surface; a decision or escalation subject takes no slot, so its loser is always already".
  - "a throw inside a handler is unavailable and reported once; apply never throws".
  - "an unknown id is gone; a text over TELEGRAM_MAX is invalid; picks that miss a question are invalid".
  - "every call writes one journal row, and the journal never holds the answer text".
  - "resultText renders each code from the EN catalogue with its params and the detail".
  - Telegram: "a decision tap, a Submit, an Other answer and a reply to the card each call apply once with a telegram
    actor"; "a reply to an approval card answers use Allow or Deny and leaves it open".
- [x] **Step 2: Run `bun test tests/card-actions.test.ts`.** Expected: FAIL (the module does not exist).
- [x] **Step 3: Write the core of `card-actions.ts`:** field checks, the single-flight map (plan, attention, tool and
  inbox subjects only), the journal row, the result, contained faults (spec §3.3).
- [x] **Step 4: Write the escalation and decision handlers** (spec §3.4), `routeAnswer`, the resumers (§3.6), and
  `card-text.ts`'s `resultText`.
- [x] **Step 5: Switch Telegram's escalation and decision taps, its Other answer and its reply-to-card path to
  `apply`;** delete `answerAndResume`; register the resumer `{ surface: "telegram", owns: (c) => c !== WEB_CHAT, run }`.
- [x] **Step 6: Make the web channel's `resolveApproval` and `answerDecision` thin calls to `apply`;** register
  `{ surface: "web", owns: (c) => c === WEB_CHAT, run }`.
- [x] **Step 7: Build `createCardActions` in `src/daemon.ts`** and give it to both frontends.
- [x] **Step 8: Run** `bun test tests/card-actions.test.ts tests/decision-answer.test.ts tests/web-channel.test.ts tests/engine-decisions.test.ts tests/raise-decision.test.ts` plus the Telegram decision tests, and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 9: Commit:** `feat(cards): one action path for escalations and decisions (ADR-0102)`.

---

### Task 4: Plans, attention items, tool calls and inbox items on the one path

Covers AC1.2, AC2.4–AC2.7, AC3.3, AC3.7, AC6.1, AC6.3 and spec §3.4 (plan, attention, tool, inbox), §10.

**Files:**
- Modify: `src/engine/card-actions.ts` — the plan, attention, tool and inbox handlers; `planStamp`, `attentionStamp`,
  `inboxStamp`
- Modify: `src/engine/plans.ts` — `applyPlanAction(deps, planId, action, version?, opts: { canResume?: boolean; by?: AnswerBy })`;
  `answerCard` closes the review decision with `by`; `PlanCard` gains `state: PlanState`
- Modify: `src/engine/attention-actions.ts` — `attentionDepsFrom`, the one builder
- Modify: `src/engine/dispatch.ts` — the company's `decision` tool claims with `{ via: "company" }` and says where the
  first answer came from when it loses; its `plan` tool passes `by: { via: "company" }`
- Modify: `src/frontends/telegram.ts` — plan taps (Changes: the next message becomes
  `apply({ kind: "plan", action: "changes", text })`), `att:` taps and the inbox draft, edit and send taps call
  `apply`; keyboards carry stamps; `sendingInbox`, the attention deps builder and the inline plan resume go
- Modify: `src/frontends/telegram-tool-cards.ts` — `ToolCardTapDeps.control` returns `ActionResult`; a `refused`
  result keeps the card, any other retires it
- Modify: `src/engine/web-channel.ts` — `planAction`, `attentionAction` and `toolControl` call `apply` (removed in
  Task 8)
- Modify: `src/frontends/web.ts` — `/api/inbox/draft`, `/api/inbox/send` and `DELETE /api/inbox/:id` call `apply`
  (removed in Task 8)
- Modify: `src/daemon.ts` — the daily digest's rows carry stamps; `cards` gets `plans`, `attention`, `tools`, `inbox`
- Test: `tests/card-actions.test.ts`, `tests/card-actions-fence.test.ts` (new); update `tests/telegram-plans.test.ts`
  (the callbacks now end in the state), `tests/telegram-attention.test.ts`, `tests/telegram-tool-card-tap.test.ts`,
  `tests/inbox-actions.test.ts`, `tests/settle-decisions-tool.test.ts`

**Interfaces — Consumes:** Task 3. **Produces:**
```ts
export function planStamp(p: Pick<PlanRow, "status" | "gate">): string;                    // planState(p)
export function attentionStamp(r: Pick<AttentionRow, "resolvedAt" | "snoozedUntil" | "todoId">, lastAppliedId: number, now: number): string;
export function inboxStamp(i: Pick<InboxItem, "draftVersion">): string;
export function attentionDepsFrom(e: { ledger: Ledger; registry?: Registry; todo?: TodoQueue; trace?: Trace; cfg: Pick<NeoConfig, "attention" | "verify" | "engineTimeouts">; pr?: PrWiring }): AttentionActionDeps;
// telegram.ts
export function planKeyboard(planId: number, version: number, actions: PlanAction[], state?: PlanState): InlineKeyboard;   // plan:<id>:<v>:<a>:<state>
export function attentionKeyboard(items: Array<{ id: number; actions?: AttentionAction[]; stamp?: string }>, snoozeHours: number): InlineKeyboard;  // att:<id>:<a>:<stamp>
// inbox item buttons: inbox-draft|edit|send:<id>:<draftVersion>
```

- [x] **Step 1: Write the failing tests**, by name and assertion:
  - plan: "Approve & build in the console resumes the held worker once; a Telegram Drop with stamp 'awaiting' is
    already, naming Approve & build and the console" (AC3.3).
  - plan: "Changes with a text answers the review decision and resumes the writer; Approve & build on that card is then
    already, with the change request".
  - plan: "a text reply to a plan card's decision runs that plan's Changes".
  - plan: "Stop and Done work from both surfaces; a card of an older version is changed and names the newest".
  - plan: "the offers Run anyway and Run after it pass through".
  - attention: "the one deps builder: an item answers the same from both surfaces, the worktree timeout included".
  - attention: "a stale stamp is already with the earlier action; a missing stamp skips the check".
  - attention: "acceptance accept and reject, a dependency choice, watch and resume run through apply; the remove's
    second press works from the other surface".
  - tool: "stop from either surface goes through controlTool and names the surface; an ended call is gone; a refused
    stop keeps the Telegram card; a Codex call has no Background".
  - inbox: "Send asks one Allow/Deny card; nothing is sent before Allow; Deny sends nothing" — a fake gateway `fetch`
    counts its calls.
  - inbox: "Send with edited text sets the draft first and sends only that version; an edit made while it waits
    makes it stale".
  - inbox: "no gateway is unavailable before any card; a second Send while one waits is busy".
  - inbox: "drafting runs the tainted brief with zero tools and announces the item when it ends".
  - company: "the decision tool loses to a card answered first: it names where, and nothing resumes" (AC3.7).
  - fence: "a customer-sourced escalation never reaches the desk: no row, no card, no announcement" (AC6.1).
  - fence: "the escalation action takes only allow or deny for one id" (AC6.3).
  - Telegram: "callback data stays within 64 bytes for the longest plan, attention and inbox buttons".
- [x] **Step 2: Run the new tests.** Expected: FAIL.
- [x] **Step 3: Write the four handlers and the stamp helpers** (spec §3.2, §3.4).
- [x] **Step 4: Thread `by` through `plans.ts`;** add `PlanCard.state`; write `attentionDepsFrom`.
- [x] **Step 5: Switch the company's `decision` and `plan` tools** to the claim and `by`.
- [x] **Step 6: Switch Telegram's plan, attention, tool and inbox taps to `apply`;** stamps in the keyboards; delete
  `sendingInbox`, the attention deps builder and the inline plan resume.
- [x] **Step 7: Make the web channel's plan, attention and tool methods and the three inbox routes thin calls to
  `apply`.**
- [x] **Step 8: Run the full `bun test` and `bunx tsc --noEmit`.** Expected: PASS.
- [x] **Step 9: Commit:** `feat(cards): plans, attention items, tool calls and inbox items on the one path (ADR-0102)`.

---

### Task 5: Live card updates on both surfaces

Covers AC4.1, AC4.2 (engine side), AC4.4 and spec §6.1–§6.3.

**Files:**
- Modify: `src/engine/card-actions.ts` — announce a `card` change after an applied non-decision action; subscribe to
  `ledger.onDecisionClosed` and announce every decision close with the row's answer, surface and time
- Modify: `src/engine/card-text.ts` — `answerLine`
- Modify: `src/engine/plans.ts` — `refreshCard(deps, row, by?)`: the caption's state line names the surface
- Modify: `src/frontends/telegram.ts` — the sink's `card` handler: for `dec:<id>` answered or closed, one
  `editMessageText` of the stored message (the card text rebuilt, the answer line kept whole, no buttons); a plan
  card's decision is skipped; the multi-select state of a closed decision is dropped; a pending "type your answer"
  for a closed decision answers that the text was not sent anywhere; `fitCardText` and `decisionCard` take a `tail`
- Modify: `src/engine/web-channel.ts` — the sink emits `{ type: "card", change }` (a new `WebEvent`) and keeps the
  escalation replay of spec §6.3
- Modify: both `console.json` catalogues — `card.tg.*`, `card.surface.*` (EN and AR)
- Test: `tests/card-live.test.ts` (new); update `tests/telegram-card-length.test.ts`, `tests/web-channel.test.ts`,
  `tests/telegram-sink.test.ts`

**Interfaces — Consumes:** Tasks 2–4. **Produces:**
```ts
// card-text.ts
export function answerLine(fact: AnswerFact, t: (key: string, p?: Record<string, string | number>) => string, o: { now: number; style: "telegram" | "console"; isolate?: (s: string, ltr: boolean) => string }): string;
// telegram.ts
export function fitCardText(head: string, body: string, opts?: { max?: number; tail?: string }): string;
// web-channel.ts: WebEvent gains | { type: "card"; change: CardChange }
```

- [x] **Step 1: Write the failing tests in `tests/card-live.test.ts`**, by name and assertion:
  - "a card change reaches every sink, and no sink draws it as a plain line".
  - "an escalation answered in the console edits its Telegram card once: no buttons, 'Allowed — on the console ·
    HH:MM UTC'" (AC4.1) — a fake Api records one `editMessageText` with an empty keyboard.
  - "a decision closed by the sweep edits its card with the reason; a plan card's decision is never text-edited".
  - "a 5000-character reason with an Arabic project tag: the edited card is at most 4096 UTF-16 units and ends with
    the whole answer line" (Review focus 3).
  - "an edit that fails with 'message to edit not found' is reported once, and the action still succeeds" (Review
    focus 2).
  - "a multi-select in progress is dropped when its decision closes elsewhere; Submit then answers already".
  - "after a console answer, a pending 'type your answer' message is not sent anywhere and the reply says so".
  - "the plan card caption says 'Dropped on the console'" (AC4.4).
  - "the web channel emits one card event per change, and an answered escalation is not replayed after a reconnect
    with Last-Event-ID".
  - "answerLine: the Telegram style gives HH:MM UTC; the console style gives the age; isolate wraps the values".
- [x] **Step 2: Run `bun test tests/card-live.test.ts`.** Expected: FAIL.
- [x] **Step 3: Write the announcements** in `card-actions.ts` and `answerLine` in `card-text.ts`.
- [x] **Step 4: Write the Telegram sink's `card` handler**, `fitCardText`'s `tail` and `decisionCard`'s `tail`; edits
  go through the flood gate; "message is not modified" counts as done; any other failure is one
  `faults.report("telegram.cardEdit", …)`.
- [x] **Step 5: Name the surface in the plan card caption** (`refreshCard`'s `by`, text from `card.tg.*`).
- [x] **Step 6: Emit the SSE `card` event** in the web channel and keep the replay rule.
- [x] **Step 7: Add the `card.tg.*` and `card.surface.*` keys** in EN and AR.
- [x] **Step 8: Run** `bun test tests/card-live.test.ts tests/telegram-card-length.test.ts tests/web-channel.test.ts tests/telegram-sink.test.ts tests/telegram-plans.test.ts tests/console-i18n.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 9: Commit:** `feat(cards): the other surface's card shows the answer and who gave it (ADR-0102)`.

---

### Task 6: Telegram list rows follow the answer

Covers AC4.3 and spec §6.2 (list rows), §12.

**Files:**
- Modify: `src/config.ts` — `cards: CardsCfg`
- Modify: `src/frontends/telegram.ts` — `sendCommand`'s attention branch and every inbox item view record
  `card_posts`; the sink redraws the newest `cards.postsPerSubject` messages of an `att:` or `inbox:` subject: a
  closed subject's row goes, a changed one gets its new stamp, an inbox view gets its new text and buttons
- Modify: `src/daemon.ts` — `sendDigest` records its rows; the heartbeat prunes the journal and the posts at most once
  a day (meta key `cards:pruned`)
- Test: `tests/telegram-card-rows.test.ts` (new), `tests/cards-cfg.test.ts` (new)

**Interfaces — Consumes:** Task 1 (posts), Task 5 (the sink). **Produces:**
```ts
export interface CardsCfg { journalKeepDays: number; postsKeepDays: number; postsPerSubject: number }
export const DEFAULT_CARDS_CFG: CardsCfg = { journalKeepDays: 90, postsKeepDays: 7, postsPerSubject: 5 };
export function readCardsCfg(raw: unknown): CardsCfg;
```

- [x] **Step 1: Write the failing tests**, by name and assertion:
  - "/attention records one card_posts row per item row, in order".
  - "an item snoozed in the console drops its row from each recorded message; the other rows keep their buttons".
  - "→ todo in the console redraws that row with its new stamp".
  - "only the newest postsPerSubject messages are edited".
  - "the digest's rows follow too".
  - "an inbox view follows an edit made in the console: new text and buttons".
  - "readCardsCfg: the defaults; a bad field keeps its default".
  - "the journal and the posts are pruned once a day by their keep days".
- [x] **Step 2: Run the new tests.** Expected: FAIL.
- [x] **Step 3: Write `readCardsCfg`** and add `cards` to the config load.
- [x] **Step 4: Record the posts** in `sendCommand`, the inbox views and `sendDigest`.
- [x] **Step 5: Redraw the rows** in the sink (a message's keyboard is rebuilt from its unsettled rows, each with
  `attentionActions(current row)` filtered by the posted actions and its current stamp).
- [x] **Step 6: Prune once a day** on the heartbeat.
- [x] **Step 7: Run** the two new test files, `tests/telegram-attention.test.ts`, `tests/attention-digest.test.ts`, `tests/config.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 8: Commit:** `feat(cards): Telegram list rows follow the answer (ADR-0102)`.

---

### Task 7: Web security on every state change

Covers AC5.1–AC5.5 and spec §7 (points 1–5).

**Files:**
- Modify: `src/engine/web-session.ts` — `csrf`, `csrfOk`
- Modify: `src/frontends/web.ts` — after the session check, `admin.isAdmin` on every session route; for every request
  that is not GET or HEAD: `Sec-Fetch-Site`, the token, the body type; one `web_action_refused` event per refusal;
  `consolePage({ csrf })`
- Modify: `src/frontends/web/index.html` — `<meta name="neo-csrf" content="%CSRF%">`
- Modify: `src/frontends/web/app.ts` — `post()` and the upload XHR send `x-neo-csrf`, read once from the meta tag
- Test: `tests/web-csrf.test.ts` (new); `tests/web.test.ts` and `tests/web-channel.test.ts` send the token through one
  helper, `consoleHeaders(cookie, token)`

**Interfaces — Produces:**
```ts
// SessionStore gains:
csrf(token: string): string;                              // HMAC-SHA256(secret, "csrf:" + token), hex
csrfOk(token: string, header: string | null): boolean;    // constant-time compare
```

- [x] **Step 1: Write the failing tests in `tests/web-csrf.test.ts`.** The route table in full:

```ts
const NON_GET: Array<[string, string, unknown]> = [
  ["POST", "/msg", { text: "hi" }], ["POST", "/api/pin", { ref: "att:1", state: "pinned" }], ["POST", "/select", { id: "x" }],
  ["POST", "/kill", { id: "x" }], ["POST", "/api/sdk", { provider: "claude" }], ["POST", "/api/open", { folder: "/tmp/x", task: "t" }],
  ["POST", "/api/loop", { name: "x" }], ["POST", "/api/loop/create", {}], ["POST", "/api/loop/update", { name: "x" }],
  ["POST", "/api/loop/delete", { name: "x" }], ["POST", "/api/loop/enable", { name: "x", on: true }],
  ["POST", "/api/loop/observe", { name: "x", on: true }], ["POST", "/api/todo", { action: "cancel", id: 1 }],
  ["POST", "/api/thread/close", { id: 1 }], ["POST", "/api/history/remember", { text: "x" }],
  ["POST", "/api/history/forget", { ref: "h1", reason: "r" }], ["POST", "/upload/discard", { token: "t" }],
  // and every card route that exists now (the per-kind routes; Task 8 swaps them for /api/card-action)
];
test.each(NON_GET)("%s %s without the CSRF header is 403 csrf and changes nothing", async (method, path, body) => {
  const a = webFixture();
  const cookie = await a.login();
  const before = a.snapshot();
  const r = await a.fetch(new Request(`http://neo.test${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect(r.status).toBe(403);
  expect(await r.json()).toMatchObject({ ok: false, error: "csrf" });
  expect(a.snapshot()).toEqual(before);
});
```
  The others, by name and assertion:
  - "a token from another session is 403 csrf".
  - "Sec-Fetch-Site same-site or cross-site is 403 cross_site, even with the token" (AC5.3).
  - "a text/plain body on a JSON route is 415 content_type; /upload takes multipart with the token" (AC5.4).
  - "a session for a non-admin id is 403 on GET and on POST; no session is 401" (AC5.2).
  - "the console page carries the token of its session; a new login gives a new token".
  - "GET routes and /stream need no token; /agent/ingress and /inbox keep their bearer checks and ignore cookies".
  - "one web_action_refused event per refusal, without the token or the body" (AC5.5).
- [x] **Step 2: Run `bun test tests/web-csrf.test.ts`.** Expected: FAIL.
- [x] **Step 3: Write `csrf` and `csrfOk`.**
- [x] **Step 4: Write the checks in `web.ts`** in the order of spec §7, and the page slot.
- [x] **Step 5: Send the header from the console's `post()` and its upload.**
- [x] **Step 6: Move the existing web tests to `consoleHeaders`.**
- [x] **Step 7: Run** `bun test tests/web-csrf.test.ts tests/web.test.ts tests/web-channel.test.ts tests/web-session.test.ts tests/console-pins-mobile.e2e.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 8: Commit:** `feat(web): an admin session and a CSRF token on every console state change (ADR-0102)`.

---

### Task 8: One console route for card actions; the views carry what the buttons need

Covers AC1.1, AC2.8, AC8.2 and spec §7 (one route), §8.6.

**Files:**
- Modify: `src/engine/card-actions.ts` — `parseCardAction`
- Modify: `src/frontends/web.ts` — `POST /api/card-action`; remove `/approve`, `/api/decision/answer`, `/api/plan`,
  `/api/attention`, `/api/tool/stop`, `/api/tool/background`, `/api/inbox/draft`, `/api/inbox/send`,
  `DELETE /api/inbox/:id`
- Modify: `src/engine/web-channel.ts` — remove `resolveApproval`, `planAction`, `attentionAction`, `answerDecision`,
  `toolControl`; `item()`, `project()` and the `attention` event carry the new fields
- Modify: `src/engine/needs-you.ts` — kind `escalation`, action `open`; `stamp` on plan and attention items
- Modify: `src/engine/needs-you-detail.ts` — `DecisionView.live`, `.html`, `.answeredVia`, `.answeredAt`;
  `PlanCardView.stamp`; the attention view's `stamp`; an `approval_stuck` item links the open escalation of its session
- Modify: `src/engine/project-view.ts` — attention items carry `stamp`
- Modify: `src/engine/governor.ts` — `publicationReason` (the builder `:452` uses) and `splitPublicationReason`
- Modify: `src/engine/feed-line.ts` — `reasonHtml` shows a publication command as a bash block
- Test: `tests/web-card-action.test.ts` (new); the static test in `tests/card-actions-fence.test.ts`; update
  `tests/web.test.ts`, `tests/web-csrf.test.ts` (its table gets `/api/card-action`), the needs-you tests

**Interfaces — Produces:**
```ts
export function parseCardAction(body: unknown): CardAction | { error: string };
export function publicationReason(action: PublicationAction, command: string): string;
export function splitPublicationReason(reason: string): { sentence: string; command: string } | undefined;
// NeedsYouKind gains "escalation"; NeedsYouItem gains stamp?: string
// DecisionView gains live?: boolean; html?: string; answeredVia?: AnswerVia; answeredAt?: number
```

- [x] **Step 1: Write the failing tests**, by name and assertion:
  - "POST /api/card-action maps each kind to apply with the web actor and the session user" — a fake `cards` records
    its calls.
  - "a malformed body is 400 invalid and names the field; an unknown kind is 400".
  - "the per-kind routes are gone (404)".
  - "item: a waiting escalation is live with its reason html; one left by a boot is not live; a closed one names who
    answered and when" (AC2.8, AC8.2).
  - "needs-you: an escalation is kind escalation with action open; plan and attention items carry their stamp".
  - "approval_stuck opens with the open escalation of its session linked; of two escalations, the open one".
  - "reasonHtml shows the command of a reason built by publicationReason as a bash block".
  - "static: no file under src/frontends and not web-channel.ts imports resolveEscalationDecision, applyPlanAction,
    applyAttentionAction, controlTool, sendInboxReply, draftInboxReply or claimDecision, or keeps a Map of resolvers"
    (AC1.1).
- [x] **Step 2: Run the new tests.** Expected: FAIL.
- [x] **Step 3: Write `parseCardAction`** (spec §3.1 shapes; the bounds of spec §3.3 step 1).
- [x] **Step 4: Add the route; remove the per-kind routes and the web channel's per-kind methods.**
- [x] **Step 5: Add the view fields** in `needs-you.ts`, `needs-you-detail.ts`, `project-view.ts` and the web
  channel.
- [x] **Step 6: Write `publicationReason` and `splitPublicationReason`;** `governor.ts` builds its reason with the
  first; `reasonHtml` uses the second.
- [x] **Step 7: Run the full `bun test` and `bunx tsc --noEmit`.** Expected: PASS.
- [x] **Step 8: Commit:** `feat(web): one console route for card actions; views carry stamps and who answered (ADR-0102)`.

---

### Task 9: The console — every card's buttons, live, in Arabic and English

Covers AC2.1, AC2.3–AC2.8 (UI), AC4.2, AC7.1–AC7.3 and spec §8.

**Files:**
- Create: `src/frontends/web/card-ui.ts` — `requestFailure(status, body)` (a 403 `csrf` → `card.session.changed`
  with an "Open the page again" button; a 401 → `card.session.signIn`), and the small DOM helpers the blocks share
- Modify: `src/frontends/web/app.ts` — `cardAct(action, btn)`; the escalation block (the sentence, the command block,
  Allow, Deny, the hint, the not-waiting line); the plan block's full actions (Changes opens a compose box and "Send
  changes"; Stop with confirm; Done; the offers); attention buttons with `data-subject` and `data-stamp`; the feed
  escalation card, "Running now" and the inbox through `cardAct` (Send asks Allow/Deny, and its `confirm()` goes);
  the SSE `card` handler of spec §6.3; the who line through `answerLine`; focus on Close when a sheet opens
- Modify: both `console.json` catalogues — the `card` namespace of spec §8.4, `pins.kind.escalation`,
  `waiting.next.allow`; remove `item.approvalHint` and `inbox.confirmSend`
- Modify: `src/frontends/web/index.html` — styles for the who line and the sticky Allow/Deny bar, only if today's
  classes do not cover them
- Test: `tests/console-card-ui.test.ts` (new); one test in `tests/console-i18n.test.ts` for the new families

**Interfaces — Consumes:** Task 3 (`resultText`), Task 5 (`answerLine`, the SSE `card` event), Task 8 (the route and
the view fields).

- [x] **Step 1: Write the failing tests**, by name and assertion:
  - "resultText renders every ResultCode in EN and in AR with its params, then the detail as text".
  - "answerLine in the console style: 'Allowed on Telegram · 2 min ago' and the Arabic line; the age and ids come back
    as LTR isolates".
  - "requestFailure: a 403 csrf is the session-changed message with its button; a 401 is sign in again" (Review
    focus 1).
  - "catalogue: every ResultCode has an EN and an AR text; card.surface has every AnswerVia; pins.kind has
    escalation".
  - The existing "no literal user-facing strings in the client modules" and "refs, paths, ids and times render as
    isolated LTR runs" tests run over the new code.
- [x] **Step 2: Run** `bun test tests/console-card-ui.test.ts tests/console-i18n.test.ts`. Expected: FAIL.
- [x] **Step 3: Write `card-ui.ts` and `cardAct`.**
- [x] **Step 4: Write the escalation block** and use it in the sheet, the feed card and under an `approval_stuck` or
  `decision_stale` item.
- [x] **Step 5: Give the plan block every action of its state.**
- [x] **Step 6: Move the attention, tool and inbox buttons to `cardAct`**, with their stamps.
- [x] **Step 7: Write the SSE `card` handler** (the strip through `loadPins`, an open sheet, the feed card, every
  `data-subject` element, the inbox list, the running strip).
- [x] **Step 8: Add the catalogue keys** in EN and AR (Arabic written for an Arabic reader, not word for word).
- [x] **Step 9: Run** `bun test tests/console-card-ui.test.ts tests/console-i18n.test.ts tests/act.test.ts tests/console-pins-mobile.e2e.test.ts` and `bunx tsc --noEmit`. Expected: PASS.
- [x] **Step 10: Commit:** `feat(console): every card's buttons, live, in Arabic and English (ADR-0102)`.

---

### Task 10: Config reference, terms and ADR notes

**Files:**
- Modify: `docs/CONFIG.md` — the `cards` block (spec §12)
- Modify: `CONTEXT.md` — under "What needs the operator": Action card, Card action, First answer, Answer surface, Card
  stamp, Action journal, Escalation desk (spec §1); the changed Escalation entry
- Modify: `docs/adr/0102-every-card-button-runs-through-one-engine-action-path-and-the-first-answer-wins.md` — status
  "built on dev, not live"; Decision 2 names `src/engine/escalation.ts` (it says `escalations.ts`, a slip made while
  writing it)
- Modify: `docs/adr/0071-a-pins-open-lands-on-the-item-and-a-plan-is-read-before-it-is-approved.md`, the ADR-0036 and
  ADR-0012 files — one line each: superseded in part or amended by ADR-0102
- Modify: `docs/HISTORY.md` — one entry

- [x] **Step 1: Write the `cards` block** in `docs/CONFIG.md`.
- [x] **Step 2: Add the terms** to `CONTEXT.md`, in the glossary format (definition, then `_Avoid_`).
- [x] **Step 3: Update the four ADRs** and add the `docs/HISTORY.md` entry.
- [x] **Step 4: Run `bun test tests/console-i18n.test.ts`** (it reads the catalogues the docs name). Expected: PASS.
- [x] **Step 5: Commit:** `docs(cards): config, terms and ADR notes for the one action path (ADR-0102)`.

---

### Task 11: The real-browser check and the final verification

Covers AC9.1 and AC7.3; confirms the whole spec.

**Files:**
- Modify: `tools/console-demo/demo.ts` — a desk, the card actions, a fake Telegram surface that records card edits,
  `escalate(reason, project)` returning `{ id, verdict }`, and `answerOnTelegram(action)`
- Create: `tests/console-card-actions.e2e.test.ts` (the pattern of `tests/console-pins-mobile.e2e.test.ts`: local
  Chromium, 127.0.0.1 only, skipped when the browser is missing)

- [x] **Step 1: Extend the demo** with the desk, the card actions and the fake Telegram surface.
- [x] **Step 2: Write the e2e tests** at desktop (1420×700) and phone (390×844) sizes:
  - "EN: the approval sheet shows the sentence, the command as a code block, Allow and Deny; Allow releases the
    waiting call and the fake Telegram card says 'on the console'" — screenshot `approval-sheet-en.png` before the
    click.
  - "AR: the same sheet runs right to left; the command, the age and the ids are LTR; Deny denies the call" —
    screenshots `approval-sheet-ar.png` and, at 390 px, `approval-sheet-ar-390.png`.
  - "an answer on Telegram while the sheet is open turns it into the who line with no page load; its buttons are gone;
    a direct card action then returns already" — screenshot `approval-answered-on-telegram-en.png`.
  - "the plan sheet's Changes with a text answers the plan's review decision".
- [x] **Step 3: Run** `NEO_SHOTS_DIR=/home/neo/agent/outbox/console-card-actions bun test tests/console-card-actions.e2e.test.ts`. Expected: PASS. Open the four screenshots and check the buttons, the directions and that nothing overlaps.
- [x] **Step 4: Run `bunx tsc --noEmit` and the full `bun test`.** Expected: PASS.
- [x] **Step 5: Run `/security-scan` on the branch** (this change touches auth and input handling) and fix every new
  high or critical finding. Result 2026-11-08 (`push-20261108-124607.json`): 0 critical, 9 high, all rule DS-0002 on
  Dockerfiles in the gitignored third-party clone `agent/desks/research/_ext/cf-computer/`. They are not branch code, so
  nothing was fixed here; the false positive and the push it blocks wait on the operator. `/security-review` on
  `875d0e8..HEAD`: no finding at its bar; the ADR-0087 limit was corrected.
- [x] **Step 6: Send the four screenshots to Neo with `send_file`**, with one line per screenshot.
- [x] **Step 7: Commit:** `test(console): real-browser check of the card actions in EN and AR (ADR-0102)`.

After Task 11 the work is built on `dev`, not live (ADR-0054). It goes live when the operator restarts Neo. Then the
migration runs with its backup, boot closes approvals left open, and open console tabs need one fresh page load.
