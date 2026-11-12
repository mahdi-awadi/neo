# Neo: the best-in-class plan (12 Nov 2026)

> A research result and a program plan for you, Neo. It is **not a build plan: do not Execute this file.**
> Each step in section 6 becomes its own order, with its own size and, when needed, its own spec and plan card.
> Checked read-only on 12 Nov 2026 at about 21:00 UTC: running build `06f0132` (booted 11 Nov 15:37 UTC),
> `dev` at `410efa8`, ledger version 30, Agent SDK 0.3.316, worker provider Claude subscription.
> The evidence, with every number and source: [`docs/research/2026-11-12-best-in-class-research.md`](../../research/2026-11-12-best-in-class-research.md).
> No code, config, loop or setting changed for this plan.

Words used here:
- **Direct session**: a Claude Code session that you open yourself in a terminal. Neo does not launch it.
- **Input side**: the tokens a model call reads (fresh input + cache read + cache write).
- **API-equivalent**: tokens priced at the API list price. The subscription does not bill this. It compares weights.
- **Golden set**: a fixed list of real past orders that Neo runs again to compare two harness versions.
- **Helper**: a subagent that a session starts. A **fork** is a helper that copies the full context of its parent.

## 1. The short version

Neo's engine is already rich. All phases W0 to W8 of the world-class plan are in the running build. The
research shows that the distance to "best in class" is not more engine features. It is these six facts:

1. **Nobody meters the whole subscription.** Neo counts only its own workers. On 12 Nov, direct sessions
   used 2,043M of 2,522M tokens (81%). One session started 17 forks of a 564k-token context to draft
   plans: 795M tokens in about 45 minutes. That is about one fifth of a week, by the first calibration.
2. **The quality gates are built and mostly off.** In 14 days, 653 of 668 results had no claim and no
   verdict. The engine ran 5 verifications. None passed. Bug flow, incidents, PR ownership, deploy
   tools, change-sets and replay have 0 rows.
3. **Neo has no golden set.** The replay tool never ran. So each tuning change (model, effort, rules) is a
   guess, and a token cut can lower quality with no alarm.
4. **A few waste patterns hold most of the tokens inside Neo.** Polling loops (16%), leads above 200k
   context (18%), a planner at the highest effort (16%), search helpers on Opus at `xhigh`, unused tool
   schemas, large instruction files.
5. **Memory grows but does not improve.** History search is keyword-only since 6 Nov. The memory-tidy
   loop is off. The index holds stale lines.
6. **Work that is not code has no order kind.** Research, documents, sheets and data work have no
   profile and no check.

The plan in one line: **measure all of it, prove quality with a golden set, switch on what is built, cut
the measured waste, then add new kinds of work on the same gates.**

What Neo is when this plan is done: you send any order. The company gives it a kind and a size. The
engine prepares the context. The cheapest model that passes the check does the work, with small helpers.
The engine grades the result against items agreed before the work started. At night Neo replays its
golden set, cleans its memory and reads its own traces. You see one pace line a day and only real
decisions.

## 2. What the numbers say

| # | Finding | Number | Research section |
|---|---|---|---|
| 1 | The week 5–12 Nov | 9,208M tokens: Neo workers 7,006M, direct sessions 2,202M (almost all on 12 Nov) | 1.1 |
| 2 | Before the 11 Nov efficiency release | Neo workers used 2.0 to 2.6 billion tokens on a full day, 65% to 80% above 200k context. The weekly limit reached 99% on 8 Nov and refused work for about 27 hours | 1.1 |
| 3 | After the release | Neo workers use 0.1 to 0.5 billion a day, 5% to 19% above 200k | 1.1 |
| 4 | Forks of a large session | 890M tokens on 12 Nov, all above 200k | 1.2, 1.3 |
| 5 | First calibration. Analysis for this plan only: the engine keeps to reported shares and tokens (ADR-0090 §6) | 1% of the week ≈ $20 API-equivalent ≈ 60M tokens of the Opus and Sonnet mix | 1.4 |
| 6 | Cost inside Neo | cache reads 44%, cache writes 33%, output 23%. Opus is 81% | 1.5 |
| 7 | The meter is blind | The SDK gives the weekly percent only at the warning level. 59 of 130 samples have no number | 1.4 |
| 8 | Verified done | 5 verifications, 0 passed. Of 4 `ready` claims the engine confirmed 0 | 3 |
| 9 | Order sizes | 14 days: 348 of 391 done todos were big, 245 by default. Since 11 Nov each new todo has a size | 4 |
| 10 | Plan cards | 515 cards for 206 plans. 105 dropped. 45 "busy" refusals | 4 |
| 11 | Loops | Two loops did not run on 12 Nov after 04:00, cause not known. Three loops end at max iterations (30M, 13M and 0.5M tokens in 7 days) | 2, 4 |
| 12 | Trust | 7,106 risky shell calls passed with no human in 14 days | 4 |

