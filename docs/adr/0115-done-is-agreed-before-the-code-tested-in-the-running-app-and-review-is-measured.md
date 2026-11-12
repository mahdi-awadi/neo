# Done is agreed before the code, tested in the running app, and review is measured

**Status:** accepted (operator order, 2026-11-12: "go with your recommendations, start P0 and P1"). Designed; not built.
Every part is off by default (ADR-0054: built on dev is not live).
Spec: `docs/superpowers/specs/2026-11-12-p1-done-contract-tester-review-design.md` ·
Plan: `docs/superpowers/plans/2026-11-12-p1-done-contract-tester-review.md`.
Program: `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md` steps 1.6 to 1.9.
Amends ADR-0085 §9 (acceptance items) and §8 (the reviewer). Related: ADR-0072 (order sizes and risk rules),
ADR-0083 (lead and helpers), ADR-0108 (Sonnet for helpers), ADR-0110/0111 (sealed reviewers),
ADR-0113 (usage meter, P0), ADR-0114 (golden set and change gate, ledger v31).

## Context

W1 (ADR-0085) is built: the `report` claim, the engine verdict with `unreported` and `stale`, the frozen policy,
the clean-checkout verification, profiles by work kind, the Stop hook, the diff lint, a fresh reviewer and
acceptance items on todos. Use is thin. In the 14 days to 12 Nov: 668 outcomes, 653 with no claim and no verdict
(verify is off for most projects), 5 `unreported`, 4 `ready` claims and 0 confirmed, 5 verifications and 0 passes
(3 "policy not accepted", 1 reviewer unavailable on Codex, 1 real test failure).

What the code has today, and what it does not:

- `unreported` is in the enforce result line (`dispatch.ts:2649`). In observe it is a separate 🔎 line after the
  background step (`dispatch.ts:2824-2825`). `/usage` shows solved, unreported and mismatch counts per project
  (`verify-metrics.ts:84-112`, `commands.ts:1252`). There are no verdict counts, no mismatch rate, and no
  project view.
- Acceptance items are fixed when the todo is made. "Nothing a worker can call changes items or passes"
  (`acceptance.ts:2-3`). So a worker never states what "done" means before it codes.
- The engine checks UI work only through worker-made captures (`verify-producers.ts:254`). Nothing uses the
  running app.
- The reviewer answers through one `review` tool call (`review.ts:79-88`). Its deficiencies are kept only as an
  excerpt text (`verify-producers.ts:388-392`), and excerpts are pruned after `excerptKeepDays`. Nobody knows if a
  finding was right or was fixed. `verifications.findings` holds lint findings only (`verdict.ts:63,77`).

## Decision

1. **No silent end (1.6).** With verify on and `verify.observeUnreportedLine`, a run with no claim says so in its
   own result line in observe mode too (`report: none — unreported`), and the later 🔎 line for the same fact is
   not sent. Enforce already does this. A per-project
   **scorecard** is computed by a script from the ledger, with no model call: verdict counts, the
   claim-differs rate, unreported orders, orders with an agreed contract, tester item results and the review
   fix rate per profile, over a window. It is shown in `/usage` (one line per project), in a new
   `/verify score [project] [days]`, and on the project view of the console (AR and EN).
2. **A worker proposes acceptance items through a new `acceptance` tool (1.7).** It sits beside `report`, on the
   same conditions (verify on, operator surface, never a consult or a customer chat), plus a todo id. The engine
   validates each call with the existing `parseAcceptance` rules, stores the items on the todo, and replies with
   the full list. The worker never writes a pass. A worker may add a `required-human` item only when
   `verify.acceptance.workerHuman` is on, so it cannot add operator taps by default.
3. **The freeze rule.** An item set by the operator or the company is fixed from the start. A worker's own items
   may be replaced as a set until the **first code edit**. After it, the worker can only add items. The first code
   edit is a fact the engine reads from git at each call: a path outside the docs globs and `scratchGlobs` that is
   uncommitted, or changed between the order's base and HEAD. An item added after it is marked `late`.
