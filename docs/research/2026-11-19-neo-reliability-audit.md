# Neo reliability audit, 12 to 19 Nov 2026

Window: 2026-11-12 00:00 UTC to 2026-11-19 07:57 UTC (7.3 days). Read-only. Source for every number: the ledger
`/home/neo/data/ledger.db` (opened read-only with a bun script), `git log` of `/home/neo`, and `/var/log/neo.log`.
Baseline: `docs/research/2026-11-12-best-in-class-research.md`, sections 3 and 4 (a 14-day view, so rates are
compared per day). All times are UTC. "Measured" means a direct count or percentile from the ledger.

## Short answer

- Neo finished 84 todos in 7.3 days. Small work starts at once. The queue breaks on big work: **10 of 90 started todos waited more than 6 hours**, and **23 of 28 cancelled todos never started**.
- Stuck sessions fell by about 85% per day. `api_giveup`, `dispatch_abort` and `dispatch_spinning` are now zero.
- The new top problem is the queue itself: `worker_transition` and `handing off` waits (261 of 332 wait events), caused by handoff notes that fail.
- Verified done still does not work. 11 verification rows in total, **0 passes**. All 7 engine verdicts on worker claims say "failed", and the claims were true in the cases that were checked by hand (see 4).
- Tokens: 1,842M tokens, about $849 at list price (a proxy, not a bill). 74% of the tokens are the `dispatch` source (worker sessions). 13% is handoff notes.

## 1. Todos (measured: `project_todos`, `created_at` >= window start)

Query: `select status,count(*) from project_todos where created_at>=? group by 1` and the same by size and project.
Times: `started_at - created_at`, `ended_at - started_at`, percentile = sorted index floor(p*n).
There is no `failed` status in the table. The statuses are done, cancelled, queued, running.

| Todos created in window | Count |
|---|---:|
| Created (all by the operator) | 116 |
| Done | 84 |
| Cancelled | 28 |
| Queued now | 3 |
| Running now | 1 |
| Failed | 0 (no such status) |

| Size | Created | Done | Cancelled | Queued/running |
|---|---:|---:|---:|---:|
| big | 55 | 39 | 12 | 4 |
| standard | 47 | 37 | 10 | 0 |
| quick | 14 | 8 | 6 | 0 |

Size was set by the company on 69 todos (19 big, 33 standard, 17 quick) and by the engine on 9 (all big). 38 have no `by` field (events `todo_size_set`). The engine raised the size 13 times (`size_up`, rule `money` seen in the examples) and requeued 10 as bigger (`todo_size_requeued`).

| Project | Done | Cancelled | Queued/running |
|---|---:|---:|---:|
| waselni | 45 | 18 | 0 |
| gold | 16 | 0 | 0 |
| eticket-v3 | 12 | 1 | 3 |
| neo | 8 | 1 | 0 |
| prod-ops | 0 | 6 | 1 |
| dentlink / adminli / research | 2 / 1 / 0 | 0 / 0 / 2 | 0 |

prod-ops finished 0 of 7 todos in the window.

Time to start and to finish (minutes, measured on todos that started or finished):

| Group | n | Median to start | p90 to start | Median run | p90 run |
|---|---:|---:|---:|---:|---:|
| All started | 90 | 0.02 | 453 (7.6 h) | 9.6 (done only) | 100 |
| quick | 8 | 0.004 | 5.6 | 1.4 | 30 |
| standard | 37 | 0.01 | 59 | 3.3 | 41 |
| big | 45 | 1.6 | 714 (11.9 h) | 30 | 126 |

Created to done, 84 done todos: median 17.7 min, p90 454.6 min (7.6 h).

Waited more than 1 hour before starting: **12 todos** (10 waited more than 6 hours). Longest: #1331 neo 30.1 h, #1420 prod-ops 29.8 h, #1425 eticket-v3 29.5 h, #1423 eticket-v3 28.6 h, #1378 waselni 23.7 h.
Cause is read from `todo_wait` events (332 events, 49 todos). Count of todos that ever saw each reason:

