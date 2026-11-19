# Neo: the plan to be better than Claude Code, Hermes and the other agents (19 Nov 2026)

> A program plan for you, Neo. It is **not a build plan: do not Execute this file.** Each step becomes its own
> order with its own size, and a spec and plan card when it needs one.
> This is version 2 of [`2026-11-12-best-in-class-super-agent.md`](2026-11-12-best-in-class-super-agent.md).
> Version 1 stays valid: its steps P0 to P6 and your answers D1 to D7 are kept. This file adds what the
> comparison with the other agents and the audit of the last week showed.
> Evidence: [`docs/research/2026-11-19-competitor-agents.md`](../../research/2026-11-19-competitor-agents.md) and
> [`docs/research/2026-11-19-neo-reliability-audit.md`](../../research/2026-11-19-neo-reliability-audit.md).
> State at writing: running build `781f4f2` (booted 18 Nov about 20:40 UTC). `dev` is ahead of it.

## 1. The short version

**What "better" means.** Not a leaderboard. Neo is better when, on *your* real work, it finishes more orders
correctly, with fewer of your taps, fewer tokens and no stuck queue, than the same model in plain Claude Code
or in Hermes. Section 4 makes that a measured race on Neo's own golden set.

**Where Neo already leads.** No other agent in the research has all of these together:

| Neo has | Claude Code | Hermes / OpenClaw | Codex / Devin / Cursor |
|---|---|---|---|
| A company of projects: one queue per project, side lanes, sizes, plans with approval cards | one session at a time; agent teams inside one repo | one agent, many chats | one task per cloud run |
| A deterministic governor that fails closed, with a customer firewall in code | hooks and an auto-mode classifier | an approval gate that its own policy says is not containment | sandbox and approval dials |
| A spend ledger per order, a pace guard (P0) and context handoffs | cost docs, no per-order book | none found | Devin claims cost routing (vendor) |
| Verified-done machinery, golden-set replay (part built) | none built in | none | Bugbot review, vendor evals |
| Telegram + web console, cards, decisions group, loops, project notes | remote control, routines | many channels, cron | Slack/Linear triggers |

**Where Neo loses today.** Measured on 12 to 19 Nov, and checked against the code:

1. **The queue stalls.** p90 time to start 453 minutes (714 for big orders). 332 wait events. #1423 started after
   28.6 hours. prod-ops #1435 still waits now (19 Nov 08:00), for a new reason each time a fix lands: first a
   dirty tree (fixed `781f4f2`), then a worker that would not rewrite an unchanged note (fixed `1ee09a6`, not live).
   You made 17 retries, 28 cancels and 4 restarts in 7 days.
2. **"Done" is not verified.** 0 of 11 verifications passed. 7 of 118 done orders carry a verdict.
3. **No learning loop.** Hermes writes and refines its own skills after hard tasks. Neo's skillify items wait for a
   person. History search ran with vectors off in 30 of 30 searches.
4. **Neo only acts when asked or on a clock.** No webhook, GitHub or email trigger exists in `src/` (checked).
   Cursor and Claude Code start work from outside events.
5. **No sandbox per run.** Workers run as the host user. Codex and Claude Code cloud separate the approval dial
   from the sandbox dial. Neo has only the approval dial (plus a fence for customer sessions).
6. **No second opinion at the right moment.** No `advisorModel` (checked), no review vote, no tester in the app.
7. **Tokens.** 1,842M in the week; handoff notes alone took 237M (13%), many of them failed ones. Calls above 200k
   context are 4.8% of rows but 36% of tokens.

The plan in one line: **first never stuck, then proven correct, then self-improving and proactive — each step
measured against plain Claude Code on the same golden set.**

## 2. Targets

| Measure | Now (12–19 Nov) | Target |
|---|---|---|
| Queued todo → started, p90 | 453 min | 15 min, or one alert with the cause and the next action |
| Todos stuck > 1 hour with no session | 12 of 90 | 0 |
| Your interventions per week (retry, cancel, restart for a stuck queue) | 17 + 28 + 4 | under 5 |
| Handoff turns that fail | 41 | under 2 per week; none repeat on the same cause |
| Orders with an engine verdict (5 busiest projects) | 7 of 118 | 80% |
| Golden set "3 of 3 pass" vs plain Claude Code, same model | not measured | Neo ≥ baseline + 10 points |
| Tokens per verified order vs plain Claude Code | not measured | Neo ≤ 70% of baseline |
| Weekly allowance seen by the meter | Neo workers only; `utilization` null in 163 of 163 samples | 100%, with a real percent |
| Skills that Neo proposed, proven and kept | 0 | 10 in the first month, each with a golden-set result |
| Work started by an outside event | 0 | GitHub, email and HTTP triggers live |

