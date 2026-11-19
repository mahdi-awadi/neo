# Cost anatomy of one big order: eticket-v3 #1437 (19 Nov 2026)

Read-only. Sources: the ledger (`spend`, `orders`, `events`) and the worker transcripts under
`~/.claude/projects/-home-eticket-v3/`. Every number is a direct count from those files on 19 Nov 2026, 23:15 UTC.
The USD values are the ledger's list-price proxy (ADR-0001), not a bill.

## Short answer

- Todo #1437 used 526.8M of the 541.3M tokens of the day (97%).
- The lead did not spend them. The `planner` helper did: 4 planner runs made 4,336 model calls on Opus 5.5.
- The largest planner run compacted its context 117 times in 7.1 hours. Each compaction removed its working memory,
  so it read the code again. This is a compaction loop.
- The pattern repeats. In the last 7 days, 7 helper runs had 3 or more compactions. All 7 are planner runs in eticket-v3.

## 1. Who spent the tokens (session `e60df2f6`, orders `df5eba15` and `897f5f54`)

| Who | Model | Runs | Model calls | Cache read | Cache write | Output | Context per call (p50 / max) |
|---|---|---:|---:|---:|---:|---:|---|
| Lead | Opus 5.5 | 1 | 59 | 9.5M | 1.0M | under 0.1M | 200k / 232k |
| Planner helpers | Opus 5.5 | 4 | 4,336 | 576.2M | 35.3M | 2.27M | 126k to 148k / 335k |
| Implementer helpers | Sonnet 5.5 | 4 | 66 | 5.0M | 0.7M | 0.03M | 72k to 96k / 117k |

The two orders carry a proxy of $105.5 and $219.6 in the ledger.

## 2. The largest planner run

| Fact | Value |
|---|---|
| Brief (first lines) | "Finish the partly written plan … append T4..T12 in the same style and level of detail" |
| Duration | 7.1 hours |
| Model calls | 2,087 |
| Tool calls | Bash 1,527 (1,225 start with `cd`, then `grep`, `sed`, `docker`, `git`), Read 773, Edit 5, Write 1, Agent 1 |
| Files it changed | 5 edits under `docs/`, 1 source edit |
| Compactions (`compact_boundary` records) | 117 |
| Context before a compaction | about 165k tokens |
| Context after a compaction | about 80k to 90k tokens, written to the cache again |
| Calls between two compactions | about 18 |
| Cache write tokens | 18.8M: 11.1M in the 118 large writes after a compaction, 7.7M in normal growth |
| Gaps longer than 5 minutes between calls | 0 (so the cache time limit is not the cause) |

The planner context limit is `workerContext.plannerTokens` = 200,000 (live config), so the SDK compacts near 165k.

## 3. The same pattern in the week (helper transcripts changed in the last 7 days: 268)

| Compactions | Model calls | Helper | Project | Day |
|---:|---:|---|---|---|
| 117 | 2,087 | planner | eticket-v3 | 19 Nov |
| 53 | 860 | planner | eticket-v3 | 19 Nov |
| 46 | 1,252 | planner | eticket-v3 | 19 Nov |
| 23 | 1,082 | planner | eticket-v3 | 13 Nov |
| 18 | 673 | planner | eticket-v3 | 17 Nov |
| 13 | 510 | planner | eticket-v3 | 18 Nov |
| 4 | 145 | planner | eticket-v3 | 19 Nov |

No implementer run and no helper in another project had 3 or more compactions.
Lead sessions with 3 or more compactions in the week: waselni 9, neo 6, adminli 4.

## 4. What this means for the plan

1. The first economy step is a guard on the planner helper, not a smaller context window. A smaller window makes
   the loop faster, not shorter.
2. Three knobs exist and are off: `subagents.planner.maxTurns` (0), `leads.planner.effortUnlessRisk` (unset),
   `subagents.searcher.enabled` (false). `leads.contextPack.enabled` is false too.
3. A helper has no context policy. The lead has one (ADR-0021). The engine cannot see a helper compaction today.
4. The five most expensive orders of the week are all eticket-v3 big orders on Opus (834M tokens, 44% of the week).

## Limits

- One session was read call by call. The week table counts `compact_boundary` records only.
- The transcript holds both orders of the session. The split of tokens between the two orders was not computed.
- Why the planner's context stays at 80k to 90k after a compaction was not examined (files that are attached again
  are the likely cause).
