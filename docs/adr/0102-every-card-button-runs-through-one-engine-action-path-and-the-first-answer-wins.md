# Every card button runs through one engine action path, and the first answer wins

**Status:** proposed (2026-11-07). It becomes accepted when the operator approves the plan with Approve & build.
Operator order of 2026-11-07, with the screenshot `agent/inbox/pasted-1794041028093.png`: "the web console must have
the same action buttons the Telegram cards have, with the same effect".
Spec: `docs/superpowers/specs/2026-11-07-console-card-actions.md` · Plan:
`docs/superpowers/plans/2026-11-07-console-card-actions.md`.
**Supersedes** the part of ADR-0071 Decision 1 that says a governor approval in the console shows only a hint
("Allow/Deny on its Telegram card"), and ADR-0071's known limit "Concurrent answers". **Amends** ADR-0012 (an
approval whose waiting call is gone after a restart is closed with a reason), ADR-0036 (the plan card names the
surface that acted), ADR-0071 Decision 6 (CSRF: a session-bound token is added; the `Sec-Fetch-Site` check stays).
**Keeps** ADR-0058 (a tool card leaves the chat when its call ends), ADR-0081 (fresh approval for every publication
action), ADR-0093 (the customer fence) and the governor rules unchanged.
Related: ADR-0010 (contained errors), ADR-0014 (replay window), ADR-0019 (plan cards), ADR-0049 (decision cards),
ADR-0053 (decisions close when their question is gone), ADR-0054 (done means live), ADR-0065 (needs you),
ADR-0097 (engine decisions, the dependency card).

## Context

In the console's "Pinned — needs you" list, a GitHub Actions rerun approval opens a sheet that says "Answer it with
Allow or Deny on its Telegram card". The console cannot release the command that waits. Checked in the code on
2026-11-07:

1. **Two approval stores.** Telegram keeps its own map of waiting approvals inside the bot closure
   (`src/frontends/telegram.ts:323`, asked at `:554-585`, answered at `:1154-1169`). The web channel keeps a second
   one (`src/engine/web-channel.ts:201`, asked at `:295-309`, answered at `:442-450`, `POST /approve` at
   `src/frontends/web.ts:447-453`). Each surface can answer only the approvals of the sessions it started. Most work
   starts from the todo queue on Telegram's deps, so the console can answer almost none.
2. **Approvals from console sessions are not tracked.** The web channel's ask opens no decision row, so such an
   approval never shows in "needs you". Telegram's row has no project when the run is a dispatch: it guesses with
   `registry.findByChat` (`telegram.ts:560`).
3. **The two surfaces already drift.** The console sends an inbox reply with no Allow/Deny step and with any text
   the request carries (`web.ts:257-269`); Telegram asks for approval and names the draft version
   (`telegram.ts:944-1013`). The console refuses a plan's Changes (`web-channel.ts:589`). The two attention-action
   deps differ (`telegram.ts:333` has no worktree timeout; `web-channel.ts:609` has it). The answer-and-resume code
   exists twice (`telegram.ts:421-438`, `web-channel.ts:628-666`).
4. **No answer is atomic.** `resolveDecision` writes without checking the row's status (`src/engine/ledger.ts:2458`).
   ADR-0071 recorded it: two surfaces answering at once can both resume the worker. The company's `decision` tool
   writes the same way (`src/engine/dispatch.ts:3051`).
5. **The other surface never learns.** A decision answered in the console keeps its Telegram buttons. A tap then
   says "already answered" and nothing says where or when.

## Decision

1. **One action path.** A new engine module, `src/engine/card-actions.ts`, has one entry point:
   `apply(action, actor) → ActionResult`. An action is a typed union (escalation, decision, plan, attention, tool,
   inbox). The actor names the surface (`telegram` or `web`) and the operator's id. Telegram turns a button tap into
   an action; the console turns a POST body into one. Both draw the result. No frontend holds a waiting-approval
   map, an answer-and-resume routine, a send guard or any other rule. Input modes that belong to one surface stay
   there: Telegram's "type your answer as the next message", its multi-select ticks, the console's text boxes.
2. **One escalation desk.** `src/engine/escalations.ts` gets `createEscalationDesk`. It holds every open escalation:
   its decision row (with project, folder, session and thread) and the resolver of the call that waits. Both
   frontends' `askApproval` call `desk.ask`. Every escalation shows on both surfaces: a Telegram card
   (`esc:a|d:<decision id>`) and the console's sheet and feed card. Customer paths keep their deny-all
   `askApproval`; they never reach the desk.
3. **The first answer wins.**
   - **Decisions and escalations:** one conditional ledger write, `claimDecision`, closes the row only while it is
     still answerable. It records the answer, the time and the surface (`answered_via`). The loser gets "already
     answered", with the winner's answer, surface and time. Every other close (timeout, run end, supersede, expiry,
     thread close, the company's tool) goes through the same conditional write and names its surface.
   - **Plans, attention items, inbox items, tool calls:** a per-subject single-flight in the module, so two actions
     on one subject never interleave. Each button carries the **card stamp** (the subject's state when it was
     drawn). An action whose stamp is old is refused as "already answered" (or "changed"). It never applies to a
     state the operator did not see.
   - **Action journal:** a ledger table records every card action: subject, action, outcome, surface, operator id
     and time. It answers "who answered" for every kind and it is the audit trail of console actions.