## 3. Rules (version 1 rules hold; three are new)

1. Version 1 rules 1–7 hold: measure first, switch on before you build, cheapest model that passes, fresh context
   beats copied context, AI decides and code enforces, remove what does not pay, the baseline holds.
2. **New — liveness is a test, not a hope.** Every wait state the queue can enter has a test that proves it ends
   by itself or raises one alert that names the cause and your action. A new wait reason without that test fails CI.
3. **New — a fix is done when the symptom is gone in the live build.** "Fixed on dev" for a stuck queue is reported
   with the reload it needs and checked after the reload (ADR-0054).
4. **New — beat the baseline, not a feeling.** A feature that claims to make Neo better than another agent carries
   its golden-set race result (section 4). No result, no claim.

## 4. The race: how we prove "better"

| # | Step | Where | Proof | Size | You |
|---|---|---|---|---|---|
| B.1 | **Finish the golden set** (v1 step 1.2, ADR-0114 T6–T12: entry builder, held-out overlays, nightly replay, change gate). T1–T5 are on dev | `replay.ts`, `tools/replay.ts` | 12 neo entries, then 30 across 5 projects; each kept test fails on base, passes on the real commit | big (in progress) | reload |
| B.2 | **A baseline harness: plain Claude Code.** The same entry runs through `claude -p` headless with the same model, the project's own CLAUDE.md and no Neo preamble, governor or helpers, in the same sealed clone | a `harness: "claude-code"` option in replay | `replay_runs` rows for both harnesses on the same entries | standard | D8 |
| B.3 | **Optional third harness: Hermes Agent**, in a container, same model through its OpenAI-compatible route, only for the weekly race | `tools/replay/hermes/` | one weekly table with three columns | standard | D8 |
| B.4 | **The weekly race table** in `/usage` and the console: pass@1, pass^3, tokens per verified order, minutes, your taps, by harness and size | `commands.ts`, dashboard, AR+EN | the first table after one week of B.2 | standard | — |

The race spends from the replay budget you set in D2 (up to 5% of the week, only on pace).

## 5. The plan

Sizes are order sizes (ADR-0072). Every step: test first on `dev`, commit locally, "built on dev, not live" until
your reload.

### R — Never stuck (new, first)

