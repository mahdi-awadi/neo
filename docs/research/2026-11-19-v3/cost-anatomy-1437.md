# Cost anatomy of one big order: eticket-v3 #1437 (19 Nov 2026)

Read-only. Sources: the ledger (`spend`, `orders`, `events`) and the worker transcripts under
`~/.claude/projects/-home-eticket-v3/`. Every number is a direct count from those files on 19 Nov 2026, between
23:15 and 23:35 UTC. The USD values are the ledger's list-price proxy (ADR-0001), not a bill.

## Short answer

- Todo #1437 had three runs on 19 Nov. In each run the lead gave the plan to one `planner` helper on Opus 5.5.
- The planner spent the tokens, not the lead. The three planner runs made 1,252, 2,087 and (still running) 954 calls.
- Each planner run is a compaction loop: 46, 117 and 57 compactions. A compaction removes the working memory, so
  the planner reads the code again.
- The pattern repeats. In the last 7 days, 7 helper runs had 3 or more compactions. All 7 are planner runs in eticket-v3.
- The spend book writes a row only when a lead turn ends (corrected on 20 Nov, section 6). A helper that runs
  during a long lead turn, or while the lead waits for it, is invisible to every budget rule until then.

## 1. The three runs of #1437, by order

| Order | Time (UTC) | Planner calls | Compactions | Planner tokens (transcript) | Order tokens (ledger) | Proxy |
|---|---|---:|---:|---:|---:|---:|
| `df5eba15` | 04:44 to 08:29 | 1,252 | 46 | 172.8M | 181.9M | $105.5 |
| `897f5f54` | 09:32 to 16:38, cut by `/reload` | 2,087 | 117 | 300.4M | 325.9M | $219.6 |
| `b32d0133` | 20:02, still running at 23:31 | 954 | 57 | over 136M | 19.0M booked | $9.9 booked |

The lead of the session made 59 calls in all (10.5M tokens, context about 200k for each call). The 4 implementer
runs (Sonnet 5.5) made 66 calls (5.7M tokens). A fourth planner run of the same session (145 calls, 4 compactions,
18.3M tokens, 00:24 to 00:52) belongs to an earlier todo.

In the third run the ledger shows 19.0M tokens, with the last spend row at 20:12. The planner used more than 136M
tokens after that. The lead ended its turn at 20:12 and waited for the helper, which ran in the background. No
lead turn ended after that, so no row reached the spend book. Section 6 shows the next 16 hours.

## 2. The planner run of order `897f5f54`

| Fact | Value |
|---|---|
| Brief (first lines) | "Finish the partly written plan … append T4..T12 in the same style and level of detail" |
| Duration | 7.1 hours |
| Model calls | 2,087, all on Opus 5.5 |
| Context for each call | median 148k tokens, largest 335k |
| Tool calls | Bash 1,527 (1,225 start with `cd`, then `grep`, `sed`, `docker`, `git`), Read 773, Edit 5, Write 1, Agent 1 |
| Files it changed | 5 edits under `docs/`, 1 source edit |
| Compactions (`compact_boundary` records) | 117 |
| Context before a compaction | about 165k tokens |
| Context after a compaction | about 80k to 90k tokens, written to the cache again |
| Calls between two compactions | about 18 |
| Cache write tokens | 18.8M: 11.1M in the 118 large writes after a compaction, 7.7M in normal growth |
| Gaps longer than 5 minutes between calls | 0 (so the cache time limit is not the cause) |

The planner context limit is `workerContext.plannerTokens` = 200,000 (live config), so the SDK compacts near 165k.

## 3. Helper runs of the week (transcripts changed in the last 7 days: 280, all projects, direct sessions included)

| Measure | Value |
|---|---|
| Runs by type | general-purpose 182, implementer 53, Explore 19, planner 17, fork 5, other 4 |
| Calls for each helper run | median 15, p90 95, p99 947, largest 2,087 |
| Planner runs | 17: median 87 calls, p90 1,082 |
| Planner runs over 100 calls | 7 (6 of them over 300) |
| Implementer runs over 100 calls | 0 |
| Runs that compacted at least once | 12 |
| Calls before the first compaction, in those 12 runs | 11, 15, 16, 20, 28, 32, 33, 33, 34, 40, 40, 46 |

Runs with 3 or more compactions (all planner, all eticket-v3): 117 (2,087 calls), 57 and growing (954 calls),
46 (1,252), 23 (1,082), 18 (673), 13 (510), 4 (145). No implementer run and no helper in another project had 3 or more.
Lead sessions with 3 or more compactions in the week: waselni 9, neo 6, adminli 4.

## 4. Cost of done todos in the last 7 days (ledger `spend`, tokens for each todo)

