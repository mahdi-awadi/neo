# Neo: where it stands and what comes next (6 Nov 2026)

> A status report and a roadmap for you, Neo. It is **not a build plan: do not Execute this file.**
> Each step in section 4 becomes its own order, with its own size and, when needed, its own plan card.
> Checked read-only on 6 Nov 2026 at about 15:00 UTC: `dev` at `f41c805`, the live ledger
> (`data/ledger.db`), the code, the plans and specs. "(not verified)" marks what I could not check.

Words used here:
- **Running build**: the code the engine runs now, recorded once at boot.
- **Built on dev, not live**: committed on this server, but not running yet. It goes live at the next reload.
- **Reload**: your `/reload`. A gentle restart: running sessions finish their step, then resume.
- **Order size** (ADR-0072): quick (a small fix), standard (a few files, tests first), big (a full plan
  that waits for your Approve & build).

## 1. Where Neo stands

### 1.1 The running build is `bf45749` (checked)

- The engine writes a boot record at each start (`engine_boots` in the ledger). The newest one:
  06:15:04 UTC today, commit `bf45749`, branch `dev`, Agent SDK 0.3.316.
- The daemon (pid 2763408) started at 06:15:02 UTC, so the record is its own.
- The engine's own "restart-gated" item #117 agrees: "20+ commits after the boot (bf45749)".
- The ledger is at version 18.
- The old belief "the running build is `0a78705`" is out of date: that was the 2 Nov boot. The header of
  the world-class plan (line 7) still says it.

### 1.2 Live now (each checked with `git merge-base --is-ancestor <sha> bf45749`)

- Opus lead + Sonnet implementer (ADR-0083, `6efae1c`): the strong model plans and checks, a cheaper model
  writes each step. Live since 06:15 today. A memory note that says "not live" is stale.
- A Codex writer conflict holds that project's queue (ADR-0082, `f802e72`).
- Every push or CI run needs your fresh OK (ADR-0080/0081: `e013d48`, `68e2eb6`, `bd15eea`). GitHub branch
  protection is optional (ADR-0079, `ce8b4e6`).
- Codex workspace grants, planner and read-only side lanes (ADR-0074 to 0078, up to `0a78705`).
- All older work, for example order sizes (ADR-0072, ledger v18), task history (ADR-0067), disk guard (ADR-0068).

### 1.3 Built on dev, not live: the 87 commits after `bf45749` (head `f41c805`)