## 3. The goal, in numbers

"Best in class" for Neo means these measures. The targets are my proposals. The golden set sets the
real baselines in the first two weeks.

| Measure | Today | Target |
|---|---|---|
| Traffic that the meter sees | 20% on 12 Nov (Neo workers only) | 100%, per hour, per session |
| Weekly allowance | 99% on day 3, then refused. No projection | No refusal. A projected share each day. 15% left for you at each reset |
| Code orders with an engine verdict | 15 of 668 in 14 days. 0 passed | 80% on the five busiest projects |
| Golden set | none | 30 orders. "3 of 3 pass" rate each week |
| Tokens per verified order | not known | Baseline in week 2. Then 35% less at the same pass rate |
| Worker input above 200k context | 19% (12 Nov) | under 5% |
| Plan cards per plan | 2.5 | 1.2 or less |
| Decisions open more than 48 hours | 11 | 0 outside one daily digest |
| History search with vectors | off since 6 Nov | on, with an alert inside one hour |
| Kinds of work with an engine check | code only | code + research, documents, sheets and slides, data |

## 4. Rules for this plan

1. **Measure first.** A change to the rules, a model, an effort level, the tools, the skills or a context
   limit ships with a golden-set result. No result, no change.
2. **Switch on before you build.** A feature that is built and off counts as not done. "Done means live"
   (ADR-0054) now also means "on and proven".
3. **Spend intelligence where it pays.** Small context first. Then the cheapest model that passes the
   check. A stronger model comes in only on evidence: a failed gate, a risk rule, your order.
4. **A fresh context beats a copied context.** A helper gets a brief and paths. It never gets a copy of
   a large session.
5. **AI decides, code enforces.** Unchanged. Every new gate is deterministic and fails closed.
6. **Remove what does not pay.** A rule, tool, loop or helper that shows no value on the golden set leaves.
7. **The baseline holds.** Each new number is a config knob. Each new UI text goes in the AR and EN
   catalogues, with numbers left-to-right. Each real decision gets an ADR with the rejected options.

## 5. Three ways to do it, and my pick

| Way | What it is | Why not, or why |
|---|---|---|
| A. Build the missing abilities first | Research mode, document kinds, sandboxes, more agents | It adds surface while quality is not measured. The audit shows eight built phases with almost no use |
| B. Cut tokens first with broad limits | Lower effort everywhere, smaller models everywhere | Claude Code's own postmortem shows that this lowers quality. Without a golden set nobody sees the loss |
| **C. Measure, prove, switch on, trim, extend** | Meter and golden set first. Gates on, project by project. Each token cut proven by replay. New kinds of work on the same gates | **My pick.** The first steps are cheap scripts. Each later step has a proof. It protects quality while it cuts cost |

You gave me the "how", so I go with C. Say so if you want a different order.

## 6. The plan

Sizes are order sizes (ADR-0072). "You" = it needs your decision, tap or action. D1 to D7 are in section 9.
Every step is built test-first on `dev`, committed locally, and is "built on dev, not live" until your reload.

### P0 — See the whole subscription and pace it

