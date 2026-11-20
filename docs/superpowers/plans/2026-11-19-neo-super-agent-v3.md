# Neo super agent: plan v3 (19 Nov 2026)

> A program plan for you, Neo. It follows [plan v2](2026-11-19-neo-beyond-claude-code-and-hermes.md) (built on `dev`)
> and [plan v1](2026-11-12-best-in-class-super-agent.md). Their rules and your answers D1 to D12 stay valid.
> **Do not Execute this file.** Three build plans come with it, at task level and ready to execute:
> [wave 0](2026-11-19-v3-wave0-make-v2-real.md), [wave 1](2026-11-19-v3-wave1-self-healing.md),
> [wave 2](2026-11-19-v3-wave2-economy.md). Waves 3 to 8 have their steps here. Each gets its build plan when its
> turn comes, because its design depends on the results of the earlier waves.
> Evidence: [`docs/research/2026-11-19-v3/`](../../research/2026-11-19-v3/) (four research reports, two code audits,
> one cost anatomy). Every number below comes from those files or from the ledger on 19 Nov 2026.
> State at writing: running build `0491442` (boot 19 Nov 20:01 UTC). `dev` is ahead of it.
> **Nothing in this plan is built. I wait for your go.** Only the leftovers of plan v2 continue (section 9).

## 1. The short version

**What "super agent" means here.** Seven properties. Properties 1 to 5 have a number in section 8. Properties 6
and 7 get theirs in the specs of waves 6 and 7:

1. Neo repairs a stuck queue by itself, or tells you the true cause and one action.
2. Each claim of "better" has a measured result on your own work.
3. A verified order costs less than the same order in plain Claude Code.
4. Several orders of one project run at the same time without collisions.
5. Neo fixes its own faults and improves its own rules, inside fences that code enforces.
6. You can reach Neo by voice and from Claude apps. Neo can work in a browser.
7. More autonomy comes only with more containment.

**Three facts set the order of work.** Section 3 has the detail.

1. **Evaluation cannot conclude today.** The golden set has 11 entries and 0 runs. Its comparison key changes at
   every restart, the pace guard has no number for most of the week, and one full comparison costs more than a
   week of the evaluation budget.