**Status 19 Nov 2026:** R.1 done (reload 08:29; prod-ops #1435 started from a fresh note at 08:47). Built on `dev`, not
live until the next reload: R.2 `d16b095`, R.5 `2134b4d`, R.6 (in `d16b095`), R.3 + R.4 `82dd971`, and the restart
deadlock found on the way (`4ffe75d`: a run cut short by a restart no longer holds its own re-queued todo). R.7 is
covered by R.2 (no third full-context try).

| # | Step | Measured base | Change | Size | You |
|---|---|---|---|---|---|
| R.1 | **Make the handoff fixes live** | `9fbe336`, `1ee09a6` on dev, not live; #1435 waits | Reload, then check #1435 starts | — | reload |
| R.2 | **A handoff never blocks a queue for ever.** After 2 failed note turns on one session, the engine writes the note itself from facts (git state, uncommitted files, the last 3 assistant messages of the transcript, the open todo) and hands off with a "deterministic note" mark. The new session reads it like any note | 41 handoff failures, 37 rows in prod-ops; the failure-limit wait (`1d692f5`) waits for you | `context-policy.ts` completeHandoff, an ADR-0021 amendment. Rejected: waiting for you (today), dropping continuity | standard | D9 |
| R.3 | **Liveness tests for every wait reason** (`worker_transition`, `handing off`, `exclusive_run`, `host_capacity`, size, plan, decision): a simulated clock walks the queue through each fault and asserts "started" or "one alert" within the bound | 332 wait events; 4 different stall causes fixed in 7 days, each found by you | `tests/queue-liveness.test.ts`, a checker that fails when a new reason has no case | standard | — |
| R.4 | **A queue watchdog with a cause.** A todo queued > 15 minutes with no session gets one card: the reason, what Neo already tried, and one button (retry, cancel, or the fix action) | today a text line and silence | `todo-queue.ts`, `needs-you.ts`, card action, AR+EN | standard | — |
| R.5 | **Record why.** A cancel, a manual re-dispatch and each boot record a reason (yours or the engine's) | the ledger cannot say why 28 todos were cancelled or why 4 boots happened | ledger columns or events, the `todo cancel` reason field | quick | — |
| R.6 | **Failures that leave no log line.** `/var/log/neo.log` has no line from 00:16 to 08:00 on 19 Nov, while a prod-ops handoff failed every 30 minutes: the daemon writes there, but wait and handoff failures go only to the ledger | measured 19 Nov 08:00 (the daemon's stdout is the file) | one log line per wait-reason change and per handoff failure, with the todo and session | quick | — |
| R.7 | **No failed-handoff token burn.** A failed handoff turn on a session that has failed before runs with a hard 1-call budget and no re-read of the full transcript | 12 tries × ~130k on prod-ops in 3 hours; 237M on handoffs in the week | handoff `maxTurns`, the failure block | quick | — |

### P0, P1 — from version 1, unchanged, now in progress

- **P0 meter and pace** (ADR-0113): T2 is on dev (ledger v32). Next: T1 probes, T3 parser, T4 knobs, T5 meter,
  T6 the real percent (fixes "163 of 163 samples have no number"), T7 the pace guard.
- **P1 golden set** (ADR-0114, = B.1 above) and **P1b done contract, tester, measured review** (ADR-0115): T1 knobs
  on dev. Next: T2 ledger v33, then the acceptance tool, tester and review vote.
- **Gates on** (v1 steps 1.1, 1.5, 1.6): green checks on neo, then `.neo/checks.json` in eticket-v3, gold, waselni,
  mirshad; observe one week, then enforce.

### L — A learning loop that is curated (better than Hermes)

Hermes lets the agent write its own skills. SkillsBench measured −1.3 points for self-written, uncurated skills and
+16.2 for curated ones (v1 research §7). Neo does both halves: the agent proposes, the golden set decides.

| # | Step | Change | Proof | Size | You |
|---|---|---|---|---|---|
| L.1 | **Skill proposals from real wins.** After a verified order that took > N turns, a fresh Sonnet run writes a draft skill (SKILL.md, agentskills format) from the transcript: when to use, the steps, the traps | `skillify` items become drafts in `.neo/skills/proposed/` | a draft per qualifying order | standard | — |
| L.2 | **A gate for skills.** A draft goes live only when the golden entries of its kind pass at least as often and use fewer tokens with it than without it. Losers are deleted with the result | change gate (B.1) + `worker-skill-sets` (ADR-0112) | the replay table per draft | standard | D10 |
| L.3 | **Corrections become checks** (v1 step 4.3) — a correction you give twice becomes a governor rule or a test, never only prose | `corrections` loop on, observe | 1 → 10 rows that block a real repeat | quick | taps |
| L.4 | **An operator model.** One small file of your stated preferences (from decisions, corrections and CLAUDE.md rules), each line with its source and date; loaded into the company session and the preamble; checked monthly against facts | new `operator-profile` note, memory tidy | each line links its evidence; stale lines leave | standard | read once |
| L.5 | **Memory that searches** (v1 4.1, 4.2): embedder on, alert after 1 hour down; nightly tidy that archives notes facts replace | `tools/history/install.ts`, `memory-tidy` loop | 0 keyword-only searches in a week | quick + standard | your step |
| L.6 | **Weekly trace review** (v1 4.4): three top failure patterns with evidence, each becomes a proposed order | script + one Opus run, on pace only | 3 orders a week | standard | — |

### T — Proactive: triggers and quiet check-ins

| # | Step | Change | Proof | Size | You |
|---|---|---|---|---|---|
| T.1 | **Outside triggers for loops.** An authenticated HTTP endpoint behind the proxy (bearer token per trigger, rate limit, payload is data, never instructions) starts a loop or a todo. First sources: GitHub (CI failed, PR comment, issue label), Cloudflare email worker, Sentinel downtime | `loop-types.ts` trigger `event`, `web` route, ADR | a failed CI run on a test repo opens a todo with the log link inside 1 minute | big | D11, approve plan |
| T.2 | **Quiet by default.** The heartbeat and loops speak only when something changed or needs you. Quiet hours in config; outside them only alerts | `heartbeat.ts`, `config.ts` knobs | your Telegram messages per day drop, no missed alert | standard | your hours |
| T.3 | **One daily brief** (v1 3.2, 3.3): decisions > 48 h, notes, pace, the race table, what ran overnight | secretary loop with a script gate | 1 message a day | standard | — |
| T.4 | **Goal mode.** An order can say "until the acceptance items pass". The engine keeps continuing (fresh sessions, handoffs) until the verdict passes, a budget ends, or it needs you | todo `execution: goal`, the verdict as stop rule | 5 golden entries finish in goal mode with no tap | standard | — |

### S — Safe autonomy: a sandbox dial next to the approval dial

| # | Step | Change | Proof | Size | You |
|---|---|---|---|---|---|
| S.1 | **Sandbox per autonomous run.** Loops, replay and triggered work run in a bubblewrap (or rootless container) sandbox: the project folder read-write, the rest read-only, network on an allowlist. Interactive orders keep today's mode | `session-runner.ts` spawn wrapper, `worker-network.ts` | a replay run cannot write outside its clone; a denied host is logged | big | D12, approve plan |
| S.2 | **Prod rules that hold** (v1 3.7, D6 a): a prod host or prod key outside prod-ops always asks | `policy_rules` seed | 0 risky prod calls with no human | standard | — |
| S.3 | **A classifier for unknown tools on autonomous paths** (D6 c), only as a second opinion on a deny; the deterministic rule still decides | judge profile | replayed deny log: fewer false denies, 0 false allows | standard | — |
| S.4 | **Skills stay local or signed.** No skill or plugin installs from a public hub without your card (OpenClaw's hub shipped malicious skills in 2026) | governor rule on `~/.claude` and `.claude/skills` writes (ADR-0094 extends) | an install attempt makes a card | quick | — |

### Q — Proven correct, with evidence (Cursor/Devin class)

| # | Step | Change | Size |
|---|---|---|---|
| Q.1 | **Evidence in every result**: the commands run, test counts, captures (AR+EN for UI), the verdict. The result line links them | dispatch settle path, `send_file` | standard |
| Q.2 | **The tester in the running app** (v1 1.8, ADR-0115) | P1b T7–T10 | standard |
| Q.3 | **Review with a vote and a fix rate** (v1 1.9). Then the same reviewer on every PR of a project you name (Bugbot class), comments as a card, never posted without your tap | P1b T10, W3 PR links | standard |
| Q.4 | **Best of N for hard orders only**: big orders on auth, money or migrations may run 2 attempts in worktrees; the verdict and the reviewer pick | W8 slots, lane worktrees | standard |

### M — The right model at the right moment

| # | Step | Change | Size |
|---|---|---|---|
| M.1 | **Advisor for Sonnet leads** at plan, before commit and after a failed gate, at most 3 calls an order (v1 2.13) — measured in the race | `advisorModel` in worker profile | standard |
| M.2 | **Cheap searchers, no forks** (v1 2.3) | `searcher` agent on Haiku 5.5, governor rule on `fork` | standard |
| M.3 | **The token diet** (v1 2.1–2.15), each change with its race result | as in v1 | as in v1 |

### K — Any kind of work (v1 P5, unchanged)

Research, then documents, slides and sheets, then data, then browser tasks — each with an engine check (D7 a).

## 6. Order of work

| When | Steps | Reload |
|---|---|---|
| Now | R.1 (reload), R.5, R.6, R.7 | **Reload A** |
| Week 1 | R.2, R.3, R.4. P0 T1–T7. B.1 to 12 neo entries. Gates on for neo | Reload B at the end |
| Week 2 | B.2 and B.4: the first race, Neo vs plain Claude Code. P1b T2–T6. T.2, T.3. L.5 | none |
| Weeks 3–4 | Q.1, Q.2, L.1, L.2, L.3, M.1, M.2. The v1 token diet, largest first, each with its race result. Gates on for eticket-v3 | Reload C |
| Month 2 | T.1, T.4, S.1–S.4, Q.3, Q.4, L.4, L.6, B.3. K kinds | per phase |

R comes first because every other gain is lost while you have to push the queue by hand. The race (B) comes
before most new features because it is how we know a feature made Neo better.

## 7. Decisions for you

**Answered by you on 19 Nov 2026:** "go with your recommendations and start phase R". So D8 (b), D9 (a), D10 (a) for
one-project skills and (b) for shared skills, D11 (c) GitHub first, D12 (a). Phase R is ordered; R.1 includes the reload.

The questions as they were asked:

1. **D8. The race baseline.** (a) Plain Claude Code only. (b) Plain Claude Code, and Hermes once a week.
   (c) No race. **I recommend (b).** Claude Code is the bar you named; Hermes is the strongest open self-improving
   agent. Both run inside the D2 replay budget.
2. **D9. A handoff that keeps failing** (R.2). (a) After 2 failures the engine writes the note from facts and goes on.
   (b) As today: wait for your `todo retry`. **I recommend (a).** A stale but factual note beats a queue that waits
   13 hours; the note says it was written by the engine.
3. **D10. Skills Neo writes** (L.2). (a) Live when the golden set proves them, with a line in the daily brief.
   (b) Proven, then one card for you each. **I recommend (a)** for skills that touch only one project, (b) for
   skills shared by all projects.
4. **D11. The first outside triggers** (T.1). (a) GitHub CI and PR events. (b) Email to a Neo address through the
   Cloudflare worker. (c) Both. **I recommend (c)**, GitHub first.
5. **D12. The sandbox** (S.1). (a) bubblewrap on the host: light, no Docker in the hot path. (b) A rootless container
   per run. **I recommend (a)** for loops and replay, with (b) kept for customer work.

Kept as decided (not reopened): the subscription decision and the customer firewall, fresh approval for each
push, CI run and deploy, no restart without you, workers run as today's user for interactive orders, the customer
path stays parked, the eticket API v1 stays frozen.

## 8. What I did not verify

- The competitor research used many third-party sources. First-party pages of Codex, Cursor, Devin, Factory and
  Jules were not read. No official November 2026 leaderboard was read. Benchmark numbers in the research file are
  labelled; none of them is used as a target here.
- Whether Hermes runs well on this host with a Claude model (B.3 starts with a probe).
- The reason for 28 cancels and 4 boots in the week (not recorded; R.5).
- Whether `1ee09a6` unblocks #1435 in the live build — it needs a reload and a check.

## Build status (2026-11-19, dev 92196d1, not live until the restart)

Built on dev, every switch off by default: R, B.1, B.2, B.3 (ADR-0123), B.4, P0 (except T13), P1b T1–T15, L.1–L.4 and L.6 (ADR-0119),
T.1–T.4 (ADR-0118, ledger v34), S.1–S.4 (ADR-0117), Q.1, Q.3, Q.4 (ADR-0120), M.1–M.3 with the v1 steps 2.1–2.9 and 2.11–2.15
(ADR-0122, SDK 0.3.328), K (ADR-0121), Q.2 (= P1b T7–T10), Q.4 queue wiring (ledger v35). Open: 2.10 (other projects' CLAUDE.md files, queued after the restart), the daemon seam for Q.4,
L.5 (embedder install), P0 T13 (after probe P5). After the restart: the first race, the live probes
(tester, 2.4 skill list, 2.11 routes) and switching knobs on one by one, each with its race result.

### Update 2026-11-19 21:00 (live boot 20:01 = dev 0491442; dev now dd3a87d)

- Live since 20:01: everything above up to 0491442 (SDK 0.3.328, ledger v35). The #1437 "exclusive drain" stall is fixed
  (0491442 + 34059d4).
- B.1: the golden set has 11 neo entries (the target is 12). Correction of an earlier count of 13: the scan re-added
  #1419 and #1106, which were already in the set; 4 entries were new (#549, #768, #803, #901).
- L.5: the embedder is installed and up (loopback, bge-m3); the engine reads its key at the next restart.
- 2.4 probe: denying `Skill` also removes the skill list (23,582 to 12,960 first-call tokens).
- P1b T15 live probe: passes after 2869553 (Chromium `--no-sandbox` only as root).
- Q.4: wired into the daemon (dd3a87d). It runs only once W8 parallel worktrees are composed: `launch-admission.ts` sets
  the W8 facts to literal `false`, and `parallelSlots` is `{}`. W8 composition is roadmap work outside this plan.
- At the next restart: `policy.prodReach` and `replay`/`golden` (in config.json), and the embedder key. The operator
  then sends `/loop golden-replay on` and `/replay run golden-v1 --candidate claude-code` (the first race).
- Open: 2.10 (the operator orders it on Telegram), P0 T13 (needs probe P5, which needs an interactive status line).
  Knobs go on one by one after the race, each with its result.
