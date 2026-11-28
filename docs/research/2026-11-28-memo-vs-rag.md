# MeMo compared with Neo's task-history search (RAG) — 2026-11-28

## Answer

- Do not use the MeMo model in Neo. Keep the retrieval search.
- The retrieval search has not had a fair test. A bug stops vector uploads, and 45% of the chunks have no point in Qdrant.
- Fix the bug first. Then copy some MeMo ideas into the search. These ideas need no training and no GPU.

## What MeMo is

Sources: repo `github.com/arunv3rma/MeMo` (MIT) and paper `arxiv.org/abs/2605.15156`.

1. A large model reads a fixed corpus and writes question-answer pairs in 5 steps: facts, consolidation, self-containment check, entity lookups, cross-document synthesis.
2. A small "Memory" model is fine-tuned on those pairs. It never sees the documents again.
3. At question time, a frozen "Executive" model asks the Memory model several sub-questions in 3 stages: grounding, entity, answer.
4. To add a corpus, you train one more model and merge the weights.

The repo is code to reproduce the paper's benchmarks (training, merging, evaluation). It is not a memory service that Neo can call.

### Reported accuracy (%; Executive Qwen2.5-32B / Gemini-3-Flash; Memory model 14B)

| Method | BrowseComp-Plus | NarrativeQA | MuSiQue |
|---|---|---|---|
| Perfect retrieval | 79.67 / 88.33 | 51.42 / 60.41 | 62.83 / 73.00 |
| NV-Embed-V2 (embedding RAG) | 50.67 / 57.00 | 20.59 / 26.62 | 37.47 / 46.60 |
| HippoRAG2 (graph RAG) | 56.11 / 66.33 | 21.39 / 23.21 | 42.17 / 57.00 |
| MeMo | 54.22 / 66.67 | 26.85 / 53.58 | 48.30 / 60.20 |

MeMo is strong on long-document questions. It does not win every case.

## Why the MeMo model does not fit Neo

| Neo needs | MeMo (paper) |
|---|---|
| Runs on this host: 8 vCPU, 31 GB, no GPU | Trained on H100/H200. One corpus: 150–240 GPU-hours to write the pairs, plus 90–180 to train |
| New work all the time (524 sources indexed or updated in the last 24 h) | A new corpus needs new pairs, a new training run and a merge |
| Merge many updates | Only 2-way merges were measured. NarrativeQA: 15.81% merged against 26.85% retrained (Qwen Executive) |
| Forget an entry, remove a leaked secret | I found no deletion or unlearning method in the paper or the README |
| Every hit names its source | Answers come from model weights. The paper says this may hide provenance |
| Code, commits, Arabic | Not evaluated. Three English QA benchmarks only |
| Fast answers | Up to about 16 Memory calls per question (turn budgets 1 + 7 + 8). Latency not reported |

Scale: Neo holds about 57.5 million characters of chunks (about 14 million tokens, my estimate). The paper's corpora produced 0.66 to 1.64 million question-answer pairs each.

The published checkpoints are trained on the benchmark corpora. They know nothing about Neo.

## Why the current RAG was not helpful

All figures are from the live ledger, `history.db` and the services, read on 2026-11-28.

### 1. Vector uploads are blocked (a bug)

- `src/engine/history/repo-feed.ts:419` sets `at: p.modified ?? st.mtimeMs`. `mtimeMs` has a fraction.
- `pointBody` in `src/engine/history/vector-index.ts:137` throws if `at` is not an integer.
- 482 `memory` sources have such a value. The next upload batch of 128 holds 36 of them.
- The throw stops the batch. The next pass takes the same batch again.
- The ledger has 7,376 `history_step_error {step:"upload"}` events (2026-11-21 to 2026-11-28). Qdrant logs show no point upload in 24 h.
- The errors start on 2026-11-21 (4 that day, 205 the next, about 1,200 to 1,700 a day from 2026-11-24).
- Not traced: some uploads still succeeded until 2026-11-26 23:29. The earlier errors can have another cause.

Effect (uploaded chunks / all chunks):

