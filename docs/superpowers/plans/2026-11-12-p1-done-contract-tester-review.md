# P1 second part (steps 1.6–1.9): implementation plan

ADR-0115 · Spec: `docs/superpowers/specs/2026-11-12-p1-done-contract-tester-review-design.md` (cited as "spec §n";
check ids S6.x–S9.x). Program: `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md` §6 P1.

**Rules for every task.** Read the spec section first. TDD: write the named tests, see them fail, then the code.
`bunx tsc --noEmit` and the named test files green (use `bun --no-env-file test <files>`); the full suite at each
checkpoint. Commit per task with its box ticked here. Every knob defaults off: with all knobs at default, today's
output is byte for byte the same (each task has one "defaults unchanged" test). No preamble text
(`tests/brief-ceilings.test.ts` unchanged). No push, no reload: everything is restart-gated ("built on dev, not
live", ADR-0054). Customer paths get nothing (no hub on ingress deps).

## Order and parallel groups

| Group | Tasks | Why this order |
|---|---|---|
| A — foundation, sequential | T1 → T2, T3 beside T1 | T1 owns `config.ts` + `docs/CONFIG.md`; T2 owns `ledger*.ts` and waits for v31 (ADR-0114) and v32 |
| B — pure modules, parallel | T4, T5, T6, T7, T8 | disjoint files; each needs T3 (types); T8 also needs T1 (worker paths) |
| C — verify core, sequential | T9 → T10 → T11 | `verify.ts` → `verify-producers.ts` → `verify-hub.ts` + `daemon.ts` |
| D — dispatch lane, sequential | T12 → T13 | both own `src/engine/dispatch.ts` |
| E — surfaces | T14 | owns `commands.ts`, `dashboard.ts`, the console and both catalogues; runs after P0's (ADR-0113) edits to the same files |
| F — proof and docs | T15 | last |

D and E can run side by side (no shared file). C must finish before D. Cross-phase: T1 and T15 edit
`docs/CONFIG.md`, T2 edits `ledger.ts`, T14 edits `commands.ts`/`dashboard.ts`/catalogues — the P0 and ADR-0114
builds also edit these, so never at the same time as those tasks.

**Program lead's answers (12 Nov 2026).** This phase is built last, after the golden set (v31) and P0 (v32), in
one working tree, one task at a time. The worker provider is the Claude subscription again (ledger meta
`worker_sdk_provider`, checked 12 Nov). On Codex own work the tester stays unavailable, as the spec says. Late
items do not count toward the "no items, no ready" rule.

---

### T1 — Knobs and worker paths (A)
- [ ] **Goal:** every knob of spec §7, read with defaults; worker paths `tester` and `review-vote` with role model
  `sonnet` and effort `high`.
- **Owns:** `src/engine/verify-cfg.ts`, `src/config.ts` (`WorkerPathName`, `workers` defaults),
  `src/engine/worker-profile.ts` (role model at `:89`), `docs/CONFIG.md`.
- **Adds:** `VerifyCfg.observeUnreportedLine`, `.scorecard`, `.acceptance`, `.tester`, `.reviewVote`, `.reviewFix`;
  `VerifyProjectCfg.acceptance?`, `.tester?`, `.reviewVote?`; helpers `acceptanceFor(cfg, project)`,
  `testerFor(cfg, project)`, `reviewVoteFor(cfg, project)` (project wins over global).
- **Tests first:** `tests/verify-cfg.test.ts` — "P1 knobs default off and match spec §7", "a bad minSize, negative
  passes, quorum > passes, textJaccard outside 0..1 keep defaults", "project acceptance/tester/reviewVote win";
  `tests/config.test.ts` — "workers.tester and workers.review-vote exist and are empty";
  `tests/worker-profile.test.ts` — "tester and review-vote resolve to sonnet, high; a configured model wins".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/verify-cfg.test.ts tests/config.test.ts tests/worker-profile.test.ts`
- **Size:** standard. **Depends:** none.

### T2 — Ledger v33: review findings (A)
- [x] **Goal:** spec §4 table and methods; `VerifiedRow.verifyMode`.
- **Owns:** `src/engine/ledger-migrations.ts`, `src/engine/ledger.ts`.
- **Adds:** migration `{ version: 33, name: "review findings" }`; `recordReviewFindings`, `openFindings({ todoId? ,
  orderId })`, `resolveFindings([{ id, status, by, at }])`, `findingStats({ since, until, folder? })` → rows of
  `{ profile, status, kept, todoEnded }`; `verifiedRowsOf` selects `o.verify_mode`.
- **Tests first:** `tests/ledger-migrations.test.ts` — "v32 → v33 keeps counts, writes .bak-v32, reopen is a
  no-op" (pin earlier cases to `version <= 32`); `tests/ledger-review-findings.test.ts` — "record then open by todo,
  else by order", "resolve sets status once", "stats by profile and window", "verifiedRows carries verifyMode".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/ledger-migrations.test.ts tests/ledger-review-findings.test.ts tests/ledger-verification.test.ts`
- **Size:** standard. **Depends:** v31 and v32 merged on `dev` (ADR-0114, P0). Do not renumber them.

### T3 — Types: tester kind, item fields, contract helpers (A, beside T1)
- [x] **Goal:** spec §4 item fields and §5 `acceptance.ts` functions.
- **Owns:** `src/engine/verdict.ts` (`RequiredKind`/`EvidenceKind` + their arrays gain `"tester"`),
  `src/engine/acceptance.ts`, `src/engine/brief-sections.ts` (only `ACCEPTANCE_WHO["required-tester"]`).
- **Adds:** `required-tester`; `origin`, `phase`, `addedAt`, `surface`, `visible`; `parseAcceptance` ctx
  `testerKinds`, `origin`, `firstId`; `mergeProposal`, `codeEdited`, `agreedRequired`; `acceptanceState` counts
  tester items with the engine items.
- **Tests first:** `tests/acceptance.test.ts` — "S7.1 worker set replaced before the edit, company items kept",
  "S7.2 after the edit only additions, marked late; removal, kind or text change refused", "S7.3 codeEdited ignores
  docs and scratch, counts tests", "tester item needs testerKinds; surface and visible only on tester items",
  "old rows read as company + agreed", "agreedRequired ignores info and late"; `tests/verdict.test.ts` — "tester is a
  required and an evidence kind"; `tests/brief-sections.test.ts` — "W1 section unchanged without tester items".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/acceptance.test.ts tests/verdict.test.ts tests/brief-sections.test.ts`
- **Size:** standard. **Depends:** none.

**Checkpoint A:** tsc + full suite green, commit.

### T4 — The `acceptance` tool contract (B)
- [x] **Goal:** pure schema, description (≤ 600 chars; says: call first, before any code edit; a big order's
  planner registers its plan's acceptance criteria; how each kind is checked; additions only after the first
  edit) and reply text, like `report-tool.ts`.
- **Owns:** `src/engine/acceptance-tool.ts` (new), `tests/acceptance-tool.test.ts` (new).
- **Adds:** `ACCEPTANCE_TOOL`, `ACCEPTANCE_DESCRIPTION`, `ACCEPTANCE_ARGS`, `acceptanceReply`.
- **Tests first:** "description ≤ 600 chars and names first-edit, planner, kinds", "args accept the four kinds",
  "reply lists id, kind, phase; ids and counts are LTR-safe plain text", "reply after the edit says additions only".
- **Accept:** `bun --no-env-file test tests/acceptance-tool.test.ts`
- **Size:** quick. **Depends:** T3.

### T5 — Findings maths and risk-rule hits (B)
- [x] **Goal:** spec §5 `review-findings.ts` and `riskRulesHit`; no I/O.
- **Owns:** `src/engine/review-findings.ts` (new), `src/engine/order-size.ts` (`riskRulesHit` only),
  `tests/review-findings.test.ts` (new), `tests/order-size-rules.test.ts`.
- **Tests first:** "normaliseFinding drops numbers, hex, paths, punctuation", "S9.2 shares by file and overlapping
  lines within slack; by Jaccard when a file is missing", "oldSideRanges parses -U0 hunks, new and deleted files",
  "S9.1 resolveOpen fixed / persisted / dropped", "S9.3 permuteHunks keeps hunks, stable per seed, differs for ≥ 3
  hunks", "vote keeps 2 of 3, highest severity, drops singletons", "riskRulesHit names auth for src/auth/login.ts,
  money for billing/, migration for migrations/; none for docs".
- **Accept:** `bun --no-env-file test tests/review-findings.test.ts tests/order-size-rules.test.ts tests/order-size.test.ts`
- **Size:** standard. **Depends:** T3.

### T6 — The scorecard (B)
- [x] **Goal:** spec §5 `verify-scorecard.ts` over a reader interface (fake in tests; the ledger satisfies it after T2).
- **Owns:** `src/engine/verify-scorecard.ts` (new), `tests/verify-scorecard.test.ts` (new).
- **Adds:** `Scorecard`, `ScorecardReader` (`verifiedRows`, `findingStats`, `todoById`, `verificationsForOrder`),
  `scorecard`, `scorecardLine`.
- **Tests first:** "S6.2 verdict counts, mismatch rate 40%, unreported orders, rows without verifyMode skipped",
  "contracts: eligible = standard+big orders, agreed = with agreedRequired > 0", "tester pass/fail/unknown from
  tester evidence", "fix rate per profile: open of an ended todo counts as expired", "line wraps every number LTR".
- **Accept:** `bun --no-env-file test tests/verify-scorecard.test.ts`
- **Size:** standard. **Depends:** T3.

### T7 — App under test and the policy's `app` section (B)
- [x] **Goal:** spec decision 9: parse, hash and accept `app`; start, wait, stop on loopback.
- **Owns:** `src/engine/verify-policy.ts` (`app` parse, in hash, `start[0]` in `programs`),
  `src/engine/app-under-test.ts` (new), `tests/app-under-test.test.ts` (new), `tests/verify-policy.test.ts`,
  `tests/fixtures/tester-app/server.ts` (new: a Bun server with `/health`, an EN and AR page and `/api/item`).
- **Adds:** `AppSpec`, `startApp`, `AppDeps` (spawn, fetch, freePort, now).
- **Tests first:** "app.url must be http://127.0.0.1 or localhost; other hosts invalid", "app changes the policy
  hash", "S8.4 startApp: {port} replaced, ready on /health, URL on 127.0.0.1", "exit before ready → ok:false with
  log tail", "ready timeout → ok:false", "stop and abort kill the process group".
- **Accept:** `bun --no-env-file test tests/app-under-test.test.ts tests/verify-policy.test.ts`
- **Size:** standard. **Depends:** none (T1 for the timeout knobs' names only).

### T8 — Shared fresh runner and the tester (B)
- [x] **Goal:** extract `runFreshHelper` from `reviewChange` (`review.ts:161-231`) with no behaviour change; build
  `tester.ts` on it: prompt, `tester_report` and `app_request` tools, the Playwright server spec, the escalation
  allow-list, `gradeTester`.
- **Owns:** `src/engine/review.ts`, `src/engine/tester.ts` (new), `tests/review.test.ts`, `tests/tester.test.ts` (new).
- **Tests first:** `tests/review.test.ts` — all existing cases unchanged (S8.6) + "runFreshHelper passes
  allowEscalation and extra servers"; `tests/tester.test.ts` — "prompt: items, URL, locales, ar is rtl and numbers
  stay LTR, unknown when not seen, no code fixes", "S8.3 escalation allows the list on the origin, denies
  run_code_unsafe, file_upload, evaluate, off-origin navigate, Bash, Write", "app_request refuses another origin,
  caps body and response, records ids", "S8.1 gradeTester fail / unknown (missing item, missing AR capture on a
  visible item, invalid capture) / pass", "no tester_report → called false".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/review.test.ts tests/tester.test.ts tests/verify-producers.test.ts`
- **Size:** standard. **Depends:** T1, T3.

**Checkpoint B:** tsc + full suite green, commit.

### T9 — Verify core: the tester step and the contract block (C)
- [x] **Goal:** spec §6: profile adds `tester`; `verify()` runs tester after reproduction and before review, only
  when nothing failed; the contract rule blocks before any worktree; `ProducerOut.reviewFindings` and
  `Verification.reviewFindings` pass through (not stored by `verify`).
- **Owns:** `src/engine/verify-profile.ts`, `src/engine/verify.ts`, `tests/verify-profile.test.ts`, `tests/verify.test.ts`.
- **Adds:** `ProfileInput.testerItems`, `VerifyInput.contract?: { required: boolean; agreed: number }`.
- **Tests first:** "tester required only with tester items and the knob", "tester runs after reproduction, before
  review; skipped when a check failed", "S7.6 contract required + agreed 0 + success claim → blocked with the reason,
  no worktree, cacheable", "contract absent → today's result", "reviewFindings carried to the result".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/verify-profile.test.ts tests/verify.test.ts`
- **Size:** standard. **Depends:** T1, T3.

### T10 — Producers: tester, structured review findings, the vote (C)
- [x] **Goal:** spec §6 1.8 producer, 1.9a findings out, 1.9b vote.
- **Owns:** `src/engine/verify-producers.ts`, `tests/verify-producers.test.ts`, `tests/tester-planted-defect.test.ts`
  (new), `tests/review-vote.test.ts` (new).
- **Adds:** `ProducerDeps.tester?`, `.startApp?`, `.sizeRules?(project)`; producer `tester`; review producer
  returns `reviewFindings` and runs the vote when eligible.
- **Tests first:** "S8.2 no app → blocked; start fails → blocked 'tester unavailable: the app did not start'
  (worker-fixable); provider codex without pin → unavailable; sealed bundle → unavailable", "captures copied to the
  store; refs on capture evidence; tester passes become acceptancePasses", "S8.5 planted defect: the fixture app with
  a mirrored AR phone number and a scripted tester answer → result fail naming a2 only; a1 and a3 pass", "S9.4 vote
  only for big + rule hit + knob; three permuted diffs; 2-of-3 kept; fewer than quorum → unavailable; settle off",
  "single review findings carry profile review, pass 0".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/verify-producers.test.ts tests/tester-planted-defect.test.ts tests/review-vote.test.ts`
- **Size:** big (split vote into its own commit). **Depends:** T5, T7, T8, T9.

### T11 — Hub and daemon wiring (C)
- [x] **Goal:** the hub gives the producers their deps (tester runner, `startApp`, size rules, provider check),
  writes `review_findings` after it records a verification, resolves open findings with `git diff -U0`, and exposes
  `scorecardReader()`.
- **Owns:** `src/engine/verify-hub.ts`, `src/daemon.ts`, `tests/verify-hub.test.ts`.
- **Tests first:** "findings stored with verification id, todo, profile, kept", "a later review at a new head
  resolves fixed / persisted / dropped; same head resolves nothing", "codex own-work: tester unavailable unless
  tester.provider is claude", "budget reserve holds the tester and the vote (unavailable)", "no hub on ingress deps
  (unchanged)".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/verify-hub.test.ts tests/report-wiring.test.ts`
- **Size:** standard. **Depends:** T2, T10.

**Checkpoint C:** tsc + full suite green, commit.

### T12 — The `acceptance` tool in dispatch, live items in the finish (D)
- [x] **Goal:** spec §6 1.7: attach the tool on both paths; per call read todo items, compute `codeEdited`
  (fail closed), validate, `mergeProposal`, `updateTodo`, event `acceptance_proposed`; the finish reads items live
  and passes `contract` to `verify`.
- **Owns:** `src/engine/dispatch.ts` (tool attach near `:3264`, private handler near `:1652`, start facts near
  `:1691`), `src/engine/main-workspace-runtime.ts` (handlers type), `src/engine/verify-finish.ts`
  (`acceptance: () => AcceptanceItem[]`, `contract`), `tests/acceptance-wiring.test.ts` (new), `tests/verify-finish.test.ts`.
- **Tests first:** "S7.4 attached only with hub, mode ≠ off, workerItems, todo id; absent on consult, CUSTOMER_CHAT,
  ingress deps", "S7.5 a call writes the items and one event; an invalid call writes nothing", "git error → treated
  as edited", "S7.8 the finish verifies with items added during the run", "S7.6/S7.7 observe and enforce verdicts
  with minSize standard; lateCounts", "no todo + rule on → blocked 'no todo to hold acceptance items'".
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/acceptance-wiring.test.ts tests/verify-finish.test.ts tests/report-wiring.test.ts tests/dispatch-verify.test.ts`
- **Size:** standard. **Depends:** T4, T9, T11.

### T13 — Observe unreported line and the contract line (D)
- [x] **Goal:** spec §6 1.6 result line; one verification-section line when the contract rule is on for the order.
- **Owns:** `src/engine/dispatch.ts` (end lines near `:2611-2652` and the 🔎 line near `:2824`),
  `src/engine/brief-sections.ts` (`VerificationSectionInput.contract?`), `tests/dispatch-verify.test.ts`,
  `tests/brief-sections.test.ts`.
- **Tests first:** "S6.1 observe + knob: result line and dispatcher report say 'report: none — unreported'; no
  🔎 line for it", "knob off: byte-identical output", "a cut run names its failure", "contract line present only with
  the rule; section ≤ 900 + one line", `tests/brief-ceilings.test.ts` unchanged.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/dispatch-verify.test.ts tests/brief-sections.test.ts tests/brief-ceilings.test.ts tests/dispatch.test.ts`
- **Size:** quick. **Depends:** T12.

### T14 — Operator surfaces (E)
- [ ] **Goal:** `/usage` scorecard line per verified project and the fix rate; `/verify score [project] [days]`;
  `DashProject.scorecard` and its console section; AR and EN keys; numbers LTR.
- **Owns:** `src/engine/commands.ts` (`renderUsage` `:1245`, `verifyCommand` `:1316`), `src/engine/dashboard.ts`
  (`DashProject` `:30`), `src/frontends/web/app.ts` (project view near `:1824`),
  `src/frontends/web/locales/en/console.json`, `src/frontends/web/locales/ar/console.json`,
  `tests/commands.test.ts`, `tests/project-dashboard.test.ts`.
- **Tests first:** "S6.3 /usage with scorecard.enabled adds one verdicts line per project; off unchanged", "S6.4
  /verify score neo 14; unknown project → usage", "S9.6 fix rate per profile in the line", "S6.5 project view
  carries scorecard"; `tests/catalog-sync.test.ts` — the new keys exist in both catalogues.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test tests/commands.test.ts tests/project-dashboard.test.ts tests/catalog-sync.test.ts tests/dashboard.test.ts`
- **Size:** standard. **Depends:** T6, T11; after P0's edits to these files.

### T15 — Live proof and docs (F)
- [ ] **Goal:** the opt-in live probe of the tester on Sonnet against the fixture app; docs.
- **Owns:** `tests/sdk-live/tester-planted-defect.live.test.ts` (new), `docs/CONFIG.md` (final check),
  `docs/HISTORY.md`, `docs/metrics.md` (scorecard and fix rate), `docs/tools/` card for `acceptance` if the
  catalogue lists worker tools.
- **Tests first:** the live probe (skipped unless `NEO_LIVE=1`): "the real tester fails a2, never passes a2, and
  returns captures for ar and en"; record the run's tokens in the test output.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test` (full suite) and, once, the live probe by hand.
- **Size:** quick. **Depends:** T10–T14.

**Checkpoint final:** tsc + full suite green, commit. Report "built on dev, not live". The operator's steps are spec
§10. The 5-golden-UI-order proof and the vote's replay table wait for ADR-0114's replay (program steps 1.3, 1.4).
