# Bounded baseline-fixture repair plan

Status: built locally on dev in `84dbc48`; configured planner final review approved.
No production code or runtime configuration changed. The root reran the three complete
files: 102 pass, 0 fail, 382 assertions; `bunx tsc --noEmit` and `git diff --check` exited 0.
Logs: `/tmp/neo-wcca-baseline-fixtures-lead-tests.log` and
`/tmp/neo-wcca-baseline-fixtures-lead-tsc.log`. Full-suite clearance remains open.

## Evidence and classification

1. **CF.20: incomplete fake-runner lifecycle, not an atomic queue-effect regression.**
   `/tmp/reverify-customer-baseline.log` and `/tmp/reverify-customer-isolated.log` each report
   15 pass / 1 fail, with the second operator run absent at `tests/todo-customer.test.ts:127`.
   The shared fake `start` at line 36 ignores RunHandlers and resolves `s1` without reporting
   launch history. Queue completion releases successors (`src/engine/todo-queue.ts:764`),
   but dispatch resumes that recorded SDK session and checks its previous selection
   (`src/engine/dispatch.ts:959`). With no history and no measured transcript token count,
   `decideWorkerTransition` returns `wait:legacy-context` (`src/engine/context-policy.ts:81`).
   The launcher selection itself preserves operator lastSeen (`todo-queue.ts:1139`).
   Fixed sleeps additionally fail to synchronize with asynchronous dispatch completion.

2. **F1: same missing launch history, plus an incomplete completion wait.**
   `/tmp/neo-wcca-async-dispatch-baseline.log` records the failure on unchanged
   `e4c486975df4a23ef7e0c0261a1e49e393b1995e`, confirmed by the adjacent SHA text file.
   `tests/dispatch-verify.test.ts:102` captures handlers but never emits launch history;
   F1 resolves `s1`, sleeps 20 ms, and immediately retries at line 495. Retry does not
   start and dereferencing its order fails at line 497. The production transition guard
   must stay fail closed. The original-first-base verification assertions remain required.

3. **Cache-TTL/idle-time test: non-hermetic fixture; existing seam is sufficient.**
   The actual file is `tests/context-policy.test.ts`, not `tests/context.test.ts`.
   `writeFakeTranscript` at line 60 writes into the real Claude home directory; the test
   at line 181 also removes that directory. `sessionContext` already accepts
   `{ projectsDir, now }` (`src/engine/context-policy.ts:432`). No production cache-path
   injection, HOME override, host permission change, or external runtime is necessary.

4. **Four additional context/mock failures: exact identity remains unverified.**
   A bounded search of top-level `/tmp/neo-wcca-*.log` found no matching four failures.
   `tests/dispatch.test.ts` is unchanged from e4c4869; it already has historical launch
   facts for ratio-policy fixtures at lines 1255/1282/1315/2358 and its drivenStart
   emits launch history at line 1661. Do not rewrite those fixtures speculatively.
   Obtain the exact four names and log path before assigning fixes.

## First worker: one small, test-only repair

One implementation worker owns **tests/todo-customer.test.ts**,
**tests/dispatch-verify.test.ts**, and **tests/context-policy.test.ts**. Apply CF.20 first,
then the two bounded follow-on fixtures below. Other workers are active; preserve their
changes and do not edit dispatch, queue, adapters, runtime, or CI configuration.

- Keep the existing CF.20 regression test and all assertions.
- Type its fake handlers as RunHandlers. When the fake exposes its SDK session ID,
  emit `handlers.onEvent('worker_context_launch', payload)` before resolving `done`.
  Use the captured RunDeps provider/model/effort and normalize ordinary/big context
  exactly as the real runner does; never invent a 1M capability or seed unrelated IDs.
  The canonical API is RunHandlers.onEvent, **not RunDeps.onContextLaunch**.
- Add a local promise latch for the run identified by its task (including an already-seen
  lookup). CF.20 awaits actual first and successor starts; remove its settle delays.
  No polling, extra timeout sleeps, runtime models, weakened expectations, or production
  bypass. A missing launch must still fail under the test runner's ordinary bound.