| Kind | Uploaded |
|---|---|
| adr | 0 / 4,730 |
| memory | 0 / 2,693 |
| term | 0 / 1,611 |
| commit | 681 / 20,419 |
| plan | 11,748 / 13,747 |
| result | 8,657 / 9,022 |
| all | 40,282 / 73,701 (55%) |

Search by meaning cannot find any ADR, memory note or glossary term. Word search still finds them. The vectors are already computed (no chunk lacks one), so only the upload is missing.

`admin.ts status` shows both services "up" while this happens. I found no alert for it.

### 2. Meaning search almost never ran

181 searches are logged since 2026-11-06:

| Result | Count |
|---|---|
| Off: embedder down (last on 2026-11-19) | 137 |
| Off: embedder busy | 11 |
| Off: vectors slow | 2 |
| Skipped (the query was only ids) | 26 |
| Partial (some coverage) | 5 |
| Fully on | 0 |

### 3. Workers seldom search

`history_search` ran 97 times in 54 orders since 2026-11-06. There were 619 orders in that period.

### 4. Measured quality today

`tools/history/eval.ts`, 22 queries, on a temporary copy of `history.db` (deleted after the run):

| Mode | recall@5 | MRR | p95 |
|---|---|---|---|
| words only | 38.6% | 0.282 | 289 ms |
| meaning only | 29.5% | 0.274 | 3,071 ms |
| hybrid | 45.5% | 0.455 | 3,002 ms |

The same 22 queries in words-only mode gave recall@5 43.2% and MRR 0.430 on 2026-10-30 (ADR-0067). Today it is 38.6% and 0.282. The two runs used different stores (a ledger copy then, `history.db` now). A likely cause is that many more entries now compete, but I did not test that.

Limits of this measure: coverage was 55%; 5 of 22 meaning queries did not run in meaning mode (timeouts or id-only); the set has no ADR, memory, term or commit target. So it does not show the damage in part 1.

## After the fix (same day)

The upload bug is fixed on `dev` (`27a2ade`). It is not live until Neo reloads.

Measure: a temporary copy of `history.db` with an exact cosine search in place of Qdrant, and a 60 s embed timeout. "Before" uses only the points uploaded today. "After" uses all points. The eval set now has 38 queries: the 22 old ones, and 16 new ones (4 each for ADR, term, commit and memory targets). I wrote the new queries and targets, each with one correct entry.

Hybrid search, all kinds:

| Queries | Before recall@5 / MRR | After recall@5 / MRR |
|---|---|---|
| old 22 | 50.0% / 0.489 | 50.0% / 0.395 |
| new 16 | 6.3% / 0.021 | 12.5% / 0.125 |
| all 38 | 31.6% / 0.292 | 34.2% / 0.282 |

The fix is necessary but its gain is small. The old queries rank lower because more entries now compete.

New 16, "After", when the search is limited to the target's kind:

| Mode | recall@5 |
|---|---|
| words | 25.0% |
| meaning | 68.8% |
| hybrid | 68.8% (English 87.5%, Arabic 50.0%) |

So meaning search can find these entries. Across all kinds, messages, orders, results and plans on the same topic take the top places. A kind limit is an easier test, because it tells the search the type of the answer.

**Next step (changes the plan below):** give ADR, term, memory and commit hits their own places in the results (a per-kind quota or a weight), and measure on this set. Do it before the recall helper and the reflections.

**Also found:** 293 `term` entries come from test fixtures (`tests/fixtures/…/CONTEXT.md`), because `history.repos` reads `**/CONTEXT.md`. Exclude fixtures. One new query (`ar-term-adopted`) has such a twin; it was not in the top 5, so the scores above do not depend on it.

**After the reload, check:** `admin.ts status` coverage goes to 100% (about 33,000 points wait; not timed); `history_step_error {step:"upload"}` events stop (if not, there is a second cause); shared Qdrant stays inside its 1 GiB cap (155 MiB now); then run `bun tools/history/eval.ts` on the live index.

## Reserved places and token test (same day)

### Reserved places for curated kinds (`ae5c336`, off by default)

Hybrid, all points, offline copy. "Places" are inside the first 5 or 10 hits.

