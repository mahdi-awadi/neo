# A bug fix starts with a suspected cause and ends with a supported one

**Status:** accepted (2026-11-06; world-class plan W2, approved with the plan, todo #1181). Built on `dev` at ed2e994 (T1-T29), not live (ADR-0054).
Every part is off by default; one deliberate exception is named in Decision 9.
Spec: `docs/superpowers/specs/2026-11-06-wcca-w2-find-the-bug.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w2.md`.
Related: ADR-0004 (a loop prompt is a standing brief), ADR-0006 (governor hook), ADR-0009 (a fixed procedure is an
engine job), ADR-0016 (derived thread state), ADR-0018 (attention items), ADR-0043 (project notes), ADR-0054 (done
means live), ADR-0067 (history firewall), ADR-0068 (a busy folder skips a loop), ADR-0069/0081 (push and publication),
ADR-0084 (bounded commands; workers run as the engine's user), ADR-0085 (verified done), ADR-0087 (production
telemetry, proposed).

## Context

The operator's first problem is "it is often hard to find the issue". Measured failure analyses agree on the shape:
the agent usually finds the right file, then fixes a symptom downstream of the cause, or stops at the first plausible
cause (research report 2026-11-02). W1 made "done" an engine verdict, but a bug order is checked like a feature:
the checks pass at the head. Nothing makes the worker name the cause before it edits, nothing proves that its new test
catches the bug, and nothing follows the error after the fix ships.

The loops that do unattended work have the same weakness one level up: a loop wakes a model even when there is
nothing to do, a new loop acts before anyone has seen what it would do, its token spend is not recorded, and the
`error-sweep` built-in reads a log file that nothing writes.

## Decision

1. **Cause before code.** A `bug` order (when the project's bug flow is on) gets a `cause` tool beside `report`. The
   worker states a suspected cause: file and line, the condition, the first wrong state, why it is upstream of the
   symptom, a distinguishing experiment, the hypotheses it rejected, and at least one observation (a log line, a trace,
   a failing test, a reproduction script). The engine checks what it can check: the file exists, the line is inside
   it, a named test or script exists, no excerpt looks like a secret. A cause may also say "no defect found", with
   observations. Each statement is a new revision row in a `causes` table. A worker can never set `supported`.
2. **The cause gate.** One rule in the governor's shared `decide()` (hook and `canUseTool`): for a bug order with no
   suspected cause, a write to the project outside the test paths, the docs paths and `.neo/scratch/` is denied, and the
   reason names the `cause` tool. Bash write targets are read through `bash-walk`; `git apply` and `patch` are denied
   because their targets are hidden. In observe mode the rule only records. It is tool-level (workers run as the
   engine's user, ADR-0084 D3): a script that writes files is not caught, and Codex has no hook. The verification is
   the backstop for every path: a bug claim with no cause record is never `ready`.
3. **The reproduction gate.** The verification of a `ready` bug claim splits the change into its test-only part (the
   test paths) and the rest. In a clean worktree at the base commit it runs the project's declared `reproduce` command
   on the changed test files: first without the test patch (the control run must pass), then with it (every run must
   fail with an assertion). At the head every run must pass. Each side runs `reproRuns` times. A classifier assigns
   each run `pass`, `assertion_failure` or `setup_error`, from the runner's JUnit counts when the project declares a
   report, else from setup patterns first and assertion patterns second; anything it cannot place is `setup_error`. A
   setup error never counts as the required failure, and runs that disagree are flaky. On an overall pass the cause row
   becomes `supported`, bound to that verification. A `no_change_needed` claim on a bug needs a "no defect found" cause
   and the W1 reviewer.
4. **The reproduce command is policy.** `.neo/checks.json` gains an optional `reproduce` block (`run` with a `{files}`
   or `{dirs}` placeholder, timeout, fail exit codes, patterns, a JUnit path). It is part of the frozen, accepted
   verification policy (ADR-0085), so the operator sees it before it runs outside the governor, and a worker cannot
   change how its own reproduction runs. A policy without the block hashes exactly as before.
5. **Incidents follow facts.** An incident is one row per (project, fingerprint). Its state is derived on a heartbeat
   step from facts, never from a worker's word: `open` → `fix_verified` (a linked bug todo got the verdict `ready`) →
   `deployed` (the deployed sha contains the fix, or holds the regression test's blob, which covers squash merges; or
   the operator's tap) → `observed` (no new event for `observeDays`, and the source was read after that) → `resolved`
   (a regression test and no open todo). A new event after the fix was deployed reopens the same row and raises a
   needs-you item. This is ADR-0054 applied to errors: a fix is done when it runs and the error stays away.
6. **Incident sources are engine jobs.** Reading errors is a fixed procedure, so it is an engine job on the heartbeat
   (ADR-0009), not a loop: Neo's own `engine_fault` events (grouped by the fault reporter's signature), or a project
   command that prints one JSON line per error. The tracker adapter waits for decision 5. A production source is
   refused until the data policy of ADR-0087 allows it. Customer-lineage faults are left out with the history firewall
   (ADR-0067), and a secret-shaped excerpt is withheld.
7. **The error sweep queues bug todos.** The sweep is a script-only loop whose built-in action picks the top incidents
   (events × users × recency, no open todo, attempts and retry-after limits, a daily todo cap) and queues one `bug`
   todo per incident. The fix then runs through dispatch, so every W1 and W2 gate applies. A loop worker would bypass
   them all: it has no `report`, no cause gate and no verification. A cause in another project ends the todo with
   `handback`, and the engine opens one project note there (ADR-0043).
8. **`what_changed`.** A read-only in-process tool on operator paths: commits, dependency changes (parsed for
   `package.json`, `go.mod` and requirements files), config files, `.env.example` key names, migrations, and the
   engine's own events (deploys seen, updater runs, loop fires, approvals, dispatch verdicts, incidents) in a window
   from a sha, a date, the last deploy or the previous deploy. Every read is bounded, and the text is capped and says
   so. The deploy history is a new `deploy_seen` event that the scan records when the deployed sha changes.
9. **Loop hygiene.** A loop gate (a command through `runCommand`, or a built-in in code) decides whether a worker
   wakes; its output becomes the worker's context. A loop with a gate and no prompt is script-only: no worker, no
   tokens, and it ignores the busy-folder and throttle checks. The dream and secretary pre-checks become built-in
   gates. Also: a silence token, a quiet-loop alert, a one-shot `at` trigger, token counts for judge runs, per-fire and
   per-day caps, permission denials in the digest, an opt-in dispatch preamble, and a `loop_runs` table. **Observe
   mode** runs a loop's worker read-only, once, and sends only its report. It is the default for a newly created loop
   (config `loops.observeNewLoops`, default `true`). This is the one deliberate exception to "defaults keep today's
   behaviour": it affects only loops created after the build is live, and it only removes power until the operator's
   tap turns it off. `ask_operator` for loop workers waits for decision 4.
10. **Bisect stays a worker action.** The recipe (`docs/loops/bisect.prompt.md`) has the worker run `git bisect run`
    with its own oracle script in a separate worktree. An opt-in governor rule lints the oracle (a stub that always
    exits 0 is refused) and refuses `git bisect` in the main checkout.
11. **Durable data.** Ledger v20: `causes`, `incidents`, `loop_runs`, `project_todos.incident_id`, and new `loop_state`
    columns. The `events` table keeps the small audit trail.

## The plan's wording, re-mapped to the code

- The plan stores a cause as a `cause_recorded` event. Events are pruned at 50,000 rows, and incidents point at
  causes, so causes get their own table; the event stays as the trail.
- The plan's `flaky` is a reason of a `blocked` verification, not a new result or verdict. W1's verdict table stays.
- The plan adds count-first and hypothesis lines to the preamble (decision 11). The preambles have almost no headroom,
  so the bug lines go into W1's per-order verification section (bug orders only), and count-first goes into the
  telemetry tools' descriptions and is enforced in code (ADR-0087). The preamble and its ceiling tests do not change.
- The plan's error sweep is a loop worker that outputs a todo or a PR. A loop worker bypasses every dispatch gate, so
  the loop queues bug todos instead. "A PR" means a `ready` verdict with commits on the branch; the operator pushes
  (ADR-0069/0081).
- The plan's sweep gate reads the tracker. No tracker is chosen yet (decision 5), so ingest is an engine job over
  configured sources and the loop reads the ledger.
- The plan's `deployed` comes from W5's `deploys` table, which does not exist yet. W2 uses the existing deploy probe
  plus the new `deploy_seen` event.
- The plan names `codex_action` events. None exist. `what_changed` reads tool calls from `tool_actions` and approvals
  from `auto_approvals`.
- The plan says the cause gate covers `Edit`/`Write`. Bash also writes, so the gate reads Bash write targets too.
- 2.0.5's judge cost and judge timeout were built on 2026-10-27. W2 adds the token counts and the caps.

## Rejected

- **Deny every edit until a failing test exists.** A cause is often found by reading code and logs before a test can
  be written. The gate asks for a stated cause with an observation; the reproduction gate asks for the test.
- **Count any failure on the base commit as the reproduction.** A missing import, a syntax error and a missing fixture
  all fail too. Only an assertion failure counts, and the control run proves the failure comes from the new test.
- **Classify by exit code alone.** Most runners exit 1 for a missing module and for a failed assertion alike.
- **A mutation-testing gate on every dispatch.** It costs a full mutation run per order. The reproduction gate gives
  the one fact a bug fix needs: this test catches this bug.
- **An AI triage verdict the engine does not re-check.** Selection, dedupe, caps and states are code. AI only
  diagnoses inside a governed bug order.
- **The engine runs the worker's bisect oracle.** That would run worker-written code outside the governor.
- **Mark an incident deployed on merge, or on the worker's word.** Only a deploy fact or the operator's tap counts.
- **One incident row per occurrence.** The fingerprint is the dedupe key; occurrences are counts.
- **Tracker webhooks.** Neo polls (ADR-0018); a webhook would need a public endpoint.
- **A loop worker as the error-sweep fixer.** It would skip the claim, the cause gate and the verification.
- **Observe mode off for new loops.** A loop acts with nobody watching; its first fire should only report.

## Implementation amendment — 2026-11-10

The original decision-4 wait in point 9 is historical: loop-worker `ask_operator` support shipped as W2 T30 in `5cbcaf3625cc8ed90408917d57c948952bf32611` and remains opt-in (`loops.askOperator`, default false). Accepted ADR-0087 and `8ac50ce43f50e7a4d9720465f20e4b7475e926e5` also provide T31/T32 source implementation. This amendment records implemented decisions, not new runtime authority; backend credential/data-pipeline acceptance and actual activation remain separate. The [completion checklist](../superpowers/plans/2026-11-09-wcca-completion-status.md) preserves source and verification evidence.