| Work | What it does, in plain words | Commits | Ledger |
|---|---|---|---|
| W0 (ADR-0084) | One safe runner for every command the engine runs; token counts on each result; a read-only metrics tool | `ea2873f`, `1a64ccf`, `7632a25` | none |
| W1 "verified done" (ADR-0085) | The engine, not the worker, decides "done": it runs the project's own checks on the final commit, in a clean copy | `3b1d8df` to `316b8df`; review fixes `b450b4f` | v19 |
| W2 "find the bug" (ADR-0086) | A bug fix first names a suspected cause, then proves it with a test that fails before the fix and passes after; incidents; safer loops | `adace64` to `eaea06d`; review fixes `4e3421c`, `7c3838d`, `02637f4`, `9f9f667` | v20 |
| ADR-0088 | While a worker runs, its plan edits update one Telegram card, not a new file per save (#1185) | `74163d7` | none |

W1 and W2 are switched off by default. One exception: a loop created after the reload starts in
"observe" mode (it reads and reports; it changes nothing until you tap "go live").

### 1.4 Half done

- **W2:** 30 of 33 tasks. T30 (loops may ask you a question) waits on decision 4. T31 and T32 (read logs
  and error reports from the live servers) wait on decision 5. ADR-0087 is still "proposed". Note #889
  asked the main session at 14:35 to send you these cards; it is not delivered or answered yet.
- **W1/W2 rollout** has not started: Neo has no `.neo/checks.json`, and `config.json` has no verify keys.
- **Sent files in the console** (ADR-0073, proposed): 0 of 53 steps. Only its first test exists
  (`184b7be`, 2 Nov), and that test breaks the type check.
- **Task history** (ADR-0067) is live, but search is keyword-only: the embedder has been down 8 hours (#886).
- **GitHub:** `dev` is 95 commits ahead (`origin/dev` = `origin/main` = `ce8b4e6`). Nothing is pushed (ADR-0081).

## 2. Problems

### 2.1 Felt today, most painful first

1. **Plan-card spam.** 150 plan files went to Telegram today: 103 from eticket-v3 (one plan reached
   version 53) and 45 from neo. The fix is built (ADR-0088). It goes live at the reload.
2. **Approve & build misfires in three ways.**
   - *Lost:* in gold you approved plan #3742 (gram amounts in the transactions list, todo #1189) at 13:51
     and plan #3747 (the purchase-success message, todo #1190) at 13:54. Both went to "done" within
     3 seconds with 0 steps ticked. No gold commit exists after 13:45 on any branch, and no new gold
     session or todo started after 13:54. Both approvals took the "resume the worker that wrote it" path
     (`src/engine/plans.ts:815-822`; the events say `resumed: true`). For #3742 that session was already on
     the next order (#1190); for #3747 its run was ending. Where each approval was lost is not verified.
   - *Doubled:* your taps on the W1 and W2 cards (13:03, 13:48) queued #1187 and #1191. They reached the
     live session at 14:27 and 14:29, after both phases were finished. A plan file with no checkboxes never
     counts as finished (`src/engine/plan-execute.ts:88`); W1 and W2 tick their tasks in their specs.
   - *Refused:* seven taps on eticket-v3 plans #3485 and #3579 got "busy" and queued nothing.
3. **Small jobs become "big" and wait for you.** gold #1190 was quick. The worker ran
   `sed -i … package.json` while its shell was inside `ui/`. The size guard read this as a *new*
   `package.json` at the project root, so the "new module" rule (`src/engine/order-size.ts:141-142`) moved
   the order to big, and the worker stopped to write a plan. The real file was `ui/package.json` (a
   version bump); its rule (`deps`, `:145-146`) only gives "standard".
   Root cause: the guard starts every shell command at the project folder (`src/engine/size-guard.ts:306`,
   and `:285` marks a missing file as new), because the governor hook passes only the tool and its input
   (`src/engine/session-runner.ts:623`). The SDK sends the shell's real folder as `cwd`
   (`claude-agent-sdk/sdk.d.ts:178`), but nothing reads it. The project fence and the W1 held-out fence
   read shell paths the same way (`src/engine/governor.ts:102`, `:195`): a `cd` in one call followed by a
   relative write in the next call is judged at the wrong place.
4. **Some sessions cannot ask you.** This /home/neo session had no `ask_operator` tool, and the built-in
   question tool was refused, so it left note #889 for main. Only Telegram connects the decision poster
   (`src/frontends/telegram.ts:537`); the web console does not (`src/daemon.ts:730`, running build `:698`).
   So a session opened from the console cannot send you a card. (Code checked; that this session came
   from the console is likely, not verified.)
5. **Work waits behind your open session.** eticket-v3 #1184 (one passenger per ticket page) has waited
   since 06:42 behind live eticket-v3 sessions (one resumed at 06:17, the current one opened at 11:14).
   A plan for the same problem, `2026-11-06-ticket-one-page-per-passenger.md` (97 of 144 ticked), came
   from a live session today, so #1184 is likely a duplicate (not verified).
6. **The card pile.** 10 open decisions: one for the dropped reach plan (8d4a1699), two "write outside the
   folder" approvals from 4 and 6 Oct (5 reminders each), three eticket plan cards from 2 and 3 Nov, and
   four real questions (prod-ops test-server access, 7 GB of old caches, old eticket accounting entries,
   the gold price feed). Also 59 open note requests.
7. **Neo's own loops starve.** A loop is skipped while any /home/neo session is open, idle ones too. The
   nightly security, docs and error sweeps did not run on 6 Nov. disk-cleanup and waiting-sweep last ran
   on 5 Nov at about 23:00. (The disk guard in the heartbeat still watches the disk: 84 % used.)
8. **The checks are not green on this server**, so W1 cannot be switched on for Neo yet:
   - type check: `tests/file-kind.test.ts:2` needs `src/engine/file-kind`, which does not exist (`184b7be`);
   - 10 size tests fail only here. An empty folder `/tmp/.git` (since 1 Nov 16:03) makes `hasDotGit`
     (`src/engine/commit-finish.ts:87-92`) treat every test folder under /tmp as a broken repository.
     With the temp folder outside /tmp, all 56 pass (checked);
   - `tests/tools-for.test.ts:204`: the dispatch preamble is 6,724 characters; the limit is 6,500;
   - `tests/telegram-project.test.ts:75` failed 2 of 6 runs at load 35 to 44 and passes otherwise. It is a
     timing race in the test, not a W2 logic error (W2 `e46dbe9` added incident counts on that path).

### 2.2 Risks you do not feel yet

- **Old engine, new ledger.** Until the reload, a tool from the new code that opens the live ledger
  upgrades it to v20 under the v18 engine (evidence below). The hourly waiting-sweep does this as soon as
  no /home/neo session is open: it runs `bun tools/threads/sweep.ts check` from this checkout. The change only adds
  tables and columns, and a backup copy comes first, but reload before it happens.
- **Customer work in your session.** A customer-driven brief can still go into your live session. The
  session is only marked, not fenced (`src/engine/dispatch.ts:759`, `:822`, `:825`). Open since 30 Oct.
- **One copy.** The 95 commits, including the running build, exist only on this server. Neo's repository
  has no GitHub workflows, so a push starts no CI. It still needs your OK.
- **Search.** History search stays keyword-only until the embedder runs (#886). The shared-Qdrant key
  (note #547) was not re-checked.

```text
Evidence kept in a code block (its file name holds a word the plan gate reacts to):
src/engine/ledger-migrations.ts:662-690  opening the ledger upgrades it to the newest version, after a backup copy
```

## 3. Recommendations

### 3.1 The world-class plan, W3 to W8

First a pause: start no new phase until Neo has run one week of W1 in "observe" mode (steps 11 and 12).
New gates on top of gates that nobody has measured are guesswork.

| Phase | Advice | Why |
|---|---|---|
| W3 Own the PR | Keep, but narrow it and move it after W5 | 18 of the 20 open PRs are dependency bumps. Agent PRs are rare, because each push needs your OK |
| W4 Efficiency | Move up: the next phase | Token savings you can measure; no more double counts of resumed sessions; a stable brief start also ends the preamble-limit fights |
| W5 Act across hosts | Keep, after W4 (decisions 6, 7) | Safe releases to eticket's live servers through tools the engine owns; replaces the prod-ops SSH exception (ADR-0070); absorbs the Codex prod-launch grants plan |
| W6 Cross-project | Keep, later; join 6.1 to 5.1 | One registry for projects and their environments, not two |
| W7 Index the why | Pull 7.5 forward; cut 7.4 | Write-protecting CLAUDE.md, MEMORY.md and `.claude/` is cheap safety. codebase-memory and grep already cover a code index (ADR-0067 refused a second search store) |
| W8 Optional | Keep parked (decision 8) | Parallel main work only when you want it; join 8.3 (company layer) with MVP Phase 4 (the board) |

Note: ADR-0088 is now used, so the numbers of the ADRs planned for W3 and later move up by one.

### 3.2 The other open plans in docs/superpowers/plans

| Plan | State (checked) | Advice and reason |
|---|---|---|
| 2026-10-31 sent-files-in-console (ADR-0073) | 0/53; its first test breaks the type check | Keep. Build its first piece (`file-kind.ts`) now, for green checks. Renumber its ledger step before the rest: W1 and W2 took v19 and v20 |
| 2026-10-29 task-history-search | 19/20; the live check is open | Keep. Start the embedder, then finish step 20 |
| 2026-11-02 optional-github-protection | 4/6 | Close after your next approved push; the rule itself is live (ADR-0079) |
| codex-planner-parity (8/9), codex-queue-side-lanes (6/7), codex-project-routing (boxes not ticked), codex-worker-workspace-grants | in the running build (`f8e8432`, `0a78705`, `f68feef`) | Tick and close. The first two had only the "restart" box open; routing is not re-checked step by step |
| 2026-11-01 codex-external-mcp-capabilities (ADR-0075) | design only | Park. Claude is the selected worker (`worker_sdk_provider` = subscription) |
| 2026-11-02 Codex prod-launch grants (ADR-0076) | design only | Cut, and fold into W5: release tools the engine owns serve both SDKs |
| 2026-09-06 claude-app-feature-parity | 0/27, waiting since October | Cut. PR watching is W3, many hosts is W5. Keep "Agent View" only as an idea, if you still want it |
| 2026-10-04 neo-research-improvements | plan only | Close: the world-class plan replaced it (its own table maps P1 and P3 to P8). Keep P0.1 (one approval board), P2 (morning brief), P5.1 and P5.2 as backlog lines |
| 2026-07-23 memory-phase2 (built, off), 2026-10-06 one-project-memory (step 1 built) | wait on one choice | Join W7, decision 9 |
| 14 plans from June to October | built (per `docs/HISTORY.md`); boxes never ticked | Tick them in one docs pass (not re-checked step by step) |

Dropped or parked by you, so not recommended: the reach-layer plan
(`2026-10-27-neo-reach-layer-infinity.md`, dropped; its approval card 8d4a1699 is still open) and the
shared-browser memory plan ("not now"; file not located). MVP Phase 3b (the Gemini customer path) stays deferred.

## 4. The full plan, in order

Size = order size (ADR-0072). "You" = it needs your decision, tap or action. D1 to D5 are in section 5.

| # | Step | Size | After | You |
|---|---|---|---|---|
| 1 | **Reload.** W0, W1, W2 and ADR-0088 go live. The ledger goes v18 to v20 after a backup copy (`data/ledger.db.bak-v18`; 67 GB free). Pick a moment when your eticket-v3 session is not in the middle of a database change | quick | none | Yes (D1) |
| 2 | Check the reload, read-only: boot record `f41c805` or newer; `/gated` shows nothing waiting; ledger v20; no new engine faults; item #117 closes; one card per plan while a worker runs; `/verify`, `/incidents` and `/loop` answer | quick | 1 | No |
| 3 | Clear the pile: close 8d4a1699, the two October approvals and the three eticket plan cards; keep or cancel #1184; re-send gold #1189 and #1190 as new orders (approved, never built); answer note #889 (D3, D4) | quick | 1 | Yes (taps) |
| 4 | **One shell-folder fix** for the size guard, the project fence, the held-out fence and the cause gate: use the `cwd` the hook receives. First prove on the real CLI that `cwd` follows `cd`. Tests: `cd ui`, then `sed -i … package.json` gives `ui/package.json` and "standard"; a `cd` into another project, then a relative write, is fenced | big (governor) | 2 | Approve its plan |
| 5 | **Approve & build does exactly one thing:** an approval that meets an ending run starts a new run, never a lost message; a plan is never "done" with steps open; a plan with no checkboxes takes its progress from its spec; "busy" names the session and offers "run after it" | standard | 2 | No |
| 6 | **A question card from every operator session:** connect the decision poster to the web console. A test proves customer paths still never get it | standard | 2 | No |
| 7 | **Customer briefs stay out of your sessions:** a customer-driven brief that meets a live operator session waits, or starts its own fenced session | big (customer firewall) | 2 | Approve its plan |
| 8 | **Green checks on this server:** remove the empty `/tmp/.git`, and make `hasDotGit` ignore an empty `.git` (test first); build `file-kind.ts` against its tests; bring the preamble under 6,500 by moving text (an ADR only if the limit must rise, plan decision 11); fix the race in the dashboard test. Then `bunx tsc --noEmit` and `bun test` pass | standard | 2 | Yes: OK to build `file-kind.ts` (its plan asks for approval) |
| 9 | If D3 = yes: build T30 (loops that you switch on may ask you a question) | standard | 2 | D3 |
| 10 | Prepare Neo's rollout in one batch. Commit `.neo/checks.json` (setup `bun install --frozen-lockfile`; checks: type check and tests, with a test timeout that passes under load). In `config.json`: `verify.projects.neo.mode: "observe"`, `noProgress`, `verbatimOrder`, the W2 loop settings, `bisect.guard`. Move the security sweep to a script-only loop (its job is one command), so a busy /home/neo cannot starve it; do the same for disk-cleanup and waiting-sweep where their work allows | standard | 8 | D2 |
| 11 | **Second reload** (steps 4 to 10 go live; config is read at boot). Then `/verify policy neo` and tap Accept | quick | 4 to 10 | Yes |
| 12 | One observe week on Neo: read the 🔎 lines, `/usage` and `bun tools/metrics-snapshot.ts`; count "claim differs from verdict" and false failures; fix what they show | quick (daily report) | 11 | No |
| 13 | W2 on Neo, in observe: `reproduce` in Neo's checks, `verify.projects.neo.bug`, `whatChanged`, incidents from engine faults, `/loop incident-actions on`, `/loop error-sweep on`. Batch it with the next reload | quick | 12 started | D2 |
| 14 | Enforce on Neo. Then eticket-v3: write and accept its checks, observe one week, enforce. Then the other projects in your order (W1 spec §13, W2 spec §14) | quick per project | 12 clean | D2 |
| 15 | Docs pass: fix the stale lines (the plan header, the memory note), tick the built plans, give one of the two ADR-0067 files a new number | quick | none | No |
| 16 | Push `dev` to GitHub once, as a copy off this server | quick | 2 | Yes (fresh OK, ADR-0081) |
| 17 | Start the history embedder (`bun tools/history/install.ts`), then finish task-history step 20 | quick, then standard | 2 | Yes |
| 18 | If D4 = yes: install the chosen log and error tools (a release to servers, with its own OK), then T31 (filtered read-only log tools) and T32 (error-tracker source) | big | 14 | D4, then OK |
| 19 | W4 efficiency, with its own spec and plan | big | 12 | Approve its plan |
| 20 | W7.5: write-protect CLAUDE.md, MEMORY.md and `.claude/` on autonomous paths | big (governor) | 4 | Approve its plan |
| 21 | W5 act across hosts (decisions 6 and 7) | big | 19 | Yes |
| 22 | W3 own the PR, narrowed | big | 21 | Approve its plan |
| 23 | W6 (one registry with W5) and the rest of W7 (decisions 9 and 10); W8 only after decision 8 | big | 21, 22 | Yes |

Steps 4 to 10 can be built side by side: they touch different files. If step 4 or 7 waits for your
approval, do not hold the second reload for it.

## 5. Decisions for you

1. **D1. Reload now?**
   (a) Now, at a safe point in your eticket-v3 session: the spam stops today, and the old-engine/new-ledger
   risk ends. (b) Tonight, when no session runs.
   **I recommend (a).**
2. **D2. Switch on "verified done" (W1), Neo first?**
   (a) Neo in observe for one week, then enforce; then eticket-v3 the same way. (b) Neo and eticket-v3
   together in observe now. (c) Not yet.
   **I recommend (a):** after step 8 Neo's checks are green, and one week of numbers shows whether the
   gate helps before it can block your work.
3. **D3 (plan decision 4). May a scheduled loop ask you a question?**
   (a) Yes, only loops you switch on. (b) Yes, all loops. (c) No, as today.
   **I recommend (a):** loops stop skipping silently, and you keep control of the extra cards.
4. **D4 (plan decision 5). May a worker read filtered logs and error reports from the live servers, and with which tools?**
   (a) Yes, per project, on Grafana + Loki + Tempo with GlitchTip: lighter, and it can grow piece by piece.
   (b) Yes, on SigNoz with self-hosted Sentry: all in one place, much more memory. (c) No, dev data only.
   **I recommend (a), with one condition:** the filter passes only structured fields (error type, stack,
   route, counts), never text a customer typed, because customer input must never reach Claude. Build it
   after the observe week.
5. **D5. Which phase comes next, after the rollout?**
   (a) W4 efficiency, then W5, then W3. (b) The approved order: W3, W4, W5.
   **I recommend (a):** W4 saves tokens on every order now, and W3 serves PRs that agents rarely open
   while every push needs your OK.