| Setting | all 38 @5 | all 38 @10 |
|---|---|---|
| off | 34.2% | 40.8% |
| adr+term+memory 2, commit 1 | 28.9% | 39.5% |
| adr+term+memory 2 | 32.9% | 39.5% |
| adr+term+memory 1, commit 1 | 30.3% | 40.8% |
| adr 1, term 1, memory 1 | 34.2% | 44.7% |
| all four kinds together, 2 | 34.2% | 43.4% |

The 8 held-back questions scored the same with every setting (75.0% @5, 87.5% @10). The best gain is about 1.5 questions in 38, picked from several settings. This is not clear evidence, so the default is off. To try it: `history.search.reserved` in `docs/CONFIG.md`. The idea in "Next step" above did not hold.

### Token test

8 questions about Neo (written before the ranking results). Each ran twice, `claude-sonnet-5-5`, effort medium, read-only tools, no MCP: A without help, B with the top 5 history hits added to the task. One run each. B's order and A's order alternated. The hits came from a copy with all points uploaded (the state after a reload), reserved places off. The expected record was in the top 5 for 6 of 8.

| Question | A tokens | B tokens | Expected record in hits | A right | B right |
|---|---|---|---|---|---|
| h1 reserve | 157,478 | 119,078 | yes | yes | yes |
| h2 queue | 156,474 | 120,545 | yes | yes | yes |
| h4 context window | 118,892 | 120,726 | no | yes | yes |
| h5 updater restart | 115,790 | 80,734 | yes | yes | yes |
| p1 pgrep waiter | 115,514 | 39,911 | yes | yes | yes |
| p2 drop plan | 118,094 | 160,492 | no | yes | yes |
| p3 second approval card | 800,336 | 119,113 | yes | **no** | yes |
| p4 embedder restarts | 117,063 | 79,554 | yes | yes | yes |
| total | 1,699,641 | 840,153 | | 7/8 | 8/8 |

- Total tokens (input, cache write, cache read, output): −51%. **Without p3, the one very long run: −20%** (899,305 → 721,040).
- Cost as the CLI reports it: $1.03 → $0.81 (−21%); without p3, −10%.
- Fresh tokens (input + cache write): −12%; without p3, −8%. Most of the saving is cache reads from fewer turns (42 → 22).

Limits: 8 questions, one run each; I wrote them, from facts that are in the history; they are short read-only questions, not coding orders; I graded the answers. B answers sometimes trusted a record and did not open the code (p1, h2 say so). A stale record could then mislead.

## Recommended plan

The ideas in steps 3 and 4 come from MeMo. They are my proposals. I did not test them.

1. **Fix the upload** (small). Make `at` an integer at upload and in the repo feed. One bad point must not block the batch. Raise an alert when upload errors repeat. Needs a Neo reload.
2. **Measure again.** Add queries for ADR, memory, term and commit targets to the eval set. Record this as the baseline. Also check the 3 s query timeouts.
3. **Push recall into the work** (MeMo does not wait for the worker to search for facts it never knew about; this is the Neo version). Put the top few cited hits into the dispatch brief. `context-pack.ts` today uses word search only.
4. **A recall helper** (MeMo's 3-stage protocol). A small model asks `history_search` several narrow questions, then returns a short answer with refs, or "not found". In the paper's ablation (Table 16), 3 stages beat a free multi-turn loop on two benchmarks, but not on NarrativeQA with the same number of answer turns. So test a simple loop first. The "model" being asked is the index, so forget and provenance still work.
5. **Reflections at write time** (MeMo steps 1 and 4). For each memory note, ADR and result, a small model writes a few question and entity lines. Index them as extra chunks that point to the source. Delete them with the source. This costs subscription tokens, so do it only if the eval after step 4 still shows misses.

Keep each of steps 3 to 5 only if it improves the eval set or real use.

Step 3 and 4 note: the customer firewall of the history stays as it is.

## When to look at MeMo again

All of these: a GPU is available; a large corpus that almost never changes; no need to delete or cite; independent results on that type of data.

## Side finding

The `eticket-v3` memory index is 25,701 bytes. The load limit in `docs/memory.md` is 25,000, so its last lines are not loaded.

## What I did not do

- I did not run MeMo code, train or serve any model.
- For the first study I changed no engine code. The later fix changed the history code only; it changed no config, service or live data.