| Wait reason | Events | Todos |
|---|---:|---:|
| worker_transition (no verified handoff note) | 181 | 20 |
| handing off | 81 | 30 |
| exclusive_run (another run holds the project) | 33 | 26 |
| host_capacity | 25 | 10 |
| engine reloading | 6 | 4 |
| exclusive_drain / project_capacity / finishing a commit | 3 / 2 / 1 | 3 / 2 / 1 |

Example: todo #1423 (eticket-v3) saw 70 `worker_transition` events and started after 28.6 h. Of the 12 long waits, 3 show no wait event at all (#1331, #1347, #1359): the reason for those is not in the ledger.
Still not started now: #1435 prod-ops, queued 13.1 h, 34 "handing off" and 51 "worker_transition" events, last text: "the project's earlier large session could not write its handoff note 2 times". #1438 and #1439 eticket-v3 are 3.3 h old.

## 2. Stuck and failure events

Query: `select kind,count(*) from events where at>=? group by 1`, plus the same for 5 to 12 Nov. Per-day rate is used because the baseline covers 14 days.

| Kind | 12 Nov baseline (14 d) | Window (7.3 d) | Per day, before and now |
|---|---:|---:|---|
| session_stuck | 133 | 10 | 9.5 to 1.4 |
| api_giveup | 57 | 0 | 4.1 to 0 |
| dispatch_spinning | 23 | 0 | 1.6 to 0 |
| dispatch_abort | 13 | 0 | 0.9 to 0 |
| github_scan_error | 321 | 168 (all one project, cpahost, "no_upstream, stale_branch, unpushed") | 23 to 23, no change |
| orders_interrupted (engine restart) | n/a | 4 events, 5 orders | |
| approval_timeout | n/a | 2 (both waselni `git push` / `gh workflow run` needing a card tap) | |
| sdk_api_retry | n/a | 1 | |

Event names in the window that are not listed above (for example `api_giveup`) have zero rows, checked by `select kind ... like '%giveup%'`. Whether the engine still writes these kinds is not checked; the git log shows no removal.

The 10 stuck sessions: gold 2, `/home/neo/agent` 4, waselni 4; mean silence 55 min, max 181 min (`lastOutputMs`).

Top failure classes in the window, ranked by operator effect:

1. **Handoff or continuity note fails, queue stops.** 37 `handoff-failed` + 4 `handoff-failed-reset` rows in `context_events` (38 for prod-ops, 2 waselni, 1 research desk); 261 wait events. Example: prod-ops #1435, 07:43 today. Fix commits: 1d692f5, 30c5248, 781f4f2, 9fbe336. Some are not live (see below).
2. **Exclusive-run claim held with nothing running.** 33 `exclusive_run` waits on 26 todos. Example: #1427 recovery-finalized run left a stale claim on waselni. Fix 9717c6e, built 18 Nov; the 18 Nov boot is 781f4f2, so 9717c6e is in the live build only if it is an ancestor of 781f4f2 (git order shows 9717c6e before 781f4f2: yes).
3. **Engine restarts kill runs.** 4 boots in the window (13 Nov 11:41, 17 Nov 06:18, 17 Nov 22:19, 18 Nov 20:40 per `engine_boots`). 8 `outcomes` rows read "no outcome before an engine restart". Orders interrupted: 3 + 2 (event `orders_interrupted`).
4. **Silent sessions.** 10 `session_stuck` rows, silent 55 min on average. Example: `/home/neo/agent` 14 Nov, 131 min without output while "working".
5. **Held message lost or approvals stalled.** Commit abd7ea1: a message held by a worker transition was dropped. 2 approval timeouts, 29 `allow` card taps and 16 `approve` taps in the window (`card_actions`).