2. **Most of the cost comes from one pattern.** In eticket-v3, the `planner` helper runs in a compaction loop.
   One todo (#1437) used more than 640M tokens on 19 Nov in three runs. Its planner helper made 1,252, 2,087 and 954
   Opus calls and compacted 46, 117 and 57 times. The third run was still going when this plan was written.
3. **Stalls come from state that lives only in memory.** Six kinds of hold have no automatic exit. One of them
   (a leaked claim) is invisible on every screen, so "tap retry" does nothing.

**The plan in one line:** first make plan v2 measurable and live, cut the largest waste and make the queue repair
itself. Then one persisted lifecycle, parallel work, self-improvement inside fences, and new ways to reach Neo.

## 2. Where Neo stands (measured 19 Nov, last 7 days)

Most fixes of plan v2 went live on 19 Nov. These numbers do not show them yet. Section 8 gives the next dates.

| Measure | v2 target | Now | Source |
|---|---|---|---|
| Queued todo → started, p90 | 15 min or one alert | 454 min (big orders 1,422 min) | D2 §8 |
| Started todos that waited more than 1 hour | 0 | 12 of 71 | D2 §8 |
| Your interventions (retry, cancel, boot) | under 5 a week | 20 + 28 + 8 | D2 §8 |
| Handoff turns that failed | under 2 a week | 44 | D2 §8 |
| Done orders with an engine verdict, 5 busiest projects | 80% | 7 of 74, all 7 "failed" | D2 §8 |
| Neo verification runs that passed (neo project) | — | 0 of 12 (15 to 25 minutes each) | D1 §7 |
| Golden runs / entries | weekly race table | 0 runs, 11 entries | D1 §6 |
| Week percent seen by the meter | 100% of samples | missing in 159 of 170 samples | D2 §8 |
| Tokens / list-price proxy | — | 1,898M / $1,012 (Opus 79%) | D2 §8 |
| Largest order of the week | — | #1437: 527M tokens booked in one day (97% of that day), and over 136M more not booked yet | cost anatomy |
| Skills proposed and kept / work started by an outside event | 10 / live | 0 / 0 | D2 §8 |
| Built features that are switched off | — | about 40 knobs | D2 §7 |

## 3. Three facts that set the order

### 3.1 Evaluation: the tightest constraint

| Fact | Number | Source |
|---|---|---|
| Cost of one run of a standard golden entry | 4.4M to 8.0M tokens, $1.5 to $2.3 (4 entries measured) | ledger `spend` |
| Cost of one run of the largest measured entry (#1436) | 22.3M tokens, $8.9 | ledger `spend` |
| Entries with no cost record | 6 of 11 (the 5 big entries and #1266) | ledger `spend` |
| Budget (your answer D2: up to 5% of the week, only on pace) | about 300M tokens (list-price proxy about $100) | calibration of 12 Nov |
| One pass over the 4 measured standard entries | 26.7M tokens, $7.4 | computed |
| One A/B with 2 runs for each arm on those 4 entries | about 107M tokens, $29 | computed |
| Paired tasks needed to see a 10-point change in pass rate | 115 to 233 | R4 §1 |
| Paired tasks needed to see a 20% change in tokens | 6, 14 or 39 for a spread of 0.2, 0.3 or 0.5 | R4 §1 |

The budget stays a token cap (ADR-0114 §8), and no operator screen shows dollars (ADR-0090 §6). The dollar values
in this plan are the list-price proxy. They are for planning only.

**What follows from these numbers:**

- Pass rate on 11 entries cannot show "plus 10 points". The plan v2 target with that wording changes (section 8).
- The measurable number is the **paired token ratio**: the same entry, candidate against baseline, fresh input
  plus output tokens. The first paid step is a baseline-against-baseline pass (A/A) that measures the real spread.
- Quality uses a rule, not a rate: **no new failure** on any entry that the baseline passes.
- A serial test of these knobs on the golden set, one or two a week, takes months. So the plan gives each change
  one of five evidence classes:

| Class | What it is | Cost | Use |
|---|---|---|---|
| E0 | Not worker behaviour (admission, alerts, screens, repair) | none | tests only, as plan v2 rule 1.4 says |
| E1 | A check on recorded data (transcripts, diffs, ledger fixtures) | no tokens or few | reviewers, judges, the doctor, the optimizer |
| E2 | A canary: a share of real own-work orders gets a bundle of knobs, with guard rails | no extra tokens | safety on real orders, and effects that are counts (compactions, calls, failed turns) |
| E3 | The golden fast tier, paired, with a shared baseline | about 54M tokens for each bundle on 4 entries | the token claim of a knob |
| E4 | The full golden set and the race against plain Claude Code and Hermes | most of one week's budget | once a month |

- **A canary does not measure a saving of 20% or 40%.** About 29 big todos end in a week, and their cost has a
  wide spread (1.46 in log tokens; cost anatomy §4). With 14 todos in each arm, a token test finds only a change
  of about 4.7 times in one week, and about 2.2 times in four weeks. A canary shows that a bundle does no harm,
  and it measures effects that are counts. The token claim of a knob comes from the golden fast tier.
- **The fast tier must grow.** With a spread of 0.3, a 20% change needs about 14 entries. A pass of 2 runs over
  14 cheap entries costs about 190M tokens. So about one bundle fits in a week of budget, and the bundles that
  need a golden result take more than a month. The bundles that are judged by counts do not wait for this.
- Two defects block all of this and come first (wave 0): the comparison key uses the commit the engine booted on
  (8 boots on 8 commits since 12 Nov, D1 §6), and the pace guard answers "no" when its newest sample is older
  than 3 hours or has no number (D1 §8). `usage.plan.read` was off, so samples had a number only above the warning level.

### 3.2 Cost: one pattern

Todo #1437 had three runs on 19 Nov. In each run the lead gave the plan to one planner helper on Opus 5.5. The
lead made 59 calls in all. The three planner runs made 1,252, 2,087 and 954 calls, at about 148k tokens of context
for each call. The second run got this brief: finish a partly written plan, tasks T4 to T12. It ran 7.1 hours
and made 1,527 Bash calls (mostly `cd … && grep`). Its context reached about 165k, was compacted to about 85k,
and filled again in about 18 calls. That happened 117 times.

In the last 7 days, 7 helper runs had 3 or more compactions. All 7 are planner runs in eticket-v3. The 5 most
expensive orders of the week are all eticket-v3 big orders (834M tokens, 44% of the week). Three knobs that
can cut this cost exist and are off (a planner turn limit, a lower planner effort, the searcher helper).

Two more facts shape the fix. A turn limit alone does not work: the first compaction comes after 11 to 46 calls
and one more about every 18 calls, while a healthy planner run has a median of 87 calls. And the spend book writes
a row only when a lead turn ends, so a helper that runs during a long turn or a wait is invisible to every budget
rule. In the third run of #1437 the ledger showed 19M tokens for 19.6 hours while the planner used more than 600M.

Update of 20 Nov (cost anatomy §6): the third run did not end. After 20.5 hours its planner helper had made 4,244
calls with 229 compactions and had used 606.8M tokens. It wrote nothing to the plan file. The lead had launched it
in the background and made no call for 19.6 hours, while the todo showed `running`.

Other verified cost facts (R1): the advisor reads the whole transcript again on each call with no cache, and
helpers inherit it. Anthropic's own test of a lead on Opus 5.5 with helpers on Sonnet 5.5 gave the same score for
about one third less cost. "Tuning effort is often a better lever than switching models."

### 3.3 Stalls: holds without an exit

The audit lists every hold that can keep a queued todo from starting (D1 §3). These have no automatic exit:

| Hold | Why it never ends | Visible today |
|---|---|---|
| A leaked in-memory claim | nothing finalizes it; only a restart clears it | no: the card says "no run recorded; tap retry" |
| A run that a restart cut, started more than 24 hours before the boot | no `dispatch_end` is written for it | owner shown, cause not |
| `unsupported_state` | the todo's origin is unknown | reason only |
| Worker transitions `legacy-context` and `unsafe` | no engine-written note on these paths | reason only |
| A writer-conflict hold | it reports as `paused`, which is exempt from alerts | no alert |
| A wait on an open decision | orphans are released at boot only | decision card |

Also: 4 of the 5 handoff paths have no exit after the failure limit. A reload makes a cut todo wait 15 minutes.
No lock stops a second daemon, and its boot would cut the first daemon's live work (D1 §1). The running build is the
git working tree, so a crash during a merge boots a half-merged tree. Six wait reasons (`order_finalization` and five `main_workspace_*`) have no guide and no test,
because the test's scan reads only double-quoted text (D1 §3).

Found on 20 Nov: a running todo can also stand still. The lead of #1437 waited 19.6 hours for a background helper
that did not return. The helper's calls looked like life to the stall monitor, so no alert came (cost anatomy §6).
Wave 1 task T4 has a finding for this case.

## 4. Rules

The rules of plan v1 and plan v2 hold. Six are new:

1. **Name the evidence class.** Each step and each knob names E0 to E4. A knob goes on by default only with a
   result of its class, or by your order.
2. **A knob that loses is deleted.** Its code leaves the tree in the next build. A knob with no result after
   45 days gets one item: test it or delete it.
3. **The ledger is the only truth.** Memory is a cache that boot can rebuild. A hold without an owner and a time
   limit is a defect.
4. **Fences for self-change.** A fix order that Neo opens for itself never edits the governor, the customer
   firewall, the change gate, the security baseline, the hooks or the approval code. A reload stays your tap.
5. **The optimizer never sees the reserve entries.** One fifth of the golden entries are kept apart for final checks.
6. **The running build is pinned.** The engine runs a promoted build folder, never the working tree.

## 5. The waves

| Wave | Goal | Proof | Size | Build plan |
|---|---|---|---|---|
| 0 | Make plan v2 measurable and live | the first weekly race table; canaries running | 12 tasks | [ready](2026-11-19-v3-wave0-make-v2-real.md) |
| 1 | A self-healing engine | this week's 5 real stalls replay and get repaired or explained | 12 tasks | [ready](2026-11-19-v3-wave1-self-healing.md) |
| 2 | Economy: cut the largest waste | tokens for a big eticket-v3 order, compactions for each helper run | 8 tasks | [ready](2026-11-19-v3-wave2-economy.md) |
| 3 | One persisted lifecycle | no hold in memory without a ledger row; 10,000 simulated crashes, 0 findings | big | needs spec |
| 4 | Parallel work (W8) | 2 slots on eticket-v3; queue wait p90 | big | needs spec |
| 5 | Self-repair and self-improvement, fenced | faults that became fix orders; winners with numbers | big | needs spec |
| 6 | Reach: voice, Claude apps, Telegram, browser | each step has its own check | standard each | needs spec |
| 7 | Containment for more autonomy | sandbox on for autonomous runs; secrets off the worker | standard each | needs spec |
| 8 | Outside proof (optional) | one public benchmark slice a month | standard | needs spec |

Waves 0, 1 and 2 start together. They share some files: `todo-queue.ts`, `daemon.ts`, `dispatch.ts`, `ledger.ts`,
`ledger-migrations.ts`, `efficiency-cfg.ts` and the console locales. Tasks that touch the same file run one after
the other, in the order of section 8. The ledger migrations are v36 `replay_entries.tier` (wave 0 T5), v37
`check_results` (wave 1 T11) and v38 `rollouts` and `order_arms` (wave 0 T8).

### Wave 3 — One persisted lifecycle (after the simulation suite of wave 1)

| # | Step | Where |
|---|---|---|
| 3.1 | ADR and spec: the states, events and holds of a todo, an order and a run. Each hold has an owner and a time limit. Optional: a Quint model (`quint run`, no Java) | `docs/adr/`, `docs/superpowers/specs/` |
| 3.2 | A `holds` table. Claims, handoffs in flight, commit holds, API waits, the cooldown and awaited answers move from memory to rows, one family for each step | `queue-main-workspace.ts`, `context-policy.ts`, `commit-finish.ts`, `api-wait.ts`, `todo-queue.ts` |
| 3.3 | One `transition(id, event, expectedState)` in an immediate transaction, with an append-only log | new `lifecycle.ts`, `ledger.ts` |
| 3.4 | Boot rebuilds memory from the tables only. The doctor's invariants become assertions | `daemon.ts`, `launch-admission.ts` |
| 3.5 | Delete each repair that became impossible. Keep the checker | `queue-doctor.ts` |

Decision behind it (R2 §5): no durable-execution engine fits this host (Temporal has no Bun support, Restate's
server is BSL, DBOS needs Postgres, the others are young). SQLite stays.

### Wave 4 — Parallel work (decision D24)

| # | Step |
|---|---|
| 4.1–4.3 | The three missing producers: the sealed runtime, the import approval, the commit clearance (ADR-0120 amendment 4) |
| 4.4 | An attention item for a quarantined workspace (AR and EN), and guides for the `main_workspace_*` refusals |
| 4.5–4.7 | The socket trust setting, the host settings and a check image for eticket-v3 (yours), the container proof (W8 task 12) |
| 4.8 | `parallelSlots.eticket-v3 = 2` as a canary. Then best of N for risky big orders (plan v2 Q.4) |
| 4.9 | A fleet limit that follows the pace and the project priority |
| 4.10 | `dispatch-batch.ts` has no caller: connect it to a tool or delete it (rule 2) |

### Wave 5 — Self-repair and self-improvement (decision D20)

| # | Step |
|---|---|
| 5.1 | `incidents` on, in observe, with the source `engine-faults` and a new source for stalls (doctor findings, `session_stuck`, `handoff-failed`). The existing sweep opens at most 3 bug todos a day in the neo project |
| 5.2 | The fence of rule 4 in the governor: a todo that came from an incident cannot edit the listed files without you |
| 5.3 | Each fix order starts from a reproduction: a simulation seed or a ledger fixture as its first failing test |
| 5.4 | The weekly trace review (plan v2 L.6) feeds 5.1 |
| 5.5 | An optimizer on cheap metrics only (GEPA 0.1.4, MIT, in a container): judge and reviewer prompts against recorded verdicts, brief sections against recorded token counts. A winner enters as a canary bundle like any knob |

### Wave 6 — Reach (decisions D21 to D23)

| # | Step | Key fact |
|---|---|---|
| 6.1 | Voice in: Telegram voice notes become orders. Neo shows "I heard: …" first | no voice handler exists today (D2 §1); Whisper has no Sorani (R3 §1) |
| 6.2 | Voice out: the daily brief as a voice note on request | Telegram needs OGG/Opus; the host has no ffmpeg (R3 §2) |
| 6.3 | Telegram Bot API 10.4: draft streaming for long answers, one topic for each order, short replies to card taps | R3 §3 |
| 6.4 | A local MCP endpoint for Claude Code sessions on this host: add a todo, list, why, brief. No approvals | a public endpoint for claude.ai needs OAuth and is a new public surface (R3 §4) |
| 6.5 | A live grid of all sessions in the console (the open item of the old parity plan) | built from the project list and the SSE stream (D2 §2) |
| 6.6 | A reviewer from a second model family: first a probe on recorded golden diffs | no evidence yet that it finds more (R4 §7) |
| 6.7 | Browser tasks: a fresh browser context for each run, no stored logins, a proxy allowlist | R3 §6 |

### Wave 7 — Containment

| # | Step | Key fact |
|---|---|---|
| 7.1 | `sandbox.autonomous` on after one week of observe. A domain allowlist for each project | operator runs have no OS sandbox today (R3) |
| 7.2 | gVisor for untrusted code | the host has no KVM, so microVMs are impossible (R3 §7) |
| 7.3 | Secrets: fewer environment names for workers; a short-lived GitHub App token for each approved push; `mcpServersDelivery: "initialize"` keeps MCP secrets off the command line | R1 §4, R3 §8 |

### Wave 8 — Outside proof (decision D25)

A seeded slice of Terminal-Bench 2.0 through Harbor with a Neo adapter, on the subscription path only, once a
month, next to plain Claude Code. A slice of 20 tasks has the same limits as section 3.1. It is a sanity anchor.

## 6. Technology choices

| Choice | Decision | Why (source) |
|---|---|---|
| fast-check 4.10.3 (MIT) | adopt, wave 1 | model-based tests with crash and reload steps ran under this host's Bun (R2 §1) |
| Quint 0.33.1 (Apache-2.0) | optional, wave 3 | `quint run` needs no Java; a TypeScript trace driver is about 150 lines (R2 §2) |
| Temporal, Restate, DBOS, Inngest, Vercel Workflow | do not adopt | runtime, licence or maturity (R2 §5) |
| Bun 1.4.5 (`--changed`, `--isolate`, `--shard`) | evaluate on a branch 2 weeks after its release of 19 Nov | R2 §7 |
| A pinned build folder with `current` link, health check, rollback | adopt, wave 1 | the unit runs the working tree today (D1 §1, R2 §8) |
| `@modelcontextprotocol/server` 2.4.0 (spec 2026-07-28) | adopt for the local endpoint, wave 6 | Neo pins 1.32.1, one protocol behind (R3 §4) |
| A2A, ACP | do not adopt now | no use for one operator (R3 §5) |
| Deepgram Nova-3 or Gemini for speech to text | choose with 20 of your own clips | both list Iraqi Arabic; Deepgram lists Sorani (R3 §1) |
| Gemini text to speech, ffmpeg in a container | adopt, wave 6 | R3 §2 |
| gVisor `runsc` | adopt, wave 7 | works without virtualization (R3 §7) |
| GEPA 0.1.4 (MIT) | cheap metrics only, wave 5 | it needs 100 to 500 metric calls (R4 §3) |
| OpenTelemetry | later: a `TRACEPARENT` for each order and a local collector | agent spans are still "Development" (R4 §6) |
| SDK options not used yet: `maxBudgetUsd`, `fallbackModel`, the helper depth limit, the hooks `SubagentStop`, `PostToolUseFailure`, `StopFailure`, `PermissionDenied`, `snapshot: true` | adopt in waves 2 and 7, each with its probe | R1 §1 |
| Code Mode, agent teams, cloud routines, self-hosted runners, Claude Code computer use | cannot be used by a headless SDK daemon | R1 §2, R3 §6 |

## 7. Decisions for you

Each has my recommended option first. "Go" with no other word means the recommended options.

| # | Decision | Recommended | Other options |
|---|---|---|---|
| D13 | Evidence for a knob | (a) accept canary results from real orders for safety and for effects that are counts, with guard rails and automatic stop; a token claim still needs a golden result. A promotion is your tap and writes the keys into `config.json` | (b) golden runs only: about one bundle a week |
| D14 | Evaluation budget | (a) keep token caps (ADR-0114 §8): 300M a week and 60M a night, fast tier first | (b) allow the list-price proxy as a cap and as a card number; this needs amendments to ADR-0090 §6 and ADR-0114 §8 |
| D15 | Planner guard | (a) build wave 2 task E1 first (a helper returns after 2 compactions). Then it goes on for all projects as a rollout with a share of 1.0, watched by counts and the stop rule. In the week of 12 to 19 Nov it would have acted on 7 to 12 helper runs (7 had 3 or more compactions, all planner runs in eticket-v3) | (b) a canary on half of the big orders first |
| D16 | Your rule "full rich plan" | (a) keep rich plans; cut their cost with sections, searchers and the guard | (b) also allow a lighter plan for standard-risk big orders when the measured result is equal |
| D17 | The doctor | (a) observe for one week, then repair mode | (b) repair at once; (c) observe only |
| D18 | The running build | (a) a pinned build folder; a promotion is your tap after a green suite | (b) keep running the working tree |
| D19 | Reload | (a) exact resume: no 15-minute wait and no retry count for a reload cut; `/reload idle` as the default | (b) also a runner service that keeps workers alive (big) |
| D20 | Self-repair | (a) fix orders for Neo's own faults, inside the fence of rule 4 | (b) no self-repair |
| D21 | Voice | (a) voice notes in, provider chosen by the 20-clip test; audio leaves the host | (b) self-hosted only (no Sorani today); (c) no voice |
| D22 | Claude apps | (a) the local endpoint only | (b) also a public OAuth endpoint for claude.ai; (c) none |
| D23 | Second-family reviewer | (a) the probe on recorded diffs first | (b) build it now; (c) no |
| D24 | Parallel worktrees | (a) after wave 3, eticket-v3 first | (b) now; (c) drop |
| D25 | Public benchmark | (a) later, after the golden race works | (b) now; (c) never |
| D26 | How v3 is built | (a) as orders in the neo project, so each order is also a data point; a direct session only when the engine is down | (b) direct sessions, as on 19 Nov |

## 8. Order of work, reloads and targets

| When | Work | Reload |
|---|---|---|
| Now (plan v2 leftovers) | The restart that makes the 19 Nov fixes and the config live (section 9) | **Reload A** |
| Week 1 (20–26 Nov) | Wave 0: T1 to T6. Wave 1: T1 to T5 and part a of T12. Wave 2: E1, step 1 of E3, E8 | **Reload B** (the last reload from the working tree) |
| Week 2 (27 Nov–3 Dec) | Wave 0: T7 to T9. Wave 1: T11, then T6 to T10. Wave 2: E2, E4, E5, E6 | Reload C (first promoted build) |
| Weeks 3–4 | Wave 0: T10 to T12. Wave 1: part b of T12. Wave 2: the rest of E3, E7. The first bundles go through rollouts. Wave 3 spec | per bundle |
| Month 2 | Waves 3, 4 and 5 | per wave |
| Months 2–3 | Waves 6 and 7. Wave 8 by decision | per step |

| Target | Date | Number |
|---|---|---|
| The golden loop runs each night with a real pace number | 26 Nov | at least 1 graded run a night |
| The A/A spread is known; the canary machinery is live; the doctor explains every wait over 10 minutes | 3 Dec | 0 waits with an unknown owner |
| Queued → started p90 | 17 Dec | under 15 min, or one card with the cause and one action |
| Your interventions for a stuck queue | 17 Dec | under 5 a week |
| Tokens for a big eticket-v3 order (median) | 17 Dec | an estimate: 40% under the median of 12–19 Nov (21.0M); a before-and-after number, not a controlled result (section 3.1) |
| A running helper is visible to the budget rules | 3 Dec | live calls, compactions and tokens for each running helper |
| Compactions for each helper run | 17 Dec | at most 2 |
| Done orders with an engine verdict (neo and eticket-v3) | 17 Dec | 80%; at least one "verified" on neo |
| The first table: Neo against plain Claude Code | 17 Dec | paired token ratio and "no new failure" on the fast tier |
| No hold in memory without a ledger row | 15 Jan | 0; 10,000 simulated crashes without a finding |

The plan v2 target "Neo ≥ baseline + 10 points" changes to: **no new failure, and a paired token ratio under 1.0
with the measured spread stated.** A pass-rate claim needs more than 100 entries (section 3.1).

## 9. What continues now without a new go

These are leftovers of plan v2 under your order of 19 Nov:

1. The full test suite on final `dev`, then the restart when no todo runs. It makes live: the second reload fix
   (`34059d4`), the W8 probes (inactive with today's config), the prod-reach rule, golden replay, the plan usage
   read (`usage.plan.read`, set to true in `config.json` on 19 Nov) and the embedder key.
2. Your two commands after that restart: `/loop golden-replay on`, and later `/loop golden-replay live`.
   `tools/create-loop.ts` cannot switch on a built-in loop (D1 §6), so these stay yours. The nightly loop runs
   Neo's arm. For one night of the plain Claude Code baseline, set `replay.golden.candidate` to `"claude-code"`,
   or send `/replay run golden-v1 --candidate claude-code`. Wave 0 T6 makes both arms run by themselves.
3. Your order for the CLAUDE.md trims (plan v2 step 2.10).

## 10. Older plans: fold or close

| Plan | Open item | In v3 |
|---|---|---|
| `MVP-PLAN.md` | Phase 3b Gemini customer path; Phase 4 finance and board | not in v3; they stay open there |
| 2026-09-06 parity plan (cut in `HISTORY.md`) | the Agent View grid | step 6.5 |
| 2026-10-04 research plan (closed in `HISTORY.md`) | one approval board, typed yes or no, `propose_loop`, company goals | not in v3; say so if you want one of them |
| Plan v2 | step 2.10; the rest of Q.4 and W8 | section 9; wave 4 |
| Plan v2 | about 40 knobs that are off | wave 0, tasks T8, T9 and T12 |

## 11. What I did not verify

- No golden run exists. Every sample size in section 3.1 uses an assumed spread until the A/A pass.
- The cause of the 0 of 12 verification passes on neo (the test step failed; flaky tests under load are likely).
- What a lead receives when a helper reaches `maxTurns`, and whether the `PreCompact` hook fires for a helper.
- The saving of the planner guard. The 40% target is an estimate from one order's anatomy.
- Whether a spend row holds every helper token of its period (compared on three orders only; the ledger total is
  5% to 11% above the planner transcript and includes the lead and the other helpers).
- Speech quality for Iraqi Arabic and Sorani at any provider. No published error rate was found.
- Whether a Fable advisor bills usage credits on this account, and the advisor's consult rate by role.
- systemd behaviour for `KillMode=mixed` (read from the unit file and a code comment only), and what systemd does
  after an `ExecStartPost` failure beyond the start time limit.
- Whether the neo checks fail because the suite loads `.env` (the policy runs `bun test` without `--no-env-file`).
- The reviewer did not check the queue numbers of the two audits or the claims of the four research reports.
- The cost of the 6 golden entries without a spend record.
- The research reports list their own unverified points. They are not repeated here.
