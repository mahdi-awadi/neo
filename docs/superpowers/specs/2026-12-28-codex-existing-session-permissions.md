# Existing Codex sessions: permissions and Docker verification

## Goal and diagnosis

Continuation of order #2285: Adminli still reports Docker denied in its running
session after the operator trusted the project. Completion now requires actual
Docker access from the affected worker, not just passing configuration tests.

Use the existing Trust, Effective Codex profile, Interactive turn, Session and
Restart-gated terms in CONTEXT.md. Trust changes governor escalation handling;
it is not native Codex sandbox authority. `trustCommand` currently promises
actions auto-approve or prompt again without explaining that distinction.

`startCodexOrder` already calls `prepareCodexTurn` and creates a new CLI client for
every accepted input, resuming the same SDK thread. It preserves the input queue
and engine session. A running native process cannot gain a new launch profile
mid-turn. A daemon running old code also cannot apply a source-only fix: commits
4bd7225d and 0f7092a8 were not activated by their implementation task. Check the
current boot record before concluding that this remains the live cause.

Investigation evidence: the latest recorded `engine_boots` row is at
1798006923558, head `8a5754b28c2b630f49f7128c2f77dcafd5387866` on dev (Dec 23).
An ancestry check returned exit 1: the recorded build does not contain 4bd7225d.
Binding that record to a live PID is not
verified: systemd inspection is denied in this executor. This worker's read-only
Docker server-version check exits 1 with local-socket permission denied. Available
Neo tools expose no live session delivery/control/reload capability, and the
main consultation was rate-limited. These facts block live verification here;
they do not prove that the configured full mode fails in an activated host worker.

## Design and seam

Keep the existing per-turn launch seam. Do not introduce a second worker,
permission-refresh command, trust-to-sandbox coupling, interrupt or registry
replacement. The safe refresh boundary is the next naturally accepted turn under
an engine that contains ADR-0170; an idle/ended session uses existing resume.
Trust never overrides explicit configuration opt-outs or restricted lineage.

Correct `/trust` on/off and status wording to distinguish governor approvals
from native permissions. State that Codex's active turn is unchanged, subsequent
turns use the running engine's policy, and trust is not proof of Docker access.
Use existing translation catalogue/translator plumbing with namespaced AR+EN
keys; avoid a new locale mechanism. Preserve target resolution and trust storage.
The command must not queue input, start, stop, reload or otherwise mutate sessions.

Add one deterministic runner regression using a held first turn and queued
follow-ups. Verify fresh preparation/client creation for each accepted input,
stable SDK thread, ordered exactly-once delivery, no abort and no concurrent
CLI processes. This tests the existing refresh boundary, not new hot-reload
support. No mutation of global configuration is a production refresh API.

## Live verification and activation boundary

1. Read the engine's existing boot/build status and affected session identity,
   provider and activity. Compare the boot commit's ancestry with ADR-0170's
   implementation. Working-tree HEAD alone is not activation evidence.
2. If the running build is stale, prepare the exact activation action and obtain
   the existing specific restart/publication authorization. Do not ask again for
   ordinary trust or per-turn refresh permission. Never restart this executor or
   launch a nested full-access process to bypass its managed sandbox.
3. Use the supported engine activation path only at a safe boundary. Inspect
   running todos, active tools, accepted queued inputs and migrations first.
   `/reload` has a maximum wait and may eventually interrupt work; do not describe
   it as indefinitely safe or schedule it while an uninterruptible migration runs.
   No `/reload now`, force kill or duplicate worker is part of this fix.
4. Once the containing build is verified live, use the existing project delivery
   path to ask the affected Adminli worker, at its next natural turn, to query the
   configured local Docker daemon read-only. `docker version --format
   '{{.Server.Version}}'` must exit successfully with a nonempty server version;
   client-only output, socket metadata or a host-side probe is insufficient.
   Use the worker's engine-pinned local Docker endpoint, never an ambient remote
   context. Return only exit status, server version, worker/thread identity and
   time, not credentials or container/application data.
5. A continuing denial is evidence of an unresolved runtime/host restriction.
   Record the exact safe error and keep the issue open. Adminli implementation
   and Iraq Test alert verification remain owned by that project.

## Acceptance criteria

1. Trust responses accurately separate governor behavior, active native process
   permissions, next-turn refresh and unverified Docker availability.
2. New text uses complete namespaced AR+EN catalogue entries and existing rendering.
3. Trust on/off/status retains existing target/storage semantics and never starts,
   interrupts, duplicates or replaces a worker or its queued input.
4. Focused runner coverage proves fresh per-turn preparation, same-thread resume,
   ordered exactly-once queued delivery and no overlap/abort.
5. Existing restrictive lineage, explicit opt-outs and publication gates remain
   unchanged; no full-access bypass is run in this managed executor.
6. The activated boot contains ADR-0170 and the affected worker has successfully
   queried the configured local Docker server. Without both, report blocked or
   built-not-live; never fixed, ready or no-change-needed for the overall issue.
7. Focused checks, typecheck, required security checks and final planner review
   complete for any source change; no full suite or unrelated feature work.

Decision: [ADR-0171](../../adr/0171-codex-permission-refresh-at-turn-boundaries.md).
