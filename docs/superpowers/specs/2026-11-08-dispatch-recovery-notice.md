# Preserve CCR's abnormal-run recovery notice

> **Permission update (2026-11-09):** Publication authorization statements below are historical and superseded. This docs audit permits local edits, tests and commits only. Git push/merge/pull, workflow launches/retries, image or artifact publication, deployment and remote CI configuration changes require fresh explicit operator approval.

The authorized branch consolidation must retain the distinct recovery behavior in CCR commit `aa18f751cb31c975361b0c8515d2de3fbc8d73e7` without restoring its obsolete brief assembly, ledger schema, or fixed 2,000-character verbatim limit. Execution is covered by the operator's branch-consolidation order.

## Existing seam and decision

Reuse `BriefParts` / `assembleBrief` in `src/engine/brief-sections.ts`, the existing `dispatch_end` event, and `Ledger.orderFacts`. This is a compatibility repair within ADR-0091's brief carrier, not a new domain or architecture; the existing Order and Verdict terms remain sufficient. Do not add a migration, a second outcome store, or a second verbatim builder.

Add a pure recovery section builder accepting only optional typed facts (`ok`, `timedOut`, `verdict`) and returning fixed engine text or no section. Add start/end markers for history extraction and one optional `BriefParts.recovery`. The section belongs to per-order prompt context, after the optional verbatim section and before verification in the brief carrier; in the system carrier, place it immediately after verbatim and before handoff. It must never enter the stable rules `systemAppend`.

The notice tells the worker to inspect the working tree, `git log`, and the relevant GitHub state before repeating a push, PR, deployment or message, and continue from confirmed state under the current order's permissions. It grants no authority, runs no command, and does not assert that an outside action succeeded. Its reason is selected from a finite mapping: stall (`timedOut === true`), unsuccessful run (`ok === false`), missing report (`verdict === "unreported"`), or verification no longer matching HEAD (`verdict === "stale"`), in that priority order. A stale verdict is not described as a stalled process.

Rejected: copying CCR's `verdictReason` into the prompt (untrusted text and obsolete event shape); scanning the newest 200 events globally (other projects can hide this project's previous run); interpreting absent verification as unreported (verification-off and intentional handoff have no verdict); rewriting current verification or verbatim behavior (unnecessary regression).

## Dispatch integration

- [x] At fresh operator-run brief construction, before recording/running the new order, query `eventsInWindow` for `kinds: ["dispatch_end"]`, the canonical dispatch `folder`, `limit: 1`, and `newestFirst: true`. Use an explicit nonnegative start and snapshot end inclusive of the current millisecond, respecting the API's exclusive `until`. Do not inspect other projects or impose an arbitrary recent-event count/lookback.
- [x] If an event has an order ID, read its current `orderFacts(...).verdict`; prefer that explicit current verdict over the event's verdict, falling back to the event when facts have no verdict. This covers observe-mode completion/reverification without changing schema. Only exact known enum values/booleans can influence fixed text; never interpolate prior reasons, summaries, event payloads or identifiers.
- [x] Read once and keep the resulting part stable across repeated `assemble()` calls. Query failures use the existing guarded engine-fault reporting pattern and do not fabricate a prior failure or stop dispatch.
- [x] Exclude customer, replay and delivery into an already-running session: these must not receive unrelated previous-run context. Fresh operator side-lane runs retain the existing canonical-folder event semantics. A successful latest event suppresses an older failed event; no event means no notice.
- [x] Keep `verbatimOrder.enabled`, `verbatimOrder.maxChars`, brief carrier choice and verification configuration unchanged. Recovery is a deterministic safety clarification of existing abnormal-run handling and adds no new rollout switch, environment setting, updater migration, or product UI. Worker instruction prose follows the existing brief-section convention; no literal web/Telegram UI strings are added.

## Acceptance criteria and failing tests first