4. **The contract rule.** When `verify.acceptance.minSize` is `standard` or `big`, a success claim of an order at
   or above that size needs at least one required item that was not `late`. Without one, the verification is
   `blocked` "no acceptance items agreed before the first code edit". The worker cannot fix this in the same run,
   so there is no follow-up. The mode never changes the verdict (ADR-0085 §6): observe records the same verdict and
   shows it in the 🔎 line and the scorecard; only enforce acts on the todo.
5. **Big orders.** The `acceptance` tool description tells the planner subagent to register its plan's
   acceptance criteria. The planner inherits the lead's tools (`worker-profile.ts:172`, no `tools` field). A Codex
   planner cannot call it, so the lead registers them. No new preamble text; `standing-rules.ts` is unchanged.
6. **A new item kind `required-tester`** with `surface: "ui" | "api"` and `visible: true` when the item is text a
   user reads. The engine accepts it only when the order's declared work kind is in `verify.tester.kinds`
   (default `ui`, `contract`; Neo has no `api` kind, and `contract` is "an API others rely on").
7. **A tester that uses the running app (1.8).** At the verify step, after the checks, acceptance checks,
   held-out suite and reproduction pass, and before the review, the engine runs a fresh read-only helper on worker
   path `tester` (default Sonnet, turn cap, timeout, no project settings, no skills). It gets the brief, the items,
   the app URL, the locales and `git diff --stat`. Its tools: Read, Grep, Glob, a fixed allow-list of Playwright
   MCP browser tools, an engine `app_request` tool for API items (same origin only) and one `tester_report` call.
   No Bash, no writes, no `browser_run_code_unsafe`, no `browser_file_upload`, no `browser_evaluate`. The
   run's escalation handler allows only the allow-list and the app's origin. It never reads the worker's
   transcript. It reuses the reviewer's runner: `reviewChange`'s attempt loop becomes `runFreshHelper`, with two
   callers. There is no second runner.
8. **The engine grades the tester's answer (code enforces).** Per `required-tester` item: `pass` counts only with
   a validated capture for each policy locale when `visible`, and one capture or one `app_request` record when
   not. A missing item, a missing locale or a capture that fails validation is `unknown`. Any `fail` makes the
   verification `fail` (verdict `failed`), and the worker gets the usual follow-up in enforce. Any `unknown` makes it
   `blocked` "missing evidence: tester could not check a2". Unknown is never a pass. A pass writes the engine pass
   (`by: "engine"`), as an auto check does.
9. **How the app starts.** The project declares it in `.neo/checks.json`: `app.start` (argv, `{port}` allowed),
   `app.url` (loopback only), `app.ready` (path, timeout), optional `app.localeUrl`. It is part of the frozen,
   accepted policy, so a worker cannot change it during its run. The engine starts the app in the verification
   worktree on a free 127.0.0.1 port, waits for ready, and kills the process group at the end. No `app` declared:
   `blocked` "tester: no app start declared". Start or ready fails: `blocked` "tester unavailable: the app did not
   start", and the worker gets one follow-up (its code may be the cause). Tester run error, budget hold, a sealed
   workspace or a non-Claude provider: `unavailable`. Never green.
10. **Provider.** The tester needs the Claude SDK (Playwright MCP and `canUseTool`). It follows
    `providers.ownWork`. When that is Codex, the tester is `unavailable` unless `verify.tester.provider` is
    `"claude"`. The authentication mode (subscription or API credit) is never switched.
11. **Findings are data (1.9a).** Ledger v33 adds `review_findings`: one row per reviewer deficiency, with
    profile, pass, file, line, severity, scrubbed text, its normalised form and the head sha. When a later
    verification of the same todo (else the same order) runs a review at a new head, each open finding is
    resolved by a fixed rule: `persisted` when the new review reports a matching finding, `fixed` when the diff
    between the two heads changes the finding's lines (± `lineSlack`) or removes the file and it is not reported
    again, `dropped` when neither. An open finding of an ended todo reads as `expired`. Fix rate =
    fixed ÷ (fixed + persisted + dropped + expired), per profile, in the scorecard.
