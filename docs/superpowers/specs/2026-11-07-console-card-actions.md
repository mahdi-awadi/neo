# Console card actions: one action path for Telegram and the console — design spec (ADR-0102, proposed)

**Source:** operator order of 2026-11-07: "the web console must have the same action buttons the Telegram cards
have, with the same effect", with the screenshot `agent/inbox/pasted-1794041028093.png` (a GitHub Actions rerun
approval whose console sheet says "Answer it with Allow or Deny on its Telegram card").
**ADR:** `docs/adr/0102-every-card-button-runs-through-one-engine-action-path-and-the-first-answer-wins.md`.
**Plan:** `docs/superpowers/plans/2026-11-07-console-card-actions.md`. **New terms:** §1 (the docs task adds them to
`CONTEXT.md`). **Size:** big (auth, a ledger migration, every card kind, both frontends).
Builds on: ADR-0012 (approval patience), ADR-0014 (replay window), ADR-0019/0036 (plan cards), ADR-0049 (decision
cards), ADR-0053 (decisions close when their question is gone), ADR-0058 (tool calls), ADR-0065 (needs you),
ADR-0071 (opened items, CSRF), ADR-0081 (fresh publication approval), ADR-0085 (acceptance items), ADR-0093 (customer
fence), ADR-0097 (engine decisions, the dependency card).

## Facts this spec is built on (checked 2026-11-07, read-only)

- **Two stores of waiting approvals.** Telegram: `pending` map in the bot closure (`src/frontends/telegram.ts:323`),
  filled by `askApproval` (`:554-585`), emptied by the `a:<token>`/`d:<token>` tap (`:1154-1169`). Web: a second
  map (`src/engine/web-channel.ts:201-202`), filled by its own `askApproval` (`:295-309`), emptied by
  `resolveApproval` (`:442-450`) behind `POST /approve` (`src/frontends/web.ts:447-453`). A surface can answer only
  the approvals of sessions it started. Todo-queue runs start on Telegram's deps (`telegram.ts:592-595`).
- **The web channel's ask opens no decision row**, so a console-started approval never shows in "needs you".
  Telegram's row guesses its project with `registry.findByChat` (`telegram.ts:560`), which is wrong for a dispatch.
- **The console sheet only explains:** `decisionBlock` shows `item.approvalHint` for `closedBy: "approval"`
  (`src/frontends/web/app.ts:1855-1857`).
- **Drift between the two surfaces:** the console's inbox Send posts the request's `reply` text straight to the
  gateway, with no Allow/Deny and no draft version (`web.ts:257-269`); Telegram asks for approval and names the
  approved draft version (`telegram.ts:944-1013`). The console refuses a plan's Changes (`web-channel.ts:589`).
  Telegram's attention deps lack the worktree timeout that the web's have (`telegram.ts:333` vs
  `web-channel.ts:609`). Answer-and-resume exists twice (`telegram.ts:421-438`, `web-channel.ts:628-666`).
- **No answer is atomic.** `resolveDecision` writes `WHERE id = ?` with no status check (`src/engine/ledger.ts:2458`),
  and so does `dismissDecision` (`:2464`). The company's `decision` tool writes the same way
  (`src/engine/dispatch.ts:3051`). ADR-0071 lists this as a known limit.
- **The other surface never learns.** A console answer only mirrors a notice line (`web-channel.ts:663`); the
  Telegram card keeps its buttons until a tap finds the row closed (`telegram.ts:445-453`).
- **Every decision close fires one hook**, `ledger.onDecisionClosed` (`ledger.ts:2491`), today used only by the trace
  (`src/engine/trace.ts:195`).
- **CSRF today:** a non-GET request whose `Sec-Fetch-Site` is present and not `same-origin` is refused
  (`web.ts:213-219`). A browser that omits the header falls back to `SameSite=Lax`. Every route parses its body with
  `req.json()` whatever its content type, so a `text/plain` form can carry a JSON body.
- **The session** is a stateless HMAC-signed cookie `userId.expiry.hmac` (`src/engine/web-session.ts`), issued only to
  the admin at login (`web.ts:113-127`); later requests check only the signature, not `admin.isAdmin`.
- **The web console runs only when Telegram is configured** (it needs the bot for login, `src/daemon.ts:798-826`).
  Both surfaces run in one Bun process with synchronous `bun:sqlite`.
- **The ledger** is at v21 on `dev`; uncommitted W7 work holds v22 and the W4 plan reserves v23. This change takes
  the next free version at build time.

## 0. Goal, non-goals, anti-goals

**Goal.** Every button a Telegram card has, the console has too, with the same effect, because both call the same
engine function. Each card is answered once, by whichever surface acts first. The other surface's card then shows
the answer, where it came from and when. A second press says "already answered".