4. **Live updates on both surfaces.** The operator bus gets a `card` line, sent to every sink (origin `engine`).
   The module, the desk and the ledger's decision-closed hook announce changes. The console gets an SSE `card`
   event: the strip, an open sheet and the feed card update without a page load. Telegram edits the card that was
   posted: an escalation or a decision card loses its buttons and gets the line "✅ Allowed — on the console ·
   14:02 UTC". A plan card's caption names the surface (ADR-0036's editor). Rows in `/attention` lists, the daily
   digest and inbox views follow through a `card_posts` table (bounded).
5. **Web security on every state change.** Every non-GET request needs: a valid session whose user is the admin, a
   CSRF token (an HMAC of the session token, sent in the page and returned in the `x-neo-csrf` header), a
   `Sec-Fetch-Site` that is absent or `same-origin` (kept from ADR-0071), and a JSON body (multipart for `/upload`).
   The console's card actions use one route, `POST /api/card-action`. The per-kind routes (`/approve`,
   `/api/decision/answer`, `/api/plan`, `/api/attention`, `/api/tool/*`, `/api/inbox/draft|send`,
   `DELETE /api/inbox/:id`) are removed. A refused request is recorded without the token.
6. **The console unlocks nothing that Telegram cannot.** The console's inbox Send asks the same Allow/Deny as
   Telegram's and sends only the stored draft version. An escalation takes only Allow or Deny for its own id: no
   "allow all", no remembered choice, no typed answer. Publication escalations show the full command before Allow.
   Trust, the governor and the customer fence do not change.
7. **An approval cannot outlive its waiting call.** At boot, every open escalation row is superseded with the reason
   "not answered: the engine restarted, so the command that asked is no longer waiting". A press on an escalation
   with no waiting call answers "nothing waits for this any more" and closes the row.
8. **Text.** Every new string is in both console catalogues (AR and EN). An action result carries a code and its
   parameters; the console renders it in the operator's language, Telegram in English from the same EN catalogue.
   A module's own refusal reason stays English, as a detail line under the translated outcome.

## Rejected options

- **Keep approvals on Telegram only** (ADR-0071 as it stands). The operator must change apps to release a waiting
  command, and the console shows a pinned item it cannot clear. The order asks for the opposite.
- **A web-only handler** (a second waiting map or answer path in the web channel, as `/approve` is today). Two
  implementations drift, and they already have: the console's inbox send skips the approval, its plan path refuses
  Changes, its attention deps differ.
- **Per-card endpoints that copy Telegram's logic.** The same drift, multiplied by the number of card kinds, and
  the CSRF and audit checks spread over many routes.
- **Last answer wins** (today's `resolveDecision`). Two answers can both resume a worker, or allow and deny one call.
- **A lock table or "someone is answering" presence.** One daemon process holds every surface, so a single-flight
  map plus one conditional write is enough. Presence adds state that can go stale and still needs a tie-break.
- **Moving Telegram's input modes into the engine.** They are how one surface collects text. The engine needs only
  the final answer.
- **CSRF by `Sec-Fetch-Site` alone.** A browser that does not send it falls back to `SameSite=Lax`, and a `Lax`
  cookie still reaches a sibling subdomain on this public host. A `text/plain` form can carry a JSON body, which
  the routes parse today.
- **`SameSite=Strict`.** It drops the cookie on the Telegram-login redirect and on every link from Telegram into the
  console, and it does not stop a same-site sibling.
- **An `Origin` check.** Rejected in ADR-0071: behind the proxy, the request host is not the public origin.
- **A custom header without a token.** It relies only on CORS staying closed.
- **A token stored on the server.** The session is a stateless signed cookie; an HMAC token gives the same check
  with no session store.
- **WebSockets.** The console already has SSE for events and POST for actions. Nothing here needs a second
  transport.
- **Deny at once when Telegram cannot show an approval card, even when the console runs.** The console shows it,
  and the patience timeout (ADR-0012) still denies an approval that nobody answers. Deny at once stays for the case
  where no surface can show it.
- **Keep an approval open after a restart** (ADR-0012's "no silent loss"). Its waiting call is gone, so no answer
  can work. The interrupted order (ADR-0054) and the stated reason keep it from being silent.
- **Treat the console's Send click as the approval of an inbox reply.** It would make the console the weaker
  surface for a customer-facing action.

## Consequences

- A ledger migration takes the next free version at build time: two decision columns and two tables, additive only.
  An older build ignores them, so a rollback is safe.
- After the build is live, an open console tab needs one fresh page load (a new bundle and a new token). Until
  then its actions are refused, with a message that says so.
- Every escalation shows on both surfaces, including the ones from console-started sessions on Telegram.
- Telegram's separate "✅ answered — resuming" message goes. The card itself shows the answer and its surface.
- A resumed project runs on the surface that owns the decision's home chat, detached from the press, so a long
  resume never holds the next button press.
- Telegram tool cards keep ADR-0058's behaviour: they leave the chat when the call ends, so they do not show who
  stopped the call. The console's line and the journal do.
- A built change is not live until the operator restarts Neo (ADR-0054).