| # | Step | Where | Proof | Size | You |
|---|---|---|---|---|---|
| 0.1 | **Meter the direct sessions.** A script-only loop reads the transcripts of direct sessions (entry point `cli`) each hour: tokens per session, project, model and helper kind (main, helper, fork). No model call. Neo's own workers stay in the `spend` journal, which already books them. My pick: direct sessions enter the same journal with the source `direct`, so there is one book (ADR in 0.4) | New `tools/usage/meter.ts` on the scan of `tools/claude-token-audit.ts`. Loop `usage-meter` through `tools/create-loop.ts` | Its totals for the direct sessions of 12 Nov equal research section 1.3. A fixture test | standard | reload |
| 0.2 | **The real percent.** Today Neo stores only the `seven_day` event, and it has no number below the warning level. The SDK has an experimental usage request (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`, with `skipBehaviors: true`). It returns the 5-hour and 7-day windows, the per-model windows (for example Fable) and extra usage, with no model call. Read it on an open session each hour, behind one adapter, because the API is not stable. Second source: the status line of a direct session receives `rate_limits`, so its script writes them to a file that the meter reads | `usage.ts`, `session-runner.ts` (`sdk.d.ts` lines 3131-3150 and 4407-4500), `~/.claude/statusline-command.sh` | A probe in `tests/sdk-live/` prints the week and the Fable numbers. The answer goes in `docs/sdk-notes.md` | standard | — |
| 0.3 | **Pace line and alerts.** `/usage`, the console header and the daily brief show the reported share of the week and the share gained in the last 24 hours. They also show the days left and the share at reset if the last 24 hours repeat. A second line gives the part of Neo workers, the part of direct sessions and the top three sessions. All numbers are reported shares and tokens, never dollars and never a window size (ADR-0090 §6). Alerts: the projected share passes 100%. One session passes a token-per-hour limit. A helper starts above 200k context. The Fable week passes 70% | `commands.ts`, `dashboard.ts`, the secretary brief. Knobs under `usage.*` | The 12 Nov transcripts, replayed through the meter, raise the fork alert inside one hour | standard | — |
| 0.4 | **Design step.** One ADR that amends ADR-0090 §6 and §7: direct sessions enter the book, the guard gets a weekly pace rule, and the projection uses reported shares only. New terms in `CONTEXT.md` | `docs/adr/`, `CONTEXT.md` | The ADR names the rejected options (a second table, a window-size estimate, dollars) | quick | read it |
| 0.5 | **Pace the background work.** `spend.windowGuard: "enforce"` plus the weekly pace rule of 0.4. Loops, replay and memory work run only when the week is on pace. Your own messages always run. It needs 0.2, because today the share has no number below the warning level | `budget.ts`, `spend.*`, `subscriptionInteractiveReservePct` | A fixture week above pace holds a loop and never holds an interactive order | standard | reload |
| 0.6 | **A guard for direct sessions, off by default** (D1, answered). A PreToolUse hook script refuses a `fork` helper when the session is above a context limit, and names the cheap way. The config switches it on (`usage.directGuard`, default off) and sets the limit. With the switch off, the script does nothing. The script also does nothing in a Neo worker: workers load the user settings (`session-runner.ts:884`), and the engine governs them. The install into `~/.claude/settings.json` is a documented step for a person who wants the guard. `~/.claude` is a protected surface (ADR-0094), so Neo never installs it itself | The hook script in `tools/usage/`. The knob in `config.ts` and `docs/CONFIG.md` | With the knob off, a fork passes. With the knob on, a direct probe session above the limit gets the refusal text, and a Neo worker sees no change | quick | answered |
| 0.7 | **The cheap fan-out.** One skill for direct sessions and the same recipe for Neo orders. The lead writes one brief file: facts, paths, the output format. Each writer is a fresh helper on Sonnet or Opus that reads the brief. Each returns a file path and a summary under 2,000 tokens | `~/.claude/skills/fanout/`, written with `superpowers:writing-skills`. A card in `docs/tools/` | Three of the 17 plan parts of 12 Nov, done again this way, use under 25% of the tokens per part | standard | — |

### P1 — Prove quality: a golden set, then the gates on

| # | Step | Where | Proof | Size | You |
|---|---|---|---|---|---|
| 1.1 | **Green checks on this host.** `hasDotGit` already ignores an empty `.git` (`commit-finish.ts:89-102`, checked 12 Nov). So: run the type check and the full suite, correct what fails, and get the first passing verification on Neo. Remove the empty `/tmp/.git` (created 8 Nov) | the failing tests, the host | `verifications` holds a `pass` row for a neo order | quick | — |
| 1.2 | **Golden set, version 1.** Real finished orders. Each entry: the base commit, the order text, and the tests that the real change added, kept away from the worker. This needs new replay code. Today an entry needs a recorded verdict (`replay.ts:57-63`), and almost no order has one. The held-out suite is per project, not per entry (`verify-producers.ts:173`). So: an entry builder that works from git history, a held-out overlay per entry, and one ledger migration for `replay_entries`. Start with 12 neo orders. Add eticket-v3, gold, waselni and mirshad as their checks exist (1.5), up to 30: 10 quick, 12 standard, 8 big | `replay.ts`, `tools/replay.ts`, `ledger-migrations.ts`, `run_commits` | For each entry the kept tests fail on the base commit and pass on the real commit | big | approve its plan, read the list once |
| 1.3 | **Replay each night, on a budget.** A rotating part of the set, 3 runs per order, in worktrees, only when the week is on pace | `replay.enabled`, the admin `/replay run`, a loop with a script gate | `replay_runs` rows. A weekly table: one-run pass rate, "3 of 3" pass rate, tokens per verified order by size, minutes, interventions | standard | D2, reload |
| 1.4 | **The change gate.** A change to `standing-rules.ts`, a model or effort profile, the tool list, the skill list, a context limit or the SDK version carries a before-and-after replay table. The gate starts when 1.3 gives its first baseline. Until then a P2 step can go live only if it removes a thing with no recorded use (2.7), or if it is not worker behaviour (2.10, 2.14, 2.15) | A docs rule and `tools/replay.ts compare`. ADR-0091 already asks this for the carrier switch | A commit that changes `standing-rules.ts` with no replay id fails a docs check | standard | — |
| 1.5 | **Checks for the next four projects.** `.neo/checks.json` for eticket-v3, gold, waselni and mirshad: setup, checks, a fast mode, failures-only output. `verify.projects.<p>.mode: "observe"` for one week, then enforce. Neo first | one quick order per project | Per project: 20 verdicts, the rate "claim differs from verdict", no false failure in the last 10 | standard each | accept each policy |
| 1.6 | **No silent end.** With verify on, a run that ends with no `report` shows "unreported" in the result line and in the project scorecard | `dispatch.ts` settle path (W1.3) | 0 unreported in one week on enforced projects | quick | — |
| 1.7 | **Agree on "done" before the code** (standard and big). The first step writes the acceptance items and how each is checked. The engine stores them on the todo and grades against them | `project_todos.acceptance` (W1.9), a small `acceptance` tool | In enforce mode an order with no items cannot claim `ready` | standard | — |
| 1.8 | **A tester that uses the running app** (kinds `ui` and API). A helper with a fresh context, on Sonnet, drives the app with Playwright against the acceptance items. It returns pass or fail per item, with captures in AR and EN | A new `tester` agent definition. The W1.5 `ui` profile | On 5 golden UI orders with a planted defect, the tester fails the right item | standard | — |
| 1.9 | **Review that is measured.** Record for each reviewer finding whether a later commit fixed it. For big orders on auth, money or migrations: three reviewer runs on Sonnet with the diff in a different order. Keep what two runs share | `goal.ts` judge profile, `verifications.findings` | The fix rate per reviewer profile in `/usage`. Replay shows no loss | standard | — |

### P2 — The token diet inside Neo

Each step passes the golden set before it goes live. Step 1.4 names the few exceptions. Base: 505M
tokens since the 11 Nov release. The shares overlap.

| # | Step | Measured base | Change | Size |
|---|---|---|---|---|
| 2.1 | **Wait without polling** | 549 poll calls, about 83M (16%) | Replace "POLL in FOREGROUND steps under 90 s. No Monitor" (`standing-rules.ts:139-142` and `:221`). New rule: start the long command in the background, keep working, and when nothing else is left, end the turn. The SDK wakes the session when the task ends (`docs/sdk-notes.md` K.3). The engine keeps the run open while a background task lives (`session-runner.ts:2071`, live since `0cd3b47`). This amends ADR-0055, which chose polling before the wake was proven. First a live probe proves the wake on a real dispatch run, a loop run and a helper. Codex has no wake, and the rules block is one text for both SDKs (ADR-0091, `project-loop.ts:96-101`). So the waiting sentence leaves the shared block and becomes one line per provider: amend ADR-0091 with ADR-0055. The bound for a task that never ends exists: `workerShell.bgWaitCeilingMs` (0 = no limit, by your order of 6 Nov). It stays your knob. Add a governor hint on the third `sleep` poll in a row | standard |
| 2.2 | **Leads stay under 200k** | 373 lead calls above 200k, 89M (18%). 12 big launches at 1M. The checkpoint armed 38 to 66 minutes after the lead passed 200k | D4. Config today can do one thing: `workerContext.bigTokens: 200000` puts every big order at 200k (`worker-profile.ts:160`). "1M for one order" is new code: a flag that you or the company set when the order launches, and an amendment to ADR-0108 §3. The window is fixed at launch, so a planner that needs 1M asks for a handoff to a new session. The lead commits each time a helper returns, so a safe checkpoint comes often. Try a 150k checkpoint on the golden set | standard |
| 2.3 | **Cheap search helpers** | `Explore`, `fork` and `general-purpose` on Opus: 368 calls, 36M. `Explore` and `fork` at `xhigh` | Ship a `searcher`: Haiku 5.5, low effort, Read, Grep, Glob and codebase-memory, no `CLAUDE.md`, a 100k compact window (Haiku costs 5× above 100k). Name it in the lead rule in place of `Explore` (`standing-rules.ts:42-45`). A governor rule refuses the `Agent` tool with `subagent_type: "fork"` on worker paths. It is deterministic and fails closed | standard |
| 2.4 | **Helpers without the long skill list** | The implementer and planner list 97 skills, about 30k characters, on each of 1,879 calls. The 28-skill filter covers the main thread only (ADR-0112) | The `skills` field of an agent definition preloads skills. It does not filter the list (`sdk.d.ts:65-67`). So first a probe: does a helper with no `Skill` tool still get the list? If the list goes, the implementer and the searcher lose the tool and carry their two or three rules in their own prompt. The planner keeps its skills | standard |
| 2.5 | **A planner with a limit** | 6 runs, 721 calls, 79M (16%). Opus at `xhigh`. Median 139 calls and 25 minutes | Give it the context pack (2.9) and paths with line ranges. Set `maxTurns`. Use effort `high` unless a risk rule fired. Judge by build results on the 8 big golden orders, not by plan length. D3 covers the plan rule | standard |
| 2.6 | **Implementer limits** | 29 runs, 1,158 calls, 100M (20%). The largest run 16M | `maxTurns` with a "what is still open" return. Remove its `Agent` tool. Smaller steps in the lead rule | quick |
| 2.7 | **Fewer tool schemas** | 14 built-in schemas = 51k characters on each main call. `Workflow` is 22k. In 14 days the ledger has no call of `Workflow` or `ReportFindings`, 7 of `ScheduleWakeup` and 21 of `ListAgents` | `disallowedTools` on worker paths for `Workflow` and `ReportFindings` now. Look at the 28 calls of the other two before a decision on them | quick |
| 2.8 | **Reads that stay small** | Read is not trimmed: 153 results above 8k characters, the largest 60.8k. One plan file read 18 times in one order. 165 Bash `grep`, `find`, `ls` calls in three orders | A whole-file Read above a size limit returns an outline and asks for a line range. A second Read of an unchanged file returns "unchanged". A hint to use Grep or codebase-memory, not Bash | standard |
| 2.9 | **Context pack** | leads use their first turns for search | Before launch the engine writes `.neo/scratch/context-pack.md`: the files that past orders on this topic touched (`history_paths`), symbols from codebase-memory, the last commits there, open notes, the checks to run. No model call | standard |
| 2.10 | **Lean instruction files** | waselni `CLAUDE.md` 1,245 lines. mirshad 339, prod-ops 256, eticket-v3 251, agent 251 | Bring each under 200 lines and link the rest. Turn on the `docs-audit` loop (script gate) so growth raises one item | quick each |
| 2.11 | **A lighter company session** | 248 calls at about 68k, 17M. 16 ToolSearch calls to load its own tools. Most turns use no tool | Sonnet for routing. Neo's own tools always loaded. A shorter agent `CLAUDE.md` and memory index. Proof: 50 past messages get the same routes | standard |
| 2.12 | **Cache hygiene** | cache writes are 33% of the cost | Turn on `excludeDynamicSections` with the `system` carrier after its paired replay (ADR-0091). Keep model and effort fixed inside a session. Alert when the write share of a session rises. Try `workers.<path>.subagentCacheTtl: "1h"` (15 of 33 helper gaps were 5 to 60 minutes) | standard |
| 2.13 | **The model ladder** | Opus is 81% of the cost. It comes from big leads and the planner. Quick and standard leads are already Sonnet | Try by replay on the 8 big golden orders: a Sonnet lead that only coordinates, with the Opus planner and the Opus reviewer, against the Opus lead of today. Try `advisorModel` for Sonnet leads at decision points (at most 3 calls per order, because each call reads the full transcript with no cache). Fable 5.2 only as a recorded step up after two failed gates or on your order. Haiku 5.5 for summaries | standard |
| 2.14 | **Loops on a budget** | 7 days: `waselni-store-readiness` 30M in 2 runs. `docs-sweep` 13M. `secretary` 21 runs. All of these ended at max iterations | A daily token cap per loop with a "paused at cap" line. Correct or stop the three loops | standard |
| 2.15 | **SDK update** | 0.3.316. npm has 0.3.322 or newer. 0.3.321 corrects a lost PreToolUse `ask` and dropped hooks | Update with the governor probes. Then one new baseline run | standard, reload |

### P3 — Never stuck, never lost

| # | Step | Measured base (14 days) | Change | Size | You |
|---|---|---|---|---|---|
| 3.1 | **Fewer plan cards** | 515 cards for 206 plans. 105 dropped. 45 "busy" refusals. 89% of done todos were big | Watch the big share (target under 30%). Plans in low-risk classes build with no card (D5) | standard | D5 |
| 3.2 | **Decisions that do not pile** | 11 open. The oldest from 22 Oct with 24 reminders | One sweep card now. After that, a decision older than 48 hours moves to one daily digest with no separate reminders | standard | taps |
| 3.3 | **Notes triage** | 192 open notes: 81 FYI, 78 requests, 33 findings | FYI notes close after 7 days. Old requests go to a weekly digest. Script only | quick | — |
| 3.4 | **Loops that run** | secretary and waiting-sweep did not run on 12 Nov after 04:00. The cause is not known. A busy skip is recorded and has a starvation alert. A throttle skip leaves no trace (`scheduler.ts:88`). Script-only loops already pass the busy check | Record each throttle skip with its reason. Then find why these two loops did not run, and correct that cause | standard | — |
| 3.5 | **Stuck sessions** | 133 `session_stuck`, 65 on neo in "working/waiting" | Step 2.1 removes the waiting class. For the others: one evidence line, then one consult run (W1.11) | quick | — |
| 3.6 | **Small faults** | `github_scan_error` 321, 319 from one repository with no upstream. Telegram 502 on caption edits ×6 | Record a permanent state once. Retry the caption edit with a delay | quick | — |
| 3.7 | **Prod rules that hold** | Trust passed 7,106 risky shell calls with no human. `policy_rules` has 0 rows | Seed deterministic rules for prod hosts and prod keys (W5.4): outside prod-ops they always ask, also in a trusted folder | standard | D6 |

### P4 — A memory that gets better, not bigger

| # | Step | Measured base | Change | Size | You |
|---|---|---|---|---|---|
| 4.1 | **Start the embedder** | 110 of 133 history searches ran keyword-only | `bun tools/history/install.ts`. The existing `history_degraded` item becomes an alert after one hour | quick | your step |
| 4.2 | **Memory tidy at night** | The neo index: 156 lines, 21 KB, 288 files, stale lines. The `memory-tidy` loop is off | A script compares each note with facts: is the named commit in the running build, does the file exist, is the todo closed. One Sonnet run proposes: correct, merge, archive. A note that facts replace is archived with no card. Other edits go on one card (ADR-0094, ADR-0100) | standard | taps |
| 4.3 | **Corrections become checks** | `corrections` has 1 row. `policy_rules` has 0 | Turn on the `corrections` review loop in observe. A proposal goes live only when two separate orders show it and the golden set does not get worse. A check or a rule row is better than prose | quick | taps |
| 4.4 | **Weekly trace review** | none | A script groups failed, slow and costly orders. One Opus run names the three top patterns with evidence and proposes orders. On pace only | standard | — |
| 4.5 | **Agent-ready scorecard** | Only neo has `.neo/checks.json` | Per project: `CLAUDE.md` under 200 lines, one start command with a smoke test, checks with a fast mode, failures-only test output, a current code index. Shown on the dashboard | standard | — |
| 4.6 | **Skills by use** | 28 skills on the worker list | A skill with no call in 30 days leaves the list. A new skill enters through the change gate | quick | — |

### P5 — Any task: kinds of work beyond code

Today `work_kind` has only code kinds (W1.5). Each new kind is a profile (model, tools, skills) plus a
check that the engine runs. The company sets the kind, as it sets the size today.

| Kind | The worker gets | Proof of done, checked by the engine |
|---|---|---|
| research | An Opus lead and parallel `searcher` helpers with WebSearch and WebFetch. A token budget (`workers.<path>.taskBudgetTokens`). Each helper returns a summary under 2,000 tokens with its sources | Each claim has a link. A script fetches each link. A judge with a fresh context compares a sample of claims with the sources. The report is a file |
| document, slides, sheet | The pdf, docx, pptx and xlsx skills, loaded for this kind only | The file opens and renders to PDF or PNG. No placeholder text. Sheet formulas compute. A tester looks at the render against the acceptance items |
| data | A read-only database tool and a script | A second run of the script gives the same numbers. The chart file exists |
| browser task | The shared browser and Playwright on your accounts | Before and after captures. A confirmation card before publish, pay or send |

| # | Step | Where | Size | You |
|---|---|---|---|---|
| 5.1 | Kind router: kind → skills, tools, model profile, verification profile | `verify-profile.ts`, `worker-profile.ts`. ADR-0112 skill lists per kind | standard | D7 |
| 5.2 | The research kind, with the link check and the sample judge | new profile, `searcher` from 2.3 | big | approve its plan |
| 5.3 | The document, slides and sheet kinds, with render-and-check | new profile, headless render tool card | big | approve its plan |
| 5.4 | The data kind | new profile | standard | — |
| 5.5 | The browser-task kind, with the confirmation card | governor rule, card action | big | approve its plan |
| 5.6 | Unchanged from the 6 Nov roadmap, in its order: W5 deploy tools on, W3 PR ownership on, the customer path (parked, decision #d26e6934), finance and board (its own product spec first) | — | — | as decided |

### P6 — Keep the harness small

| # | Step | Evidence | Size |
|---|---|---|---|
| 6.1 | At each model or SDK change, run the golden set with one piece off at a time: planner, reviewer, each rules paragraph. Remove what does not pay | Anthropic removed harness parts when newer models no longer needed them | standard, repeats |
| 6.2 | Parallel main slots (W8, dormant) only for independent orders, and only when the week is on pace | 20 agents on one code base gave the output of 1 to 3 | as decided |
| 6.3 | Preamble diet: each rule line names the failure it prevents. A line with no such failure in 30 days of traces leaves, through the change gate | Longer instruction files lower rule adherence | quick, repeats |

## 7. Order of work

| When | Steps | Reload |
|---|---|---|
| Days 1–3 | 0.1, 0.2, 0.4, 0.7, 1.1, 4.1. The spec and plan for 1.2. 0.6 after D1. This is where the largest saving starts: the direct sessions | none |
| Days 4–7 | 0.3, 0.5, 2.7, 2.10, 2.14, 2.15, 3.4. Build 1.2 (neo entries) and 1.3. Probes for 2.1 and 2.4 | **Reload 1** at the end |
| Week 2 | The first golden-set baseline on the build of reload 1. 1.4, 1.5 and 1.6 (observe). 3.1 to 3.6, 4.5 | none |
| Weeks 3–4 | The P2 steps, largest first, each with its before-and-after table: 2.1, 2.2, 2.5, 2.3, 2.6, 2.4, 2.8, 2.9, 2.11. Enforce verified done on neo, then eticket-v3. 1.7 to 1.9, 3.7, 4.2 to 4.4, 4.6 | Reload 2 and 3 |
| Month 2 | 2.12, 2.13. P5 kinds in the order of D7. The rest of 1.5. 5.6. P6 from then on | per phase |

Steps inside one row touch different files, so they can run side by side. P0 and P1 come first because
every later step needs their numbers. The P2 steps that change how workers behave wait for the first
baseline (rule 1). That costs about two weeks. It is the price of knowing that a cut did not cost quality.

## 8. What it can save

These are estimates with their arithmetic. The golden set and the meter replace them with measurements.

- **Direct sessions.** On 12 Nov the forks made 1,344 calls at 564k to 800k context: 890M tokens. The same
  calls at 120k context are about 160M. That is 730M less on that one day, 36% of the direct traffic.
- **Inside Neo.** The audit puts these ranges on the main fixes, per 505M: polling 50M to 70M, leads under
  200k 40M to 60M, planner 25M to 40M, tool schemas 20M to 24M, search helpers 15M to 25M, helper skill
  lists 13M to 20M, instruction files 13M to 15M, handoffs 8M to 12M. The ranges overlap. My estimate for
  the sum is **30% to 40% fewer tokens per order at the same result**.
- **Quality.** No number yet. Today 0 of 4 checked `ready` claims held. The first goal is to know the
  real pass rate. The second is to raise it.

## 9. Decisions for you

**Answered by you on 12 Nov 2026:**
- **D1:** no guardrails for you. The guard of step 0.6 is built as an option in the config, off by default.
  Nothing changes in your settings file or your shell profile.
- **D2 to D7:** my recommendations. D2 (a), D3 (b), D4 (a), D5 (b), D6 (a) now and (c) as a later test, D7 (a).
- **Order:** start P0 and P1.

The questions as they were asked:

1. **D1. Guardrails for your direct sessions** (step 0.6). The settings file is yours.
   (a) The fork guard, the helper cap and the 300k compact window. (b) The same, and Opus as the default
   model with Fable on request. (c) No change: meter and alerts only.
   **I recommend (a).** It stops the costly pattern and leaves your model choice alone. Anthropic's advice
   supports (b): start with Opus, and Ultra has a separate weekly Fable limit. You apply the change, or
   you order it in a direct session, because `~/.claude` is protected (ADR-0094).
2. **D2. A budget for the nightly replay** (step 1.3).
   (a) Up to 5% of the week, only when the week is on pace. (b) Up to 10%. (c) None.
   **I recommend (a).** With (c), every tuning step stays a guess.
3. **D3. The plan rule and the planner** (step 2.5). Your rule of 29 Oct says: "complete and ambitious,
   never the minimum … every feature the domain needs". The planner is 16% of worker tokens.
   (a) Keep the rule. (b) Change it to: complete for the outcome you asked for. Other ideas go in a list
   of follow-up orders at the end of the plan. (c) Use (b) only for standard orders.
   **I recommend (b).** You keep rich plans and you choose the extra scope, order by order.
4. **D4. The 1M window for big orders** (step 2.2).
   (a) 200k for every big order now (`workerContext.bigTokens: 200000`), and a flag for one order that
   needs 1M, as new code. (b) Keep 1M for each big order.
   **I recommend (a).** 18% of worker tokens are lead calls above 200k.
5. **D5. Plans that build with no card** (step 3.1).
   (a) As today. (b) Plans that touch only docs, tests or translations build at once. (c) Also standard
   plans in trusted projects.
   **I recommend (b).** Auth, money, migrations, prod and deploy always wait for you.
6. **D6. Risky shell calls in trusted folders** (step 3.7).
   (a) Deterministic prod rules: a prod host or prod key outside prod-ops always asks. (b) As today.
   (c) Also a classifier for unknown tools on autonomous paths, later.
   **I recommend (a) now, and (c) as a later test.**
7. **D7. The first new kinds of work** (P5).
   (a) Research, then documents. (b) Documents, then data. (c) None for now.
   **I recommend (a).** Both have the strongest evidence, and you already order such work in direct sessions.

My own calls, for you to reject if you disagree: the phase order P0 → P1 → P2. Sonnet for the company
session after its routing proof. Haiku 5.5 for search helpers. Neo before eticket-v3 in each rollout.

## 10. Kept as decided

This plan does not re-open: the subscription decision and the customer firewall. Fresh approval for each
push, CI run and deploy (ADR-0081). No restart without you. Workers run as today's user (decision of
6 Nov). Only a card releases an approval. One archive for history (ADR-0067). No Gmail MCP. The customer
path stays parked. The eticket API v1 stays frozen.

## 11. What I did not verify

- The weights of the plan meter. All costs here are API-equivalent.
- The size of the weekly Fable limit, and your plan level before 11 Nov.
- Rows marked "audit" in the research file. I ran the main ones again, not all.
- The quality effect of each step. The golden set exists to measure it.
- Whether tests run in projects other than neo.
- The effective config of the running process. I read `config.json`, the ledger and the transcripts.
- Whether a helper with no `Skill` tool still gets the skill list (probe in step 2.4).
- Why two loops did not run on 12 Nov (step 3.4).

One reviewer with a fresh context read this plan against the code and the ADRs. Its corrections are in
the text: steps 0.1, 0.3, 0.4, 0.6, 1.2, 1.4, 2.1 to 2.4, 2.7, 2.13 and 3.4, and decision D4.