12. **Match ("share").** Two findings share when they name the same file and their lines overlap within
    `lineSlack`, or, when either has no file, when their normalised texts have a word-set Jaccard index at or above
    `textJaccard`. Normalised: lower case; numbers, hex, paths and punctuation removed; spaces collapsed.
13. **A vote for risky big orders (1.9b).** With `verify.reviewVote.enabled`, a big order whose diff touches a path
    that a size rule in `reviewVote.rules` names (default `auth`, `money`, `migration`; checked with the order-size
    rules at verify time, not from the run's `size_up` events) gets `passes` (default 3) review runs on worker path
    `review-vote` (default Sonnet) in place of the single review. Each pass sees the diff hunks in a different,
    seeded order (seed: order id and pass). Findings that `quorum` (default 2) passes share are kept. Fewer than
    `quorum` passes that answered: `unavailable`. With `settle: "opus"` (default `off`), one run on the `review` path
    (Opus) judges the singleton blockers only, and confirmed ones are kept too.

## Rejected

- **A tester as an SDK agent definition in the worker's session** (the program's wording). The worker decides when
  to call it and reads its answer, so the coder grades its own work. The engine must launch and read it.
- **A field on `report` for acceptance items.** `report` is called once, at the end. The contract must come first.
- **Parse acceptance criteria from the plan file.** Prose is not a contract (ADR-0085 rejected parsing prose).
- **Let a worker change or remove any item before the first edit.** Operator and company items are the order's own
  terms. Only the worker's own proposal is open.
- **Freeze by the first Write or Edit tool call.** It misses edits made by Bash and code a helper writes. Git facts
  catch every edit.
- **Test an already-running dev service.** It runs another revision, so the result belongs to no commit
  (ADR-0085 §3). It also shares data with people.
- **Unknown counts as pass when the checks pass.** It is the failure the research names: 0 of 4 `ready` claims held.
- **A second-vendor or Opus tester.** Sonnet with a fresh context and a turn cap is the token rule (plan rule 3).
- **Store findings only in the evidence JSON.** Excerpts are pruned; per-profile rates need SQL over a window.
- **Measure fixes from the worker's claim or the commit message.** Text is not evidence; a diff is.
- **Majority of 8 passes, or a vote on every order** (the Bugbot setting). It costs N times more; the evidence for
  Neo is not measured yet. Three passes on risky big orders only, behind a knob, until replay shows the gain.
- **Opus on every disagreement.** Most singletons are noise; one optional Opus run on singleton blockers only.
- **New preamble text.** The ceilings hold (`tests/brief-ceilings.test.ts`). The rules go in the tool
  descriptions, the tester prompt and the per-order verification section (one line, only when the contract rule is
  on for the order).

## Consequences

- Ledger v33 (`review_findings`). It needs v31 (ADR-0114) and v32 (reserved) to land first.
- New worker paths `tester` and `review-vote` (`workers.<path>`), new knobs under `verify.acceptance`,
  `verify.tester`, `verify.reviewVote`, `verify.reviewFix`, `verify.scorecard`, and the `app` section of
  `.neo/checks.json`. All default off: today's behaviour, byte for byte.
- `parseAcceptance` and `acceptanceState` treat `required-tester` as an engine item. Old rows read unchanged.
- The sealed workspace path (ADR-0109/0110, dormant) gets no tester in this phase: `unavailable`.
- The reviewer on Codex is unavailable today (verification 4, 12 Nov). The vote and the tester share that limit
  until the operator picks the provider (decision 10).
- Proof: a planted-defect fixture app where the tester must fail the right item; later the 5 UI golden orders
  (ADR-0114). The vote needs a before-and-after replay table before it goes on (program step 1.4).
- Restart-gated: everything here. The operator turns each knob on per project, in the rollout order of the spec.