| Size | Todos | p25 | Median | p75 | Largest | Standard deviation of log tokens |
|---|---:|---:|---:|---:|---:|---:|
| quick | 8 | 1.0M | 1.1M | 1.8M | 2.4M | 0.37 |
| standard | 30 | 1.2M | 3.4M | 5.9M | 22.3M | 1.03 |
| big | 29 | 5.8M | 13.3M | 24.5M | 149.3M | 1.46 |
| big, eticket-v3 only | 11 | 9.1M | 21.0M | 81.8M | 149.3M | 1.18 |

Big todos by project: eticket-v3 11, waselni 11, dentlink 2, gold 2, prod-ops 2, adminli 1. Todo #1437 is not in
this table, because it is not done.

## 5. What this means for the plan

1. The first economy step is a guard that counts compactions for each helper run. A turn limit alone does not
   work: the first compaction comes after 11 to 46 calls, and one more comes about every 18 calls after that.
2. A smaller context window makes the loop faster, not shorter.
3. The engine needs a live view of a running helper (its calls, its compactions, its tokens). The transcript
   file of the helper has all three. The `PreToolUse` hook input already names the helper (`agent_id`,
   `session-runner.ts:818`, `:825`), so a deny for one helper is possible.
4. Three knobs that can cut this cost exist and are off: `subagents.planner.maxTurns` (0),
   `leads.planner.effortUnlessRisk` (unset), `subagents.searcher.enabled` (false). `leads.contextPack.enabled` is false too.
5. A token comparison on real big orders has little power: the spread is wide (1.46 in log tokens) and about 29
   big todos end in a week. The effect of the guard is judged by counts (compactions, planner calls), not by a token test.

## 6. Update of 20 Nov, 16:45 UTC: the third run after 20.5 hours

Measured from the transcript of the planner helper of order `b32d0133` (`agent-a2bfd4dd8bab80f2f.jsonl`), from the
transcript of its lead, and from the ledger.

| Fact | Value |
|---|---|
| Launch | 19 Nov 20:02:44, in the background, with the task "Finish supplier-export plan T4–T12" |
| Still running at | 20 Nov 16:33 (20.5 hours) |
| Calls (Opus 5.5) | 4,244 |
| Compactions | 229 |
| Tokens | 606.8M (568.0M cache read, 36.5M cache write, 2.3M output) |
| Tool calls | 4,317 Bash, 1,595 Read, 7 SQL, 5 ToolSearch, 2 Write, 0 Edit |
| Files written | two scratch Go programs in `/tmp/sse-plan` (20 Nov 13:10 and 13:13) |
| Plan file | not changed since 19 Nov 16:37; it holds T0 to T3 only |
| Last hour (15:30 to 16:33) | 117 calls, 6 compactions, 16.8M tokens |

What the lead did:

- The lead launched the planner in the background, sent it one message at 20:07, and ended its turn at 20:12.
- The lead made no call from 19 Nov 20:12 to 20 Nov 15:49 (19.6 hours). The todo showed `running` all that time.
  The helper's calls kept the session alive for the stall monitor, so no alert came.
- At 15:49 an operator order reached the session ("complete everything in this task non-stop"). The lead answered
  that it briefs T4 and T5 from the spec "rather than wait for the plan text". Nothing stopped the planner helper.

The booking rule, corrected:

- The spend rows of the order are at 20:02 to 20:12 (6 rows, 19.0M tokens in all), then at 15:51 (one row of
  631.4M tokens with 4,125 helper calls), then one row for each lead turn (4M to 14M tokens each).
- So the spend book writes a row when a lead turn ends. The row holds all tokens since the row before, helpers included.
- The first version of this note said "only when the helper returns". That was wrong: this helper has not
  returned, and its tokens are booked. The two moments are the same only when the lead waits for a helper inside one turn.

What this adds to the plan:

- Wave 2 task E1: the guard must act on a background helper too. A limit of 2 compactions stops a run like this
  one after about 50 calls.
- Wave 2 task E5: the live number of an order must come from the helper watch, because the ledger can be silent
  for many hours.
- Wave 1 task T4: one more finding, `lead_idle_helper_active`.

## Limits

- Two planner runs were read call by call. The week tables count `api-request` and `compact_boundary` records only.
- The helper counts include the helpers of direct Claude Code sessions on this host (for example the build session
  of 19 Nov in `/home/neo`).
- Why the planner's context stays at 80k to 90k after a compaction was not examined (files that are attached again
  are the likely cause).
- Whether a spend row holds every helper token of its period was compared on three orders only (planner transcript
  172.8M, 300.4M and 606.8M against ledger 181.9M, 325.9M and 676.1M; the ledger numbers include the lead and the
  other helpers).