**Non-goals.** Telegram gets no console-only controls (inbox delete, pins, loop editing stay console-only). Telegram
stays English. No new card kind is added (W5's deploy cards will plug into the same path later).

**Anti-goals (a failure even if it works).**
- A second copy of any rule in a frontend (a resolver map, an answer routine, a send guard).
- The console able to do anything Telegram cannot: answer for a customer session, send an inbox reply without
  Allow/Deny, approve more than the one call an escalation names, or keep a standing "yes".
- An answer applied to a card state the operator did not see.
- A literal user-facing string in a console module, or a number that flips in Arabic.

## 1. Language (new and changed terms)

**Action card**: One thing the operator answers with buttons, the same on Telegram and the console: an escalation,
a decision card, a plan card, an attention item, a long tool call, an inbox item.
_Avoid_: card (alone: a tool card is a catalogue entry), prompt, notification.

**Card action**: One press of an action card's button, on any surface, applied by the engine's one action path.
_Avoid_: tap (Telegram's gesture), click, callback.

**First answer**: The rule that only the first card action that answers a card is applied. A later one, from either
surface, gets "already answered" with the first answer, its surface and its time.
_Avoid_: claim (that is a worker's report, ADR-0085), lock, race.

**Answer surface**: Where an answer came from: Telegram, the console, the chief of staff (its `decision` tool), or
Neo itself (a timeout, a restart, a closed thread). Every answered card shows it.
_Avoid_: channel, source (that is an order's source).

**Card stamp**: The state of a card's subject when its buttons were drawn. A card action names it; the engine
refuses an action whose subject has moved on since.
_Avoid_: version (that is a plan card's content version), token, ETag.

**Action journal**: The ledger's record of every card action: subject, action, outcome, answer surface, operator id
and time. It answers "who answered" and is the audit trail of console actions.
_Avoid_: log, history (that is the task history, ADR-0067).

**Escalation desk**: The engine part that holds every open escalation: its decision row, the call that waits for
it, and its cards on both surfaces.
_Avoid_: approval map, pending approvals, broker.

**Escalation** (changed): The engine stopping work to ask the operator to Allow or Deny one action: a worker's risky
tool call (the governor) or an external send the engine is about to make (an inbox reply). One open decision row and
one waiting call; the first answer wins.
_Avoid_: approval request, prompt, confirmation.

## 2. Card-kind inventory

Every Telegram handler that carries buttons, read in `src/frontends/telegram.ts` and
`src/frontends/telegram-tool-cards.ts` (line numbers on `dev` at `7960adb`, uncommitted tree of 2026-11-07).

| # | Card kind and its buttons | Telegram today | Engine logic today | Console today | After: action kind |
|---|---|---|---|---|---|
| K1 | **Escalation** (governor approval): Allow, Deny | asked `telegram.ts:554-585` (map `:323`); tap `:1154-1169` | `openEscalationDecision`, `resolveEscalationDecision` (`escalation.ts:23-42`); the resolver lives in the frontend | only for console-started sessions: feed card `app.ts:2275-2300` → `/approve`; others show a hint (`app.ts:1855-1857`) | `escalation` (desk) |
| K2 | **Inbox Send approval** (the same Allow/Deny card) | `telegram.ts:944-1013` (`patientApproval` + `askApproval`) | `sendInboxReply` (`inbox-actions.ts:170-196`) | none: `/api/inbox/send` sends at once (`web.ts:257-269`) | `inbox` send → desk |
| K3 | **Decision card**: one button per option, ⭐ recommended, multi-select ✓ + Submit, Other / type an answer; a reply to the card | keyboards `:1225-1245`, poster `:1330-1352`; taps `:1035-1039` → `handleDecisionTap` `:443-519` → `answerAndResume` `:421-438`; Other `:730-739`; reply `:774-784` | `answerDecision` (`reply-routing.ts:135-163`), `structured-question.ts` | sheet `app.ts:1832-1907` → `/api/decision/answer` (`web.ts:333-343` → `web-channel.ts:628-666`) | `decision` |
| K4 | **Dependency card** and other engine decisions (W3): its options | posted and tapped as K3 | `answerEngineDecision` (`engine-decisions.ts:132-165`) | as K3 | `decision` |
| K5 | **Alert**: OK | none on Telegram (a reply only reaches `kind: "decision"`, `:780`) | `dismissDecision` | Acknowledge (`app.ts:1858-1859`) | `decision` acknowledge |
| K6 | **Plan card**: Approve & build, Changes, Drop, Stop, Done; offers Run anyway / Run after it | keyboard `:1304-1308`, poster `:1358-1371`, editor `:1312-1323`; taps `:1111-1152`; Changes takes the next message (`:1120-1135`) | `applyPlanAction` (`plans.ts:797-849`) | sheet `app.ts:1917-1957`: Approve, Drop; Changes is a hint (`:1955`); `/api/plan` refuses Changes (`web-channel.ts:589`) | `plan` |
| K7 | **Attention item**: → todo, snooze, dismiss, remove | keyboard `:1279-1286` in `/attention` replies (`:695-696`) and the daily digest (`daemon.ts:258-266`); taps `:1077-1109` | `applyAttentionAction` (`attention-actions.ts:202-205`) | `attentionButtons` `app.ts:1395-1412` → `/api/attention` (`web.ts:556-563`) | `attention` |
| K7a | **Acceptance items** (W1, ADR-0085; the customer branch, ADR-0093): accept, reject, re-verify | as K7 | `verifyTap` (`attention-actions.ts:326-352`); `customerBranchItem` (`todo-queue.ts:53-58`) | as K7 | `attention` |
| K7b | **PR items** (W3): watch, resume; dependency group: test minor + patch, test all, security only, I'll handle it | as K7 | `w3Tap` (`attention-actions.ts:356-386`) | as K7 | `attention` |
| K7c | **Loop and incident items** (W2): go live, resolve, the incident's deploy mark | as K7 | `w2Tap` (`attention-actions.ts:389-410`) | as K7 | `attention` |
| K8 | **Long tool call**: Stop (two taps), Background (Claude only) | posted `telegram-tool-cards.ts:126-147`; taps `telegram.ts:831-853` → `handleToolCardTap` (`telegram-tool-cards.ts:96-122`) | `controlTool` (`tool-control.ts:78`) | "Running now" strip `app.ts:321-356` → `/api/tool/*` (`web.ts:514-524`) | `tool` |
| K9 | **Inbox item**: Send to agent / Re-draft, Edit, Send | list `:1255-1259`, item `:1263-1272`; view `:873-885`; draft `:888-926`; edit `:929-940` + next message `:715-728`; send K2 | `draftInboxReply`, `Inbox.setDraft`, `sendInboxReply` | Inbox tab `app.ts:713-774` → `/api/inbox/draft`, `/send`, `DELETE /api/inbox/:id` (`web.ts:236-277`) | `inbox` |
| K10 | Project list: use, ✕ | `:1248-1252`, `:855-871` | `selectProject`, `killProject` | sidebar → `/select`, `/kill` | unchanged (a command, not a card); gets the CSRF check |
| K11 | Loop run | `:741-747`, `:1015-1029` | `launchLoop` | Loops tab → `/api/loop` | unchanged; CSRF |
| K12 | History Forget | `:697-702`, `:1041-1063` | `history.forget` | History tab → `/api/history/forget` | unchanged; CSRF |
| K13 | Project dashboard: attention (N), threads, open console | `:1294-1299`, `:1065-1075` | `/attention`, `/project` | Projects tab | unchanged; CSRF |

K10–K13 already call one shared engine function and have console controls. They are commands, not cards: nothing
answers them once, so they keep their routes and get only the security checks of §7.

## 3. The one action path: `src/engine/card-actions.ts`

### 3.1 Interface

```ts
export type Surface = "telegram" | "web";                     // "web" is the console, as in operator-bus and trace
export type AnswerVia = Surface | "company" | "engine";

/** Who pressed. `operatorId`: the admin's Telegram id (the console session's user, or ctx.from.id). */
export interface CardActor { surface: Surface; operatorId: number; chatId?: number; channelMsgId?: number }

export type DecisionAnswer = { text: string } | { option: number } | { picks: number[][] } | { acknowledge: true };

export type CardAction =
  | { kind: "escalation"; id: string; verdict: "allow" | "deny" }
  | { kind: "decision"; id: string; answer: DecisionAnswer }
  | { kind: "plan"; id: number; version: number; action: PlanAction; stamp?: string; text?: string }
  | { kind: "attention"; id: number; action: AttentionAction; stamp?: string }
  | { kind: "tool"; sessionId: string; toolUseId: string; action: "stop" | "background" }
  | { kind: "inbox"; id: string; action: "draft" | "edit" | "send" | "delete"; stamp?: string; text?: string };

export type Outcome = "applied" | "already" | "busy" | "changed" | "gone" | "refused" | "unavailable" | "invalid";

/** The answer that stands on a card. `text`: a decision's answer (cut to 200 characters). */
export interface AnswerFact { subject: string; action: string; text?: string; via: AnswerVia; at: number }

export interface ActionResult {
  ok: boolean;                                   // outcome === "applied"
  outcome: Outcome;
  code: ResultCode;                              // key under `card.result.` (§8.4)
  params?: Record<string, string | number>;
  detail?: string;                               // the engine module's own line (English, as today)
  answer?: AnswerFact;                           // applied: the new answer; already: the first one
  drop?: boolean;                                // nothing left to do on this card: drop its buttons
  offer?: "anyway" | "after";                    // a plan reply's next action
  stamp?: string;                                // the subject's stamp after the action
}

export interface CardActions {
  /** Apply one card action. Never throws: a fault is `unavailable` (ADR-0010). Every call is journaled. */
  apply(action: CardAction, actor: CardActor): Promise<ActionResult>;
  /** A surface tells the engine how to run a resumed project on the chats it owns (§3.6). */
  registerResumer(r: Resumer): () => void;
}

export interface Resumer { surface: Surface; owns(chatId: number): boolean; run(brief: string, chatId: number, cause?: Cause): Promise<void> }
```

Exported pure helpers: `subjectOf(action)`, `planStamp(plan)`, `attentionStamp(row, lastAppliedId, now)`,
`inboxStamp(item)`. The text builders live in a new leaf module with no imports, `src/engine/card-text.ts`, so the
console bundle can use them too (`card-actions.ts` reaches the ledger and cannot be bundled):
`answerLine(fact, t, o)` (the one "who answered" line, §6, §8.3) and `resultText(result, t)` (§3.5), where `t` is the
caller's translate function (Telegram: the EN catalogue; the console: i18next) and `o.isolate` wraps values for HTML.
`ResultCode` is declared there and re-exported by `card-actions.ts`.

### 3.2 Subjects and card stamps

| Kind | Subject | Card stamp (drawn into the button, checked on press) | Closed by other paths |
|---|---|---|---|
| escalation | `dec:<decision id>` | none: `claimDecision` decides (§5.1) | timeout, run end, thread close, boot |
| decision, alert, engine decision | `dec:<id>` | none: `claimDecision` | supersede, expiry, the company's `decision` tool, thread close |
| plan | `plan:<plan id>` | `planState(plan)`, e.g. `awaiting`; the content version stays its own check | run end, Execute verdict, a new version |
| attention | `att:<id>` | `<o\|s\|r>[t<todo id>].<last applied journal id>`: open, snoozed or resolved, its linked todo, the last card action | producers resolve it; a snooze ends |
| tool call | `tool:<toolUseId>` | none: an ended call is `gone` | the call ends |
| inbox | `inbox:<id>` | `draftVersion` | none |

A missing stamp (a Telegram card posted before this change) skips the stamp check; the kind's own state rules still
apply, as today.

### 3.3 What `apply` does, for every kind

1. Check the action's fields (types, ranges, lengths: a text is 1–`TELEGRAM_MAX` characters; picks as
   `web-channel.ts:647-652` checks them today). Bad → `invalid`.
2. For a plan, attention, tool or inbox subject, take the subject's single-flight slot. Taken → `busy` at once,
   naming the surface that holds it. No waiting. A decision or escalation subject takes no slot: its conditional
   write (§5.1) is the guard, so the loser always gets `already` with the winner's answer, never `busy`.
3. Run the kind's handler (§3.4). A throw → `unavailable`, reported through `faults.report("cards.apply", …)`.
4. Write one action-journal row (any outcome): subject, action, outcome, code, surface, operator id, time. No free
   text: never a command, a reason or a draft.
5. For an applied action on a non-decision subject, announce a card change (§6). Decision subjects are announced by
   the ledger hook, so every path that closes a decision announces it once.
6. Release the slot and return the result.

### 3.4 Per-kind rules

**Escalation.** `desk.answer(id, verdict, by)` (§4). `applied` → `allowed` or `denied`. A row already answered →
`already` with its answer, surface and time. An open row with no waiting call (from before a restart) → it is
superseded now and the result is `gone` with code `notWaiting`. No row → `gone`.

**Decision.** In order:
1. No row → `gone`. Not answerable (`open`, or `expired`, ADR-0053) → `already` from the row.
2. An escalation row (the existing rule: no order id, not a plan card, not an alert; one shared classifier in
   `decision-settle.ts`) → `refused` with `useAllowDeny`. A text never closes an escalation, so a Telegram reply to an
   approval card answers "use Allow or Deny" and leaves it open.
3. A plan card's decision with `{ text }` → the plan's `changes` action with that text (Telegram's reply to a plan
   card is a change request, CONTEXT "Plan card"); any other answer → `refused` with `usePlanButtons`.
4. An alert: `{ acknowledge: true }` → conditional dismiss, recorded with the surface → `acknowledged`; anything else
   → `refused` with `ackOnly`.
5. The answer text: `{ option: i }` → the flat option `i`, or option `i` of a one-question structured card;
   `{ picks }` → validated, joined by `answerText`; `{ text }` → trimmed. Empty or too long → `invalid`.
6. `claimDecision(id, text, by, { from: ["open", "expired"] })`. Lost → `already` from the winner's row.
7. `routeAnswer` (the part of today's `reply-routing.answerDecision` after the write): an engine decision's handler,
   a loop decision, a parked todo, else a seeded resume of the folder. The answer is traced as an operator line in
   the decision's thread (`trace.inbound`, surface and Telegram message when there is one).
8. A resume brief runs on the home chat's surface (§3.6), detached. Result: `resuming` (with the project) or
   `answered`.

**Plan.** In order:
1. No plan → `gone`. `version` is not the plan's version → `changed` (detail: "this card is vN — the newest is vM").
2. A stamp that is not `planState(plan)` → `already` (the journal's last applied action on `plan:<id>`), else
   `changed`.
3. `changes`: needs `text`; the plan's review decision must be open → claim it with the text, then `routeAnswer`
   resumes the worker that wrote the plan → `resuming`.
4. Approve & build (or Execute, Run anyway, Run after it) on an `awaiting` plan whose review decision was already
   answered with changes → `already` with that answer. A plan under revision is never built from the old text.
5. Anything else: `applyPlanAction(plans(), id, action, version, { canResume: true, by })`. A `resume` result claims
   the review decision with its answer and resumes the held worker as in the decision rule. The result's text is the
   detail; `offer` passes through.

**Attention.** No row → `gone`. Stamp check as for plans. `applyAttentionAction(attention(), id, action, now)` with
**one** deps builder (`attentionDepsFrom`, used by nothing else): `ok` → `applied` (detail, `drop`); not ok with
`drop` → `already` when the journal has an earlier applied action, else `gone`; not ok → `refused` (detail). The
remove confirmation (a second press within 5 minutes, `attention-actions.ts:297-306`) lives in the ledger meta, so it
works across surfaces.

**Tool.** `controlTool(tools(), { sessionId, toolUseId, action, by: { kind: "operator", surface } })`: `stopped` or
`backgrounded` → `applied` (detail); `not_running` → `gone`; `refused` → `refused`. A Codex call offers no Background
on either surface.

**Inbox.**
- `draft`: the item must be `new` or `drafted`; the stamp must match. Status goes to `with-agent`; the draft runs
  detached (`draftInboxReply`, tainted, zero tools — unchanged); its end announces `inbox:<id>` and posts a line to
  both surfaces. Result `drafting`.
- `edit`: the item must not be `replied` or `with-agent`; text 1–`TELEGRAM_MAX`; stamp must match →
  `Inbox.setDraft` (the version goes up) → `applied`, new stamp.
- `send`: gateway configured (else `unavailable` before any card); not `replied` (else `already`); stamp must match;
  with `text` different from the stored draft, the draft is set first (the version goes up); an empty draft →
  `refused`; a send already waiting or running for this item → `busy`. Then, detached: `patientApproval` over
  `desk.ask` with "Send this reply to <address>?" and the draft, on the operator's chat. Allow →
  `sendInboxReply(..., { draftVersion })`; Deny or timeout → nothing is sent. The outcome is a line on both surfaces
  and a card change. Result `sendAsked`. The waiting set moves from `telegram.ts:407` into this handler.
- `delete`: `Inbox.delete` → `applied`, card closed.

### 3.5 Result codes

Each code is a key under `card.result.` in both console catalogues (§8.4). Telegram renders the EN text.

| Code | Outcome | When |
|---|---|---|
| `allowed`, `denied` | applied | an escalation answered |
| `answered`, `resuming`, `acknowledged` | applied | a decision answered (with or without a resume), an alert closed |
| `done` | applied | a plan, attention, tool or inbox action (the detail says what) |
| `drafting`, `sendAsked` | applied | an inbox draft started; an inbox Send waits for Allow/Deny |
| `already` | already | the card was answered first: `{{answer}}`, `{{surface}}`, `{{age}}` |
| `busy` | busy | another action on this card is running: `{{surface}}` |
| `changed` | changed | the card's subject moved on (a new version, a state the engine set) |
| `gone`, `notWaiting` | gone | nothing to answer; an escalation whose call is no longer waiting |
| `useAllowDeny`, `usePlanButtons`, `ackOnly` | refused | the answer does not fit the card |
| `refused` | refused | a module refusal (the detail says why) |
| `unavailable` | unavailable | a part is off (the todo queue, the gateway) or a fault |
| `invalid` | invalid | a bad field (the detail names it) |

### 3.6 Resume on the home chat's surface

A decision's resume brief runs where the decision was raised (`dec.chatId`, today's rule in
`reply-routing.ts:155-159`). Each surface registers a `Resumer`: Telegram owns every operator chat except the
console's; the console owns chat `0` (`WEB_CHAT`, a new constant in `src/engine/chats.ts`). The module picks the owner
of the home chat, else any registered resumer. The run is detached and contained (`faults.contain`), so a resume
never holds the press that caused it (today Telegram awaits it, `telegram.ts:437`).

## 4. The escalation desk: `src/engine/escalation.ts` (extended, not a new module)

```ts
export interface EscalationRequest { chatId: number; reason: string; project?: string; folder?: string; sessionId?: string; cause?: Cause }
export interface PendingEscalation { id: string; reason: string; project?: string; since: number }
export type DeskAnswer =
  | { outcome: "applied"; verdict: "allow" | "deny"; row: DecisionRow }
  | { outcome: "already"; row: DecisionRow }
  | { outcome: "notWaiting"; row: DecisionRow }
  | { outcome: "gone" };
export interface EscalationDesk {
  ask(req: EscalationRequest, signal?: AbortSignal): Promise<"allow" | "deny">;
  answer(id: string, verdict: "allow" | "deny", by: AnswerBy): DeskAnswer;   // synchronous
  isLive(id: string): boolean;
  pending(): PendingEscalation[];
  closeOrphans(at: number): number;
}
export interface EscalationDeskDeps {
  ledger: Ledger;
  /** Telegram's escalation card poster (built once by the daemon over the operator Bot API). */
  post?: (card: { id: string; reason: string; project?: string }) => Promise<{ chatId: number; messageId: number } | undefined>;
  /** True while the console's web server is bound. */
  consoleLive: () => boolean;
  announce: (change: CardChange) => void;
  now?: () => number;
}
```

- **ask:** opens the decision row (kind `decision`, no order id; project, folder, session id, chat and thread),
  holds the resolver, announces `opened` (the console draws its feed card and the strip shows it), and posts the
  Telegram card. The card's buttons are `esc:a:<id>` and `esc:d:<id>`; its message is stored on the row
  (`setDecisionMessage`), so the card can be edited later. The card text keeps today's badge and words, adds the
  `#project` tag, and is cut to Telegram's 4096 characters with "full text in the console" (`fitCardText`).
- **Fail closed:** when the Telegram post fails and the console is not bound, the desk denies at once (engine,
  "no surface could show it") and reports the fault. When the console is bound, the ask keeps waiting: the console
  shows it, and the patience timeout (ADR-0012) still denies an approval nobody answers.
- **answer:** synchronous. No waiting call → the open row is superseded (`notWaiting`). Else the desk takes the
  entry out of its map **first**, then `claimDecision(id, verdict, by, { from: ["open"] })`, then resolves the
  waiting call with the verdict (or, on a lost claim, with the row's answer). Taking the entry out first matters: the
  claim fires `onDecisionClosed` synchronously, and the desk's own listener (below) must find nothing to deny. Two
  answers in one tick cannot both resolve: nothing awaits between the check and the resolve. The abort path does the
  same: entry out, claim `deny` by the engine, resolve.
- **The waiting call ends without an answer:** `patientApproval` aborts the ask's signal with a reason (`timeout` or
  `run_ended`, a small change to `escalation.ts:57-124`). The desk claims the row as `deny — <reason>` by the engine.
- **A row closed by another path** (thread close, the waiting sweep): the desk's `onDecisionClosed` listener resolves
  the waiting call with deny. The row and the call never disagree.
- **closeOrphans (boot):** supersedes every open escalation row created before this boot: "not answered: the engine
  restarted, so the command that asked is no longer waiting". Worker questions, plan cards, engine decisions and
  alerts stay open. One `escalations_orphaned` event with the count. It runs once both surfaces have registered
  their sinks, so a row whose card message is stored gets its Telegram card edited. A press that arrives before it
  runs gets `notWaiting`, the same result.
- **Who asks:** Telegram's and the console's `askApproval` become
  `(chatId, reason, signal, cause, ctx) => desk.ask({ chatId, reason, cause, ...ctx }, signal)`. `askApproval` gains
  an optional `ctx: { project?, folder?, sessionId? }`, filled by `pipeline.ts:907-930` and `dispatch.ts:1643-1657`,
  which know the session. The customer launcher, ingress and inbox drafting keep `askApproval: async () => "deny"`.
- **The waiting sweep never owns an escalation:** `waitingWork` gives an escalation the owner `operator` and the
  next action `allow` (new `WaitingNext` value). Today a foldered escalation can fall to the sweep
  (`waiting-work.ts:63-66`).

## 5. The first answer wins

### 5.1 Decisions and escalations: one conditional write

```sql
UPDATE decisions
   SET status = 'answered', answer = ?1, answered_at = ?2, answered_via = ?3, answered_by = ?4
 WHERE id = ?5 AND status IN (/* 'open' for an escalation; 'open','expired' otherwise */)
RETURNING *
```

`claimDecision` returns `{ won: true, row }` or `{ won: false, row }` (the row as it stands). The ledger's other
closes become conditional and name their surface too: `resolveDecision` (now returns whether it closed),
`dismissDecision`, `supersedeDecision`, `expireDecision` (engine), the thread close (engine). `onDecisionClosed`
fires once per close of a row that was `open` or `expired`, with `{ id, threadId, status, via }`. The company's
`decision` tool claims with `via: "company"` and says "already answered on <surface>" when it loses.

### 5.2 Other kinds: single-flight and stamps

The module keeps `inFlight: Map<subject, { surface, action, since }>`. A second action on a busy subject gets `busy`
at once. Once a handler ends, a later action is judged against the new state through its stamp. Single-flight is in
memory because one process holds both surfaces. The conditional writes keep the record right across restarts.

### 5.3 The races, case by case

| Case | What happens |
|---|---|
| Allow on Telegram and Deny in the console, same tick | One `answer` runs first (the event loop is single-threaded and `answer` has no await): it claims and resolves the call. The other claim fails → `already` "Allow — on Telegram, now". |
| Console answers; a Telegram tap arrives before the edit lands | The tap's claim fails → toast "Already answered: <answer> — on the console, 2 s ago"; the edit lands right after. |
| Approve & build in the console; Drop on a Telegram card still drawn as `awaiting` | The Drop's stamp `awaiting` is not `building` → `already` "Approve & build — on the console". Today the Drop would apply to the building plan. |
| Changes in the console; Approve & build on an old Telegram card | Rule 4 of the plan handler → `already` with the change request. |
| Snooze in the console; dismiss on a Telegram `/attention` row | The row's stamp changed (`s`, new journal id) → `already` "snooze — on the console"; the row was also redrawn (§6.2). |
| Timeout fires as the operator presses Allow | Whichever claims first wins. A lost Allow says "Already answered: deny — no answer in 30 min". |
| The company's `decision` tool and a card answer | One claim wins; the tool's text says where the first answer came from. |
| A double tap on Telegram, a double click in the console | The console disables the button while the request runs; a second Telegram tap gets `busy` or `already`. |

### 5.4 The action journal

One row per `apply` call. `lastAppliedCardAction(subject)` gives "who answered" for every non-decision kind and is
part of the attention stamp. Rows older than `cards.journalKeepDays` (default 90) are pruned once a day on the
heartbeat.

## 6. Live updates

### 6.1 The bus line

`operator-bus.ts` gets `{ kind: "card"; change: CardChange }`, sent with `mirror("engine", …)` so every sink gets
it. Every sink must handle it explicitly; today `makeTelegramSink` would treat an unknown line as plain text
(`telegram.ts:168-169`).

```ts
export interface CardChange {
  subject: string;                                   // dec:<id> | plan:<id> | att:<id> | inbox:<id> | tool:<id>
  event: "opened" | "answered" | "closed" | "changed";
  stamp?: string;
  answer?: AnswerFact;
  project?: string;
  reason?: string;                                   // an opened escalation, plain text
}
```

Announced by: the desk (`opened`), the ledger hook (every decision close, any path: `answered` or `closed` with the
row's answer, surface and time), and the module after an applied non-decision action (`changed`, or `closed` with
`drop`).

### 6.2 Telegram: the posted card follows

- **Escalation and decision cards** (`dec:<id>`): the row's stored message is edited in one call: the card text
  rebuilt (`decisionCard` for a decision, the escalation text for an escalation), then one answer line, and no
  buttons. EN catalogue lines: "✅ Allowed — on the console · 14:02 UTC", "❌ Denied — on Telegram · 14:02 UTC",
  "✅ Answered — on the console · 14:02 UTC: <answer, cut to 200>", "⌛ Denied — no answer in 30 min",
  "⏹ Not needed any more — the run stopped", "⏹ Closed — <reason>". A plan card's decision is never text-edited (it
  is a document caption; the plan editor owns it). The edit goes through the flood gate; "message is not modified"
  counts as done; any other failure is reported (`telegram.cardEdit`) and the card heals on the next tap.
- **Plan cards:** `applyPlanAction` carries `by`, and the caption's state line names the surface ("Dropped on the
  console"). The ADR-0036 editor stays the only plan card editor. Buttons carry the state stamp:
  `plan:<id>:<version>:<action>:<state>`.
- **Tool cards:** unchanged (ADR-0058): the card leaves the chat when the call ends.
- **Telegram input modes** for a closed decision (a multi-select in progress) are dropped. A pending "type your
  answer" for it stays; the next message then gets "Already answered: … — your text was not sent anywhere".
- **List rows (`/attention` replies, the daily digest, inbox item views):** every posted message whose buttons belong
  to a subject is recorded in `card_posts` (chat, message, row, subject, posted actions, kind). On a change, the
  newest `cards.postsPerSubject` (default 5) messages are redrawn: a closed subject's row goes, a changed one gets its
  new stamp, an inbox view gets its new text and buttons. Older messages heal on tap.

### 6.3 The console: SSE `card` events

The web channel's sink turns `opened` into today's `escalation` event (keyed by the decision id, with
`reasonHtml`) and tracks it for replay (`web-channel.ts:429-441`). Every change also goes out as
`{ type: "card", change }`. The console then:

- reloads the pinned strip (`loadPins`, already debounced);
- re-renders an open sheet whose subject matches: answered or closed → the who line and no buttons; changed → it
  reads `/api/item` again;
- replaces a feed escalation card's buttons with the who line;
- updates every element with `data-subject`: a closed one loses its buttons; a changed one takes the new
  `data-stamp`;
- reloads the inbox list for `inbox:` and the running strip for `tool:`.

The console also applies the result of its own action at once; the SSE echo is idempotent.

## 7. Web security (every state change)

For every session route, in `web.ts` before any route runs:

1. **Session and admin:** a valid session cookie (else 401 `session`) whose user is `admin.isAdmin` (else 403
   `not_admin`). For every route, GET included.
2. For every request that is not GET or HEAD:
   - `Sec-Fetch-Site` present and not `same-origin` → 403 `cross_site` (kept from ADR-0071);
   - the CSRF token: `x-neo-csrf` must equal `sessions.csrf(<session token>)`, an HMAC-SHA256 of the session token
     under the session secret with a `csrf:` label, compared in constant time → else 403 `csrf`;
   - the body type: `application/json` (any charset) for every JSON route, `multipart/form-data` for `/upload` →
     else 415 `content_type`.
3. The console page carries the token: `<meta name="neo-csrf" content="…">` (index.html slot `%CSRF%`). The page at
   `/` is `no-store` and never in the app shell (ADR-0022). A new login makes a new token.
4. A refusal is recorded once: event `web_action_refused` with the path, the reason and `Sec-Fetch-Site`. Never the
   token or the body.
5. The machine routes `POST /agent/ingress` and `POST /inbox` keep their bearer checks and take no cookie. `GET
   /stream` and the other GETs need the session and the admin, not the token.

**One route for card actions:** `POST /api/card-action`, body `{ kind, … }` exactly as `CardAction`. A malformed body
→ 400 `invalid` with the field. The actor is `{ surface: "web", operatorId: <session user> }`. The response is the
`ActionResult`. The routes `/approve`, `/api/decision/answer`, `/api/plan`, `/api/attention`, `/api/tool/stop`,
`/api/tool/background`, `/api/inbox/draft`, `/api/inbox/send` and `DELETE /api/inbox/:id` are removed, and the web
channel's `resolveApproval`, `planAction`, `attentionAction`, `answerDecision` and `toolControl` go with them.

## 8. The console

### 8.1 One client helper

`cardAct(action, btn)` posts to `/api/card-action` through the one `post()` helper, which adds `x-neo-csrf` to every
non-GET request (the upload's XHR too). It keeps `runAct`'s busy state. It renders `card.result.<code>` with its
params in the operator's language, and the detail under it (`dir="auto"`). A 403 `csrf` shows "Your console session
changed. Open the page again." with a button. A 401 shows "Sign in again".

### 8.2 Every kind, the same buttons

| Kind | Where in the console | Buttons |
|---|---|---|
| Escalation | the strip (kind chip "Approval") → sheet; the feed card; under an `approval_stuck` or `decision_stale` item | Allow, Deny. The sentence as text, the command as a code block with Copy (LTR in both languages). A hint: "Allow runs this one command once. Nothing else is approved." No live call → "Nothing waits for this approval any more…" and no buttons. |
| Decision | strip → sheet (today's `decisionBlock`) | options, picks + Submit, a reply box; Acknowledge for an alert |
| Dependency card | as Decision | its options |
| Plan | strip "Review" → sheet; the thread's plan rows | every action of its state: Approve & build, Changes (opens a text box and "Send changes"), Drop (confirm), Stop (confirm), Done; offers Run anyway / Run after it |
| Attention (incl. acceptance, PR, loop, incident) | sheet, project page, feed `/attention` | `attentionActions(row)`, each carrying its stamp |
| Tool call | "Running now" | Stop (confirm), Background (Claude only) |
| Inbox | Inbox tab | Send to agent, Send back to agent (with notes), Send (asks Allow/Deny: the approval appears on both surfaces), Delete (confirm) |

The plan sheet's Changes and the decision reply box use the shared compose box (ADR-0033). The sheet opens with focus
on Close, never on Allow; Allow and Deny need an explicit press.

### 8.3 The who line

`answerLine` (pure, in `src/engine/card-text.ts`, called by the console with the operator's catalogue and by
Telegram with the EN one) gives "✅ Allowed on Telegram · 2 min ago" / «✅ سُمح به على تيليجرام · قبل دقيقتين». In
the console the answer text and the project are `<bdi>`; the age, times, ids and refs are `<bdi dir="ltr">` (`ltr()`),
passed in as `o.isolate`.

### 8.4 Catalogue keys (EN and AR, both complete)

New namespace `card` in `src/frontends/web/locales/{en,ar}/console.json`: `allow`, `deny`, `allowHint`, `approval`
(the sheet heading), `notWaiting`, `answeredLine` (`{{answer}}`, `{{surface}}`, `{{age}}`), `surface.telegram`,
`surface.web`, `surface.company`, `surface.engine`, `result.*` (every code of §3.5), `session.changed`,
`session.signIn`, `plan.changesLabel`, `plan.changesSend`, `plan.confirmStop`, `tg.*` (the Telegram answer lines of
§6.2), and `pins.kind.escalation`, `waiting.next.allow`. `item.approvalHint` and `inbox.confirmSend` are removed. AR
texts are written for an Arabic reader. Telegram reads the EN file, as `engine-decisions.ts` does.

### 8.5 RTL and numbers

The Allow/Deny pair follows the page direction (Allow first in the DOM, so on the right in Arabic). The command block,
ages, times, ids, plan versions and `#ref`s are LTR isolates. Phone width (390 px) keeps both buttons on screen
without scrolling the sheet's action bar (`.acts.stick`).

### 8.6 Views carry what the buttons need

- `/api/needs-you`: an escalation is kind `escalation`, action `open`; plan and attention items carry their stamp.
- `/api/item`: a decision view adds `live` and `html` (the server's `reasonHtml`) for an escalation, and
  `answeredVia`, `answeredAt` for a closed one; a plan view and an attention view add `stamp`; an `approval_stuck`
  item links the open escalation of its session (`ledger.openEscalationForSession`).
- `/api/projects/:name` attention items, the `attention` SSE event's items and `/api/inbox` items carry their stamp.
- `reasonHtml` shows a publication escalation's command as a bash block, using the governor's own split
  (`splitPublicationReason`, next to the builder that `governor.ts:452` uses).

## 9. Telegram

- **Callback data** (Bot API limit 64 bytes): `esc:a:<uuid>` and `esc:d:<uuid>` (42); `dec:`, `decd:`, `deco:`
  unchanged; `plan:<id>:<version>:<action>:<state>` (≤ 40); `att:<id>:<action>:<stamp>` (≤ 50);
  `inbox-draft|edit|send:<uuid>:<version>` (≤ 53); `tc:` unchanged. A test checks the longest of each against 64.
- **Input modes stay in Telegram:** decision Other, plan Changes, inbox Edit (next message), multi-select ticks,
  Stop's confirm tap, /forget's token. Each ends in one `apply` call.
- **Removed from `telegram.ts`:** the `pending` map, `answerAndResume`, the approval branch of the callback handler,
  `sendingInbox`, the inline plan resume, the attention deps builder, and the separate "✅ answered — resuming"
  message (the card's answer line replaces it).
- **Kept:** the admin check on every callback (`telegram.ts:825-828`), `ackCallback` toasts (≤ 200 characters; a
  longer detail is also posted as a line, as `:1084-1094` does today).

## 10. Customer fence and governor: unchanged, and how that is checked

- Customer paths (`customerLauncher`, `runCompanyBrief`, inbox drafting) keep `askApproval: async () => "deny"`. A
  test runs a customer-sourced escalation and finds no desk row, no card, no announcement.
- An escalation takes only allow or deny for its own id. There is no "allow all", no remembered choice, no trust
  change from a card. Existing governor, trust and fence tests stay green unchanged.
- A publication or fence escalation is answered once for the one call it names. The console shows the full reason.
- The console's inbox Send is the same function as Telegram's: Allow/Deny first, the stored draft version only.
  There is no route that sends text directly.
- The console unlocks nothing on a customer session: such a session cannot raise a decision (no `postDecision` on
  ingress, `dispatch.ts` gating) and its escalations never reach the desk.

## 11. Ledger migration (the next free version at build time)

- `decisions`: `answered_via TEXT` (`telegram`, `web`, `company`, `engine`; NULL for rows closed before),
  `answered_by INTEGER` (the operator's id; NULL otherwise). Read into `DecisionRow.answeredVia`, `answeredBy`.
- `card_actions (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, code TEXT
  NOT NULL, via TEXT NOT NULL, operator_id INTEGER, at INTEGER NOT NULL)`, indexes `(subject, id)` and `(at)`.
- `card_posts (chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, row INTEGER NOT NULL, subject TEXT NOT NULL,
  actions TEXT NOT NULL, kind TEXT NOT NULL, posted_at INTEGER NOT NULL, settled_at INTEGER, PRIMARY KEY (chat_id,
  message_id, row))`, index `(subject, posted_at)`.
- Additive only. The migration runner's backup (`ledger.db.bak-v<from>`) is made before it, as for every migration.

## 12. Config (`config.json`, documented in `docs/CONFIG.md`)

```json
"cards": { "journalKeepDays": 90, "postsKeepDays": 7, "postsPerSubject": 5 }
```

A bad or missing field keeps its default (`readCardsCfg`, the existing `read*Cfg` pattern). Approval patience stays
`governor.approvalRemindMs` / `approvalTimeoutMs`. The security checks of §7 have no switch.

## 13. Edge cases

1. Both surfaces answer in one tick → §5.3, row 1.
2. A Telegram tap lands after the console answer but before the edit → `already`, then the edit.
3. Cards posted before this change: old `a:<token>` taps say "No longer pending" (as after any restart); stamp-less
   plan and attention callbacks skip the stamp check.
4. The timeout fires as Allow is pressed → one claim wins (§5.3).
5. The run is killed while the sheet is open → the row closes "not needed any more — the run stopped"; the sheet
   updates over SSE.
6. A restart while a sheet is open → the SSE reconnects; boot closed the row; the strip drops it; a press says
   `notWaiting` or `already`.
7. Telegram rate-limited (429) when an escalation opens → the flood gate holds the post; the console shows the card;
   the ask waits (the console is bound).
8. The console not bound and the Telegram post fails → deny at once (fail closed).
9. A reason over 4096 characters → Telegram cuts it and says "full text in the console"; the console shows it all.
10. A Telegram reply to a plan card → Changes. A Telegram reply to an approval card → "use Allow or Deny"; it stays
    open.
11. A plan revised to v2 while the console shows v1 → `changed` with "this card is v1 — the newest is v2".
12. An attention item resolved by its producer while open in a sheet → `gone` or `changed`; the sheet reads it again.
13. An inbox draft edited on Telegram while a console Send waits for Allow → the send names the old version →
    "Not sent — the draft changed".
14. The inbox gateway is parked (not configured) → `unavailable` before any approval card.
15. A multi-select in progress on Telegram when the console answers → the ticks are dropped, the card edited; Submit
    → `already`.
16. "Type your answer" pending on Telegram when the console answers → the next message gets "already answered — your
    text was not sent anywhere".
17. The session expires with a sheet open → 401 → "Sign in again".
18. A new login in another tab → the old tab's token fails → "Your console session changed. Open the page again."
19. Two console tabs → both update over SSE.
20. A thread closed while its escalation waits → the call is denied; both cards say "Closed".
21. An answer longer than `TELEGRAM_MAX` → `invalid`.
22. A Codex tool call → no Background on either surface.
23. The decision row was pruned → `gone`.
24. A non-admin member taps in the Decisions group → ignored (`telegram.ts:825-828`).
25. No console open when an escalation opens → the strip shows it at the next load; the feed replays it while it
    waits (ADR-0014).
26. Two escalations from one session in a row → two rows, two cards; `approval_stuck` links the open one.
27. A `text/plain` form from a sibling subdomain with a JSON body → 415 (and 403 for the missing token).

## 14. Acceptance criteria

- **AC1.1** Every card action from Telegram and the console runs through `CardActions.apply`. A static test finds no
  import of `resolveEscalationDecision`, `applyPlanAction`, `applyAttentionAction`, `controlTool`, `sendInboxReply`,
  `draftInboxReply` or `claimDecision` in `src/frontends/**` or `web-channel.ts`, and no `new Map` of resolvers.
- **AC1.2** Twin fixtures answered once with a Telegram actor and once with a web actor give the same outcome, code
  and ledger effect for every kind; only `answered_via` differs.
- **AC2.1** The console's escalation sheet shows the full reason, the command as a code block, and Allow and Deny.
  Allow releases the waiting call once; Deny denies it.
- **AC2.2** Every escalation, from any surface's session, appears on both surfaces: a Telegram card with
  `esc:a|d:<id>` and the console's strip, sheet and feed card.
- **AC2.3** Decisions (options, picks, text), alerts (Acknowledge) and the dependency card answer from the console
  through `/api/card-action`.
- **AC2.4** The plan sheet offers every action its state offers, including Changes with text, Stop and Done; the
  offers after a verdict work.
- **AC2.5** Attention buttons (acceptance, PR, dependency group, loop, incident, worktree remove with its second
  press) work the same from both surfaces.
- **AC2.6** Tool calls stop and go to the background from both surfaces through `controlTool`.
- **AC2.7** Inbox draft, edit, Send and delete run through the module; a console Send asks Allow/Deny on both
  surfaces and sends only the approved version.
- **AC2.8** An `approval_stuck` or `decision_stale` item about an escalation shows that escalation's Allow and Deny.
- **AC3.1** Two answers to one escalation in one tick: the waiting call resolves once; the row's `answered_via` is the
  winner's; the loser's result is `already` with the winner's answer, surface and time.
- **AC3.2** The same for a decision: one resume, one claim.
- **AC3.3** An action with an old stamp is `already` or `changed` and changes nothing.
- **AC3.4** A press after the answer gets `already` with who and when, on both surfaces.
- **AC3.5** Every engine close (timeout, run end, supersede, expiry, thread close, boot) records `via: "engine"` and
  the reason; the cards show it.
- **AC3.6** A Telegram text reply never closes an escalation.
- **AC3.7** The company's `decision` tool claims through the ledger and resumes nothing when it loses.
- **AC4.1** An escalation or decision answered in the console: its Telegram card loses its buttons and shows the
  answer line with "on the console" and the time, in one edit.
- **AC4.2** Answered on Telegram: an open console sheet switches to the who line without a page load, and the strip
  drops the item.
- **AC4.3** `/attention` rows, digest rows and inbox views on Telegram follow a console action (newest
  `postsPerSubject` messages).
- **AC4.4** A plan card's caption names the surface that acted.
- **AC5.1** Every non-GET route refuses a request without a valid CSRF token (403 `csrf`) and changes nothing.
- **AC5.2** No session → 401; a session for a non-admin id → 403, on every session route.
- **AC5.3** `Sec-Fetch-Site: cross-site` or `same-site` → 403.
- **AC5.4** A `text/plain` body on a JSON route → 415.
- **AC5.5** Every `apply` writes one journal row with surface, operator id and outcome; a refused request writes one
  `web_action_refused` event without the token.
- **AC6.1** A customer-sourced escalation never reaches the desk.
- **AC6.2** No console route sends an inbox reply without Allow/Deny; the old direct route is gone.
- **AC6.3** The escalation API takes only allow or deny for one id; governor, trust and fence tests stay green.
- **AC7.1** Every new console string is in both catalogues; the parity and no-literal tests pass.
- **AC7.2** Result outcomes render in the operator's language; module details render as text with `dir="auto"`.
- **AC7.3** In Arabic, numbers, times, ids and commands are LTR isolates and the buttons follow the page direction:
  checked by the real-browser test and its screenshots.
- **AC7.4** Telegram's new lines come from the EN catalogue.
- **AC8.1** At boot, open escalation rows are superseded with the restart reason; worker questions, plan cards,
  engine decisions and alerts stay open.
- **AC8.2** A press on an escalation with no waiting call is `notWaiting` and closes the row.
- **AC9.1** A Playwright test runs the real console in English and Arabic, at desktop and phone width, and saves
  screenshots of the approval sheet with Allow and Deny; it checks Allow, the race and the live update.

## 15. Tests (written before the code, per task)

- **Ledger** (`tests/ledger-card-actions.test.ts`): the claim and its loser; conditional closes with `via`; one hook
  call per close; journal newest-applied; posts newest-first and capped; the migration runs once and upgrades the
  previous version in place.
- **Desk** (`tests/escalation-desk.test.ts`): ask opens one row with project, folder, session and thread and posts one
  card; first answer releases once; the same-tick race; timeout and run end; a row closed elsewhere denies the call;
  the fail-closed rule; `closeOrphans` keeps non-escalations open.
- **Module** (`tests/card-actions.test.ts`): every kind's rules (§3.4), the twin-fixture parity (AC1.2), the races
  (§5.3), `busy`, faults → `unavailable`, the resumer choice, the journal row.
- **Telegram** (`tests/telegram-card-actions.test.ts`, `tests/telegram-card-rows.test.ts`): callbacks → `apply` with a
  telegram actor; the card edit after a console answer; plan cards never text-edited; input modes; callback lengths;
  list rows follow; existing Telegram tests updated for the new callbacks.
- **Web** (`tests/web-csrf.test.ts`, `tests/web.test.ts`): a table over every non-GET route for each refusal; the page
  token; `/api/card-action` mapping and 400s; the removed routes are 404; existing tests send the token through one
  helper.
- **Fence** (`tests/card-actions-fence.test.ts`): AC6.1–AC6.3.
- **Console** (`tests/console-i18n.test.ts` and unit tests of the pure helpers): catalogue parity, no literals,
  `answerLine` with LTR isolates, `resultText`.
- **Real browser** (`tests/console-card-actions.e2e.test.ts`, Playwright, local Chromium, `tools/console-demo`): EN
  and AR, desktop and phone; screenshots `approval-sheet-en.png`, `approval-sheet-ar.png`,
  `approval-sheet-ar-390.png`, `approval-answered-on-telegram-en.png` saved to `NEO_SHOTS_DIR`.

## 16. Ops

- **Live:** built on `dev` is not live (ADR-0054). After the operator restarts Neo: the migration runs (with its
  backup); boot closes orphan approvals (one event with the count); open console tabs need one fresh page load (a
  new bundle and token; their actions are refused with a message until then).
- **Rollback:** revert the commits. The migration is additive; an older build ignores the new columns and tables and
  serves its own bundle without the token.
- **Observability:** the action journal; events `web_action_refused`, `escalations_orphaned`,
  `escalation_post_failed`; faults `cards.apply`, `telegram.cardEdit`, `escalations.post`. `/trace` shows each
  answer as an operator line in its thread, as today.
- **Security scan:** the change touches auth and input handling: run `/security-scan` on the branch before it is
  called done.

## 17. Out of scope

- Translating every module's refusal text (a detail line stays English).
- Telegram in Arabic.
- New card kinds (W5's deploy cards will be a new `CardAction` kind on this path).
- A fresh login before a console Allow on a publication escalation (§18, item 1).
- Console controls for commands (K10–K13) beyond the security checks.

## 18. Calls made in this design, for the operator to check

1. **No fresh login (step-up) before a console Allow**, including publication approvals: parity with a Telegram tap.
2. **Telegram post fails but the console runs:** the escalation keeps waiting (the timeout still denies), instead of
   being denied at once.
3. **Approvals left open by a restart are closed at boot** with the reason, instead of staying open forever.
4. **The console's inbox Send asks Allow/Deny** (stricter than today's console, equal to Telegram).
5. **Telegram list rows are redrawn** for the newest 5 messages per item; older ones heal on tap.
6. **The who line names the surface** (Telegram or the console), not a person: Neo has one operator.
7. **Escalations get their own chip, "Approval"**, in the strip, instead of "Decision".