Not live now: HEAD is 3 commits past the running boot 781f4f2: 9fbe336 (handoff fix), f96b72e and d1a57ad (console dismiss, todo #1436). Checked with `git log 781f4f2..HEAD`. By ADR-0054 these are built, not live.
Fix volume: 25 commits since 12 Nov, 9 of them `fix(...)`, 7 about handoff, queue or held messages.

## 3. Operator interventions (measured)

| Action | Count | Source |
|---|---:|---|
| `todo retry` / retried | 17 | event `todo_retried` |
| Todo cancelled | 28 (23 of these never started) | event `todo_cancelled`, `project_todos` |
| Dismiss taps applied | 8 | `card_actions` |
| Engine boots (restart or reload) | 4 | `engine_boots` |
| Card taps (all) | 93 applied or refused: allow 29, approve 16+3 refused, picks 12, done 8+4 refused, dismiss 8, text 7, drop 4, changes 1, deny 1 | `card_actions` |
| Operator-visible refusals | 7 (3 approve, 4 done) | `card_actions` outcome refused |
| Decisions answered / superseded | 57 / 21 | `decisions` created in window |
| Manual re-dispatch | not measurable: no separate event | |
| Direct-session restarts of the daemon from the operator | boots are shown; the cause of each boot is not in the ledger | |

The 23 never-started cancellations were open for 3 to 171 hours each (waselni 15, prod-ops 4, research 2, neo 1, eticket-v3 1). The ledger does not say why they were cancelled. The cancel is a likely operator reaction to a stuck queue, but that is an inference.
`neo.log` has no timestamps on most lines, so boot lines there were not used for dates.

## 4. Verification (measured: `verifications`, `outcomes`, `replay_*`)

| Item | Count |
|---|---|
| Verification rows, all time | 11 (4 before 12 Nov, 7 in the window), all `trigger=observe`, all project neo |
| Passed | 0 (baseline: 0 of 5) |
| Fail | 7: test failed exit 1 (5), review deficiencies (2) |
| Run time of each | 908 to 1,479 s (15 to 25 min) |
| Orders with `verify_mode=observe` | 8 of 130 orders (all neo bug work); 122 have no verify mode |
| Outcomes in window | 127: 118 done, 8 interrupted, 1 error |
| Outcomes with a claim and verdict | 7 of 118 done (6%). Baseline: 653 of 668 carried none |
| Engine verdict on those 7 | 7 `failed` (5 test failed, 2 review) |
| Replay entries / runs | 2 / 0 |
| Corrections | 2 rows (1 deny, 1 kill) |

All 7 claim verdicts are "failed" because the observe-mode test run fails in the neo repo (full suite shows "5 load-flake failures, all pass alone", `tsc` shows 4 errors in the uncommitted replay files). So the gate reports the test environment, not the work. The workers' own claims list this. This is a test-environment fault in `/home/neo`, not a measurement of worker quality. Git status shows `tools/replay.ts` and its test are modified and uncommitted now.
Commit trailers: 197 `run_commits` rows, 46 distinct todos; `trailers_ok` is null in all rows (not recorded).
`history_search` ran with mode `off` in 30 of 30 searches in the window.

## 5. Tokens (measured: `spend`, source of the Neo SDK sessions)

The `spend` table covers Neo's own sessions only. It matches the baseline "Neo workers" number for 12 Nov (486M here, 479M there). Direct Claude Code sessions are not in this table, so the 12 Nov baseline total of 9,208M tokens is not comparable.

| Day | Tokens | USD proxy | Cache read share |
|---|---:|---:|---:|
| 12 Nov | 486M | 181 | 97% |
| 13 Nov | 239M | 115 | 96% |
| 14 Nov | 149M | 68 | 96% |
| 15 Nov | 44M | 31 | 93% |
| 16 Nov | 146M | 78 | 94% |
| 17 Nov | 317M | 137 | 96% |
| 18 Nov | 323M | 169 | 95% |
| 19 Nov (to 07:57) | 139M | 71 | 95% |
| **Total** | **1,842M** | **849** | |

By source (tokens, USD proxy): dispatch (workers) 1,364M, $555; handoff 237M, $121; loop 146M, $85; company 64M, $42; judge 15M, $26; project 11M, $8; others under 2M each.
By model: Opus 5.5 1,398M ($685); Sonnet 5.5 266M ($81); no model recorded 177M ($82); Haiku 1.3M. Opus is 76% of tokens.
By project, dispatch only: eticket-v3 516M ($240), gold 413M ($152), waselni 302M ($109), neo 70M ($22).
Context above 200k: 44 of 909 rows with `context_tokens` (4.8%), but they carry **36% of tokens**; 3 rows are above 400k; max 949k. By day the 200k+ rows are 16, 0, 14, 2, 3, 5, 1, 3. Baseline said 5% to 19% of worker input above 200k, measured in a different way (transcript input side); the two are not the same measure.
Handoff cost: 120 handoff rows, 13% of all tokens, to write notes that failed 37 times.
`rate_limit_sample`: 163 samples, all type `seven_day`, status `allowed`, **`utilization` null in every sample**. The week-limit trend cannot be read from the ledger. In the baseline week the limit reached 99% (8 Nov) and the plan refused requests; no refusal is recorded in this window (no `api_giveup`, all samples `allowed`).
Context events: 76 handoff, 76 resumed, 19 deferred, 37 handoff-failed.

## 6. Loops (measured: `loop_runs`)

| Loop | Fired | Skipped | Outcome | Cost |
|---|---:|---:|---|---:|
| disk-cleanup | 53 | 121 | done | 0 |
| waiting-sweep | 99 | 0 | goal-met | $6.2 |
| secretary | 26 | 0 | **max-iterations 26 of 26** (1 iteration each) | $9.5 |
| docs-sweep | 5 | 2 gated | 4 max-iterations (3 iterations each), 1 goal-met | $11.7 |
| security-sweep | 6 | 0 | goal-met | $10.3 |
| error-sweep | 0 | 8 | skipped | 0 |
| waselni-store-readiness | 7 | 0 | **4 over-budget ($60.6), 2 stopped ($20.7)**, 1 open | $81.3 |

The secretary ends on max-iterations every time, so its goal is never met. Loop spend in `spend`: 46 rows, $85. The store-readiness loop is the largest loop cost (60% of loop spend by `cost_usd`).
The baseline said secretary and waiting-sweep did not run after 04:00 on 12 Nov. Now both have runs through 18 to 19 Nov (`loop_state.last_run`).

## 7. Decisions and notes, now vs 12 Nov

| Item | 12 Nov baseline | Now | Measure |
|---|---:|---:|---|
| Open decisions | 11 (oldest 22 Oct, 24 reminders) | **0** (1,072 answered, 289 superseded, 43 dismissed, 35 expired) | `decisions` by status |
| Open notes (attention items `note_*` not resolved) | 192 | 196 (82 FYI, 80 requests, 34 findings) | `attention_items` |
| Other open attention | n/a | pr_open 22, worktree 18, dirty 12, stale_branch 11, unpushed 11 | `attention_items` |
| Plans created in window | n/a | 21: 10 done, 6 executing, 4 abandoned, 1 sent | `plans` |
| Plan "busy" refusals | 45 | 3 (event `plan_execute_refused`) | events |

Decisions are clean. The notes backlog did not shrink (196). 82 FYI notes are a lot for one operator.

## 8. Ranked problems (operator pain)

1. Handoff and queue stall: 12 todos waited more than 1 h, 10 more than 6 h, 23 cancelled unstarted, prod-ops 0 of 7 done.
2. Verified done is not trusted: 0 passes in 11 runs, 7 of 7 verdicts "failed", only 6% of done outcomes carry a claim.
3. Cost of the wrong work: 13% of tokens spent on handoffs, 36% of tokens in 200k+ contexts, loops over budget ($60.6 on one loop, secretary 26 of 26 max-iterations).
4. Restarts: 4 boots, 8 outcomes lost, 3 fixes still not live.
5. Blind spots: rate-limit utilization null in 163 of 163 samples, history search off in 30 of 30, 168 repeated github scan errors from one project, no event for manual re-dispatch.

## Limits of this audit

- `spend` has no direct Claude Code sessions. 
- Cancel reasons and boot causes are not stored. 
- Time to start counts from `created_at`, which includes time a todo sat behind earlier work by design. 
- The 12 Nov baseline is a 14-day audit, so only per-day rates are compared. 
- "Live" for fixes was checked against the 18 Nov boot head 781f4f2 only.