- [x] Pure builder: each of stall, unsuccessful run, unreported and stale emits the intended fixed reason and outside-action reconciliation instruction. Mixed facts follow the stated priority. Missing/malformed facts and successful ready/no-change-needed facts emit nothing; a deliberately reported blocked/failed/handback/dropped verdict with `ok: true` alone is not misclassified as an abnormal run.
- [x] Injection safety: malicious multiline `verdictReason`, summary or unknown verdict cannot appear in output or alter instructions. Preserve permissions wording; recovery never asks the worker to bypass a gate.
- [x] Ledger selection: an older same-folder failure followed by a newer same-folder success emits nothing; a failure remains discoverable after more than 200 other-folder events; equal timestamps choose the most recently inserted event; no event emits nothing. Current order facts supply observe-mode unreported/stale and can supersede a stale event verdict after re-verification.
- [x] Integration: the recorded order task equals the worker prompt and contains the recovery section exactly once after repeated assembly. Customer/replay/live-delivery briefs have no recovery section. Exercise a fresh operator run with verification off as well as an observed/enforced verdict fixture; no missing report is inferred solely from verification being off.
- [x] Carrier compatibility: both providers and both carriers include the notice exactly once in per-order text; Claude's system append and Codex's cached rules stay unchanged. With no recovery, all existing bytes and section order stay unchanged. Verbatim disabled remains disabled, and configured verbatim truncation is unchanged.
- [x] History: real builder output is stripped using start/end markers while the surrounding task text remains. Test adjacent verification/verbatim sections and absent recovery.

## Implementation and verification

The assigned implementer owns only `src/engine/brief-sections.ts`, the brief-construction integration in `src/engine/dispatch.ts`, `src/engine/history/extract.ts`, and corresponding `tests/brief-sections.test.ts`, `tests/brief-carrier.test.ts`, `tests/history-extract.test.ts` and dispatch tests. Keep tests narrowly fixture-based; the recovered behavior needs no external network or Docker to prove. Run those targeted tests and `bunx tsc --noEmit`, then request planner review. Full frozen verification and the real publication security gate remain required for the final integrated commit under the consolidation plan; this targeted pass cannot clear the known executor blockers.

- [x] Implement recovery through the specified existing seams with failing tests first; preserve the canonical Order/Verdict model and current configuration contracts.
- [x] Run the affected recovery tests and typecheck, obtain final planner/manual input-security review, and commit the reviewed implementation in the normal consolidation checkpoint.

## Separate bounded-runner investigation

CCR also cancelled output readers after a timed-out direct child exited. Current `runCommand` kills the process group but awaits output completion together with `proc.exited`; an owned descendant that creates a new session and retains stdout delays return. The explorer's `/tmp/neo-1290-runner-diagnostic.log` proves this independently: with a configured 200 ms limit and an owned session-escaped descendant holding stdout for 3 seconds, the current runner returned after 3,011 ms with `timedOut: true` and `exit: null`. Owned processes and temporary files were cleaned up. This establishes the bounded-completion defect, not the cause of the separate full-suite verifier timeout.

The implementer must first preserve that failure as a self-terminating, owned regression fixture (short-lived detached descendant, deterministic readiness handshake, inherited stdout/stderr pipes) and assert return after the configured timeout/kill grace without waiting for the descendant's natural pipe closure. Clean up all owned processes, even on assertion failure. Do not use an outer shell timeout or alter platform restrictions. If a required fixture capability is denied, record that environment blocker rather than weakening the test.

The bounded repair is now authorized for `src/engine/run-command.ts` and `tests/run-command.test.ts`. Preserve the existing process-group TERM/KILL policy and output cap, and cancel/settle both capture readers once a stopped direct child has exited. Coordinate both event orders: a stop before child exit, and timeout/abort after child exit while inherited pipes remain open. Cancellation must be nonblocking, idempotent, rejection-handled and release each reader lock after pending reads settle. Preserve already captured output and decoder/truncation behavior. Before clearing the escalation timer on a stopped completion, still deliver the final group kill; do not let early pipe completion suppress cleanup of surviving group members. Do not add a second timeout or hardcoded cancellation grace.

