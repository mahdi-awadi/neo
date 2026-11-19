# Best of N only for risky big orders

**Status:** accepted for build (plan v2 track Q, step Q.4, 2026-11-19). Built as a tested core on branch `track-q`.
Off by default (`bestOfN.enabled: false`). Wired in the todo queue (amendment 2) and the daemon seam (amendment 3);
W8 workspace resources are not composed, so every order still runs once.
Plan: `docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §5 Q.4.
Related: ADR-0072 (order sizes and risk rules), ADR-0109 (W8 main slots and owned worktrees), ADR-0113 (P0 pace
signal), ADR-0115 (verdict, review vote, `review_findings`), ADR-0114 (golden set and replay).

## Context

- An order of size `big` that touches auth, money or a migration is where a wrong change costs most. Today it runs
  once. The engine verdict (ADR-0085) and the measured reviewer (ADR-0115) can already judge one attempt.
- Other agents run several attempts and keep the best one. That costs N times the tokens of the order.
- W8 (ADR-0109) can give an order its own main worktree, but its execution path is dormant: on 2026-11-19 no code
  calls `attachWorkspace` on the queue admission (`queue-main-workspace.ts`), and `docs/CONFIG.md` lists the parallel
  configuration as dormant. So two worktrees for one order cannot be placed on a live build yet.
- Plan v2 §3 rule 4: a feature that claims to make Neo better carries its golden-set race result. There is none yet.

## Decision

1. **Who.** An order runs `bestOfN.n` (default 2) attempts only when all of these hold; any missing fact runs it once
   (`bestOfNPlan`, fail closed):
   - `bestOfN.enabled` is on;
   - the order is `big`;
   - before launch it hits a rule in `bestOfN.rules` (default `auth`, `money`, `migration`): the rule that moved it up
     (its size-up), or a path its approved plan names (`riskHitsBeforeLaunch`). Never the end-of-run diff;
   - verify is `enforce` for the project (the verdict must decide);
   - the P0 pace signal says the week is on pace (`paceAllowsBackground`); unknown pace is not on pace;
   - W8 can place `n` main worktrees now (configured slots and placement). Neo never raises a cap to make room.
2. **Where.** The fork is at the execution todo, after the plan is approved: one plan, one plan card, N attempts.
3. **Which one is kept** (`pickAttempt`, pure): a verified attempt (run ended ok, verdict `ready`, verification `pass`)
   beats one that is not; between verified attempts, fewer kept review blockers, then fewer majors; a tie goes to
   attempt 1. When none is verified, the first attempt that ran to its end (not crashed, not stopped) stands: the
   same outcome as today's single attempt.
   **Known limit:** with today's reviewer any kept finding makes the review evidence fail, and a failed review fails
   the verification. So two verified attempts both have zero kept findings, and the blocker and major tie-breaks
   never decide: attempt 1 wins every tie. They are kept so a later reviewer setting (findings that do not fail the
   check) needs no new rule.
4. **The rest are discarded** through W8's own settle path (the runner's `discard` seam). This ADR adds no delete,
   reset or merge code. A discard that fails is one alert; the worktree is kept for the operator.
5. **The wait ends by itself** (plan v2 §3 rule 2). An attempt that throws counts as `crashed`. Each attempt is a
   dispatch run, which already ends on a stall abort, `/kill` or a reload. As a last bound, an attempt still running
   `bestOfN.siblingWaitMs` (default 2 hours) after the first one ended is stopped, discarded and named in ONE alert.
6. **Cost.** An eligible order costs about `n` times its tokens and minutes (two full runs, two verifications, two
   reviews). It runs only on pace, so it spends only the week's slack. No gain is claimed: the knob stays off until a
   before-and-after replay table on the risky big entries of the golden set (ADR-0114) shows a better pass rate per
   token. The operator turns it on.

## What is built

- `src/engine/best-of-n.ts`: `bestOfNPlan`, `riskHitsBeforeLaunch`, `pickAttempt`, `runBestOfN` (the runner takes a
  seam: start, keep, discard, alert). Tests: `tests/best-of-n.test.ts` (eligibility, pick, crash, a sibling that never
  ends, a failed discard).
- Config `bestOfN` (`src/engine/proof-cfg.ts`, `docs/CONFIG.md`).
- Queue wiring: see amendment 2. Not built: the daemon composition (the `bestOfN` seam and W8 resources).

## Amendment 1 (2026-11-19): a tie-break that can decide

The blocker and major tie-breaks never decide today (see the known limit in decision 3): two verified attempts always
had zero kept findings, so attempt 1 won every tie. `pickAttempt` now continues with two measured signals:

1. **Fewer tokens.** The tokens the attempt's order spent, from the spend journal (`ledger.orderTokens`, summed by
   `totalTokens`). Two runs of the same brief almost never spend the same tokens, so this signal decides.
2. **Fewer changed lines.** Lines added plus deleted against the attempt's base. A smaller change is easier to review.

A signal decides only when both attempts measured it; an absent value is skipped, never guessed. A full tie still
goes to attempt 1. Findings stay first: fewer tokens never beats fewer blockers. Rejected: cost in USD (it follows
the model price, not the work) and wall time (it follows the host load).

## Amendment 2 (2026-11-19): wired in the todo queue

The queue (`todo-queue.ts`, `best-of-n-queue.ts`) now runs best of N through W8's own admission. Off is today's path:
with no `bestOfN` seam, or `enabled` false, the queue reads nothing more (test: same todo rows, events and workspace
states as a queue built without the seam).

1. **Fork.** After the execution todo's own W8 claim is a prepared *worktree* (never canonical), the queue reads the
   seam's facts and `bestOfNPlan`. When it says `n`, the queue adds `n - 1` sibling todo rows (ledger v35 `best_of`
   = the original todo; same brief, size, checks; work class `background`) and claims and prepares a worktree for
   each through the same admission. A held background (reserve, cooldown), a claim that waits or comes back
   canonical, or a failed prepare cancels the siblings and runs the order once, with one `todo_best_of_n_once` event.
   W8 keys a worktree by its root todo, so each attempt is its own row: two attempts never share a folder.
2. **Run.** Each attempt is an ordinary dispatch in its own worktree and is verified as usual. Its end and its
   workspace finalization are held for the pick; no attempt queues a handoff continuation of its own.
3. **Pick.** `runBestOfN` waits (with `siblingWaitMs`) and `pickAttempt` decides from the measured facts
   (`attemptFactsFor`: verdict and verification from the end or the order's recorded outcome, kept findings, tokens).
4. **Keep.** The kept attempt's end goes through today's `finish` once (all todo effects), then W8 settles it with
   its real outcome, so only it can import. A kept sibling becomes an ordinary todo (`best_of` cleared) and takes the
   original row's links (plan, notes, legs).
5. **Discard.** Every other attempt's todo is cancelled ("discarded — attempt k was kept") and W8 settles it with
   `discard`: the new `MainCheckout.discard` removes a finalized checkout that was never imported, under the same
   canonical lock and root lease as `remove`, after a check that no canonical ref exists. This replaces decision 4's
   "no delete code": a loser is removed, not kept. A checkout without `discard`, or a discard that fails, keeps the
   loser (retained or quarantined, with W8's attention item).
6. **Restart.** A sibling row found without its live group (after a restart) is cancelled, never run alone
   (`todo_best_of_n_orphan`). Its worktree is recovered by W8 as any other and never imported.

**Not done yet:** the daemon does not pass the `bestOfN` seam, and it does not attach W8 workspace resources
(`attachWorkspace`; its boot facts say git, Docker and the sealed profile are unavailable). Until both exist every order
runs once. The seam needs: the verify mode per project, the P0 pace signal, the risk hits (`riskHitsBeforeLaunch`
with the approved plan's paths, which no reader extracts yet), and `parallelSlots`. Changed lines are not measured
per attempt yet, so that tie-break is skipped until a reader exists. The operator alert text is English only, as the
queue's other alerts.

## Amendment 3 (2026-11-19): the daemon seam

- `src/engine/best-of-n-boot.ts` `bestOfNQueueDeps`: with `bestOfN.enabled` off at boot it returns `{}`, so the daemon
  passes no seam (test: `tests/best-of-n-boot.test.ts`). On, the seam is read live at each launch and reads as absent
  when the live config turns the knob off. Its facts: the todo's size; `verifyModeFor(cfg.verify, project)`;
  `riskHitsBeforeLaunch` with the size-up only (no reader extracts the paths an approved plan names, so none are
  passed: fewer hits, run once); P0's `paceAllowsBackground(now)` through a holder set once the spend journal exists
  (before that, pace is unknown: run once); `parallelSlots[project] ?? 1`, as W8's boot admission reads it.
- A fresh execution todo carries a size-up only when the size guard moved an earlier run of it up (a retry or a
  continuation). So today most risky big orders have no risk hit before launch and run once.
- Changed lines: the seam may give `changedLines(workspace)`. The queue reads it when an attempt's workspace is
  finalized (before a discard removes it); `changedLinesOf` sums a `git diff --numstat --summary -z` with the size
  guard's parser. A failed read is one fault report and leaves the measure absent. The daemon gives no reader yet:
  an owned worktree is read only through W8's private git (`createMainWorkspaceGit(...).numstat`, run in the sealed
  executor), and that is part of the W8 resources below. Host git on a worker-written checkout is not used.
- **W8 resources are not attached.** No production code builds `MainWorkspaceDeps` (the checkout with its canonical
  lock, hook reader, private container run and import approval, the operation lock, `reconcileResources`); only tests
  do. `launch-admission.ts` fixes `gitAvailable`, `sealedProfileAvailable`, `localExecutorAvailable`, `dockerAvailable`,
  `checkImageLocal` and `frozenChecksAvailable` to `false`: no probe runs, so no config value changes them. Before
  those facts are read, every project has one slot (`parallelSlots` is empty), so placement is `canonical`; and
  `parallel.checkImages` is empty and `parallel.localDockerHost` is unset (config of 19 Nov 2026). The queue forks only
  a prepared worktree, so turning `bestOfN.enabled` on today changes nothing. Composing W8 is its own step (ADR-0109).
- The alert and the result texts are engine texts on Telegram and in the todo row, in English as the queue's other
  alerts; the web console shows the todo's result as stored data, not as catalogue text.

## Amendment 4 (2026-11-19): real launch facts, the W8 composition and the plan's paths

- **Launch facts are probed** (`src/engine/launch-probes.ts`), only for a project with `parallelSlots` > 1. Each probe
  runs in the background; its result is cached for `parallel.probeTtlMs` and re-probed from half that age on a read
  (so a claim's rechecks across a long prepare do not see a fact go stale); placement reads the cache synchronously.
  Before the first result, once it is older than the time to live, and on any error, timeout or unset setting, a
  probed fact is false.
  - `gitAvailable`: `rev-parse HEAD` in the canonical folder with `parallel.gitBinary` and `parallel.gitHome`.
  - `localExecutorAvailable`: `parallel.localDockerHost` passes W8's `validateLocalDockerEndpoint`, and the owned
    root, Docker binary and Docker config are set.
  - `dockerAvailable`: the daemon answers `version` on that endpoint (no ambient `DOCKER_HOST` or context).
  - `checkImageLocal`: `image inspect` of `parallel.checkImages[project]` on that endpoint shows that digest
    (the executor's own check, `localImageInspection`). Never a pull.
  - `sealedProfileAvailable`: a sealed main-workspace runtime producer is composed. The daemon composes none, so it
    is `false`.
  - `frozenChecksAvailable`: the canonical folder has an operator-accepted verify policy (ledger read).
  These meanings of `gitAvailable` and `frozenChecksAvailable` were chosen here (W8's spec names the facts only).
  Amendment 3's "W8 resources are not attached" and "no reader extracts the paths an approved plan names" are
  superseded by this amendment.
- **W8 composition** (`src/engine/main-workspace-compose.ts`): the daemon builds `MainWorkspaceDeps` only when some
  project has `parallelSlots` > 1 and every host setting (`localDockerHost`, `ownedRoot`, `gitBinary`, `gitHome`,
  `dockerBinary`, `dockerConfigDir`) is set. It calls `attachWorkspace` once at boot (restart-gated) and runs
  `recoverMainWorkspaces` after the boot finalization recovery. The parts are W8's own: `makeMainCheckout`, the
  canonical lock (W8's keyed operation lock), `makeCanonicalHookReader`, `makeMainCheckExecutor` on a freshly
  validated endpoint and the owning todo's project image, `createWorkspaceOperationLock` and
  `reconcileWorkspaceContainer`. An unreachable executor is never removal proof: a recorded container is quarantined.
- **Fail closed where no producer exists:** import approval returns none (no persisted, revision-bound gate producer),
  so no result is imported and the private branch is retained; the executor has no commit authorization (no
  security-clearance producer), so a private commit refuses; `capacity` is zero, so only the queue's live admission
  may reserve.
- **Changed lines:** with W8 composed, the seam's `changedLines` re-reads the attempt's workspace row and runs W8's
  private numstat (`createMainWorkspaceGit(...).numstat` in the sealed executor) against the base, summed by
  `changedLinesOf`. A replaced attempt, an unreachable executor or a missing image is not measured.
- **Risk hits from the plan:** `approvedPlanPaths` reads the plan the todo executes when it is `approved` or
  `executing` and its file still matches the row's registered hash (`reviewHash`, ticks ignored). An approved plan
  edited later keeps its status with the new hash, so this is the latest registered text, not an approval record. `planNamedPaths` keeps only
  backticked repo-relative paths (no absolute, `..`, glob, URL or command). Any other case gives no paths.
- **With today's config nothing changes:** `parallelSlots` is empty, so no probe runs, nothing is composed, and every
  fact is `false` (test: `tests/daemon-launch-admission.test.ts`).
- The workspace `attention` callback records a `main_workspace_attention` event only; it raises no attention item
  (a new attention kind needs its catalogue texts). No workspace can exist yet, so nothing can reach it today.
- **What remains before a worktree is placed:** the sealed `DispatchMainWorkspaceRuntimeProducer` composition
  (`makeMainWorkspaceRuntime` with its security, fetch, helper, handoff and review services); a revision-bound
  import-approval producer; the commit security-clearance producer; the operator's host settings and a local check
  image; an attention item for a quarantined workspace; a socket trust setting (a stock `root:docker 0660` socket
  fails the executor's trust check, since only uid/gid 0 and the engine's own are trusted); and supported-host
  container integration proof (W8 Task 12).

## Rejected

- **Best of N on every order, or every big order.** N times the cost where a wrong change is cheap to fix.
- **Pick by the worker's claim or its summary.** Text is not evidence (ADR-0085); the verdict and the kept findings are.
- **Pick by a model judge reading both diffs.** A new model call per order and a second grader beside the measured
  reviewer. The reviewer already ran on each attempt; its kept findings are data.
- **Decide eligibility from the end-of-run diff** (as the review vote does). The attempts must start before the diff
  exists.
- **Run both attempts in one worktree, one after the other.** It doubles the time and the second attempt sees the
  first one's files.
- **Fork the order before the plan.** Two plans and two plan cards for one order; the operator approves one plan.
- **Raise the slot or host caps for the second attempt.** The caps are the operator's; best of N waits for room and
  otherwise runs once.
- **Let the laggard run on after a pick.** Its tokens buy nothing once one attempt is kept.
- **N = 3 or more by default.** No measurement says a third attempt pays; `n` is a knob.

## Consequences

- Off by default and not wired: today's behaviour, byte for byte.
- To switch it on: W8 worktree execution live, verify `enforce` on the project, a replay table that shows the gain,
  then `bestOfN.enabled: true` (restart-gated).
- The fix rate (ADR-0115) counts the kept attempt's findings only; a discarded attempt's verification stays in the
  ledger as data.