- Assert the fake event produced selection facts for the same returned SDK session.
  Preserve second-run SUB_CHAT and no-customer-reply assertions. Retain the adjacent
  launcher-origin, queued-status, and customer-launcher refusal coverage.
- Run the unchanged focused test first as red if required by the implementation workflow,
  then CF.20 and the complete customer test file after editing; finish with typecheck.
  Each run gets its own background process and `/tmp/neo-wcca-baseline-cf20-*.log`.
  Do not use a shell timeout wrapper or combine with the full suite.

## Follow-on fixtures for the same worker

**F1:** own `tests/dispatch-verify.test.ts` only. Correct its fake launch event at the
existing drivenStart seam. F1 uses a first-run `hooks.onEnd` promise before retrying,
then a second-start latch before dereferencing its order. Keep first-base-versus-new-HEAD
assertions in both ledger and verifier inputs. Keep failed-run semantics and all enforce
gates. Run F1 then that test file; no broader test helper rewrite is justified.

**Idle-time fixture:** own `tests/context-policy.test.ts` only. Allocate a unique tmpdir
projectsDir; return it with folder/session ID; pass it into both success and missing-file
calls; clean up in finally. Use statSync(transcript).mtimeMs plus an injected now to assert
an exact positive idle duration, retaining zero on missing input. Remove unused homedir
import. Test the existing idle-time case then the file. No production change or new ADR:
this reuses an existing dependency-injection seam rather than selecting new architecture.

The parent confirmed that the unidentified four test names are unavailable. They are
excluded from this repair; do not change already-seeded context fixtures. Tests about
unknown legacy sessions must retain missing history and assert refusal.

## Acceptance and remaining boundary

- CF.20 proves customer submission cannot replace the operator launcher.
- F1 proves retry verification uses the todo's original base across changed HEAD.
- Idle-time test proves mtime arithmetic and missing-file fallback without home writes.
- Production transition behavior and unknown-session refusal are unchanged.
- Focused files and typecheck pass with exact logs; full-gate completion remains open.
- Known localhost MCP 401-versus-403 policy failure (#995) is not re-probed. No full suite,
  model invocation, network access, runtime changes, publication, or CI launch is authorized
  by this repair plan. Independent WCCA source integration continues.

## Completed source checkpoint

- [x] Preserve CF.20 assertions and synchronize real fake-launch history, task start and both completion reply sinks.
- [x] Preserve F1 original-base assertions and await lifecycle completion and successor start.
- [x] Isolate idle-time transcripts through existing projectsDir/now seams; no HOME writes.
- [x] Configured planner final review and root focused checks.
- [ ] Whole frozen installation/typecheck/test gate in a supported executor; current localhost MCP policy blocker remains separate.

## Dispatcher settlement fixture follow-on

The caller safety fix in `cac5afc` now waits for SDK completion before releasing ownership. Six old interrupt mocks never settled their original `done` promise. Their original no-drain baseline passed6 cases; after the real drain fix they failed6. Corrected only their fake cancellation lifecycle, including the silent async generator; all assertions/deadlines remain unchanged. Frozen two-file patch SHA256 `bffb77b433f1961629d3180e13400770a0756275a9e0a2d7da75e8e4df553e6f` received configured planner final approval. Worker and reviewer full two-file suite156pass/570assertions; reviewer retained delayed SDK/live-fetch ownership test1pass/12assertions; root broader dispatcher/customer/lanes/queue/verification/replay cohort313pass/1,446assertions. Root full typecheck exited0 (`/tmp/neo-wcca-dispatch-regression-lead-tsc.log`). The two-file checkpoint is `fd0b92d`; no whole-suite/scanner clearance.

- [x] Reproduce six stale mock failures after the real drain fix.
- [x] Correct SDK/query cancellation lifecycle without removing assertions or changing deadlines.
- [x] Planner final review and root broader regression suite.
- [x] Read root typecheck result, commit the two-file fixture checkpoint and record its SHA (`fd0b92d`).