Tests must cover timeout, abort, pre-aborted signal, late abort after direct-child exit, both stdout and stderr, output captured before stop, ordinary successful output drain, zero timeout, existing credential-scrub/environment behavior, output limits and process-group cleanup. Use deterministic lifecycle unit coverage where needed for cancellation rejection/races, plus the real owned-descendant regression. Preserve result contracts (`exit: null` on stopped runs; abort does not fabricate `timedOut`). Extend the existing runner module/tests rather than replacing them with CCR's older implementation; obtain planner review before its checkpoint. Run runner/verification targeted tests and typecheck before the integrated full gate.


## Bounded-runner execution checklist

- [x] Preserve the failing owned-descendant regression before the repair, including both streams and both stop/exit orderings; clean up owned processes and temporary fixtures.
- [x] Repair cancellation/settlement within the existing runner while preserving output caps, zero-limit behavior, scrub controls, result flags and final group cleanup.
- [x] Run runner/verifier targeted tests and typecheck, obtain final planner/manual security review, and commit the reviewed port.

## Outstanding integrated gates

- [ ] Pass the complete frozen setup/typecheck/full-test gates on the intended final commit through a supported executor.
- [ ] Verify the reviewed security-kit/hook identity and complete real publication security clearance under the consolidation plan.

## Execution evidence and current status (2026-11-08)

All checked items record local implementation and targeted verification already committed in `cfc74114df05f3787529521d2e85150071040c23`; they do not claim that the work is published or live. Current runtime code and tests are unchanged from that merge. The five integration steps and six acceptance criteria above retain their original requirements; only completion markers were added. This progress-only reconciliation introduces no new domain term or ADR decision and does not duplicate the implementation or rerun unchanged passing checks.

Recovery TDD evidence is `/tmp/neo-1290-recovery-red.log` (six behavior failures before production changes), `/tmp/neo-1290-recovery-edges.log` (18 pass, 0 fail) and `/tmp/neo-1290-recovery-targeted.log` (202 pass, 0 fail across five affected files). Typecheck exited 0 in `/tmp/neo-1290-recovery-typecheck.log`. The real-ledger prior-verdict fixture proves current `unreported`/`stale`/`ready` precedence over the event; it is seeded prior-verdict coverage, not an actual observe/enforce-mode verifier execution. Customer, replay, live-delivery, guarded lookup failure, once-only assembly, carrier/verbatim compatibility, injection safety and history stripping are covered.

Runner evidence is `/tmp/neo-1290-runner-red.log` (four real escaped-pipe failures at roughly three seconds), `/tmp/neo-1290-runner-green.log` (18 pass, 0 fail, with bounded cases returning around 300 ms), `/tmp/neo-1290-runner-verify.log` (55 runner/verifier tests pass) and `/tmp/neo-1290-runner-typecheck.log` (exit 0). Final planner and manual security reviews found no blocking source findings. The built-in `/security-review` command is unavailable in this executor; no invocation is claimed.

The integrated frozen run on `cfc74114` passed install/typecheck but failed full verification: **7,436 pass, 18 skip, 245 fail**, with no new failure names (`/tmp/neo-1290-final-tests.log`, `/tmp/neo-1290-final-failure-comparison.json`). The prior verifier timeout passed in that full run; its historical cause is not inferred. All remaining failures are traced executor restrictions, including the subsequently confirmed user-manager bus denial (`/tmp/neo-1290-detached-diagnostic.log`). No assertion, baseline, hook, policy or sandbox restriction was weakened.

The two integrated gates remain blocked under request #944. This session denies TCP/UDP socket creation and has no supported alternate Git executor; Docker access is a separate requirement of the real pinned scanners, not of Git transport. These dependencies prevent claiming successful publication gates. Continue the already authorized publication sequence only through supported execution; the existing specific operator authorization requires no repeat confirmation.
