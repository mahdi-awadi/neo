# Publication verification repairs (#1289)

Status: ready for the small local repair. Publication remains conditional on the existing checks and security scan.

## Goal and evidence

Finish the authorized normal push of Neo's `dev` by distinguishing code defects from executor restrictions and repairing the defects without weakening verification.

The recorded run at `f9891c86` passed install and typecheck, but `bun test --timeout 30000` returned 7,370 pass, 18 skip and 246 fail. `/tmp/neo-publish-tests.log` contains the evidence. Restricted writes, subprocess IPC, local servers and browser startup prevent this executor from completing the existing integration tests. They are not evidence that the corresponding application logic is wrong.

Two local defects are independently visible in code:

1. `src/engine/update-sys.ts` sends MCP initialize outside its error/cleanup path. A write or flush failure rejects the probe and skips child cleanup. Later transport failures must also settle through the same result and cleanup path.
2. `tests/verify.test.ts` prints the entire inherited PATH before a secret-isolation marker into a deliberately capped capture. A long PATH consumes the cap and makes a correct verifier fail its fixture assertion.

Read-only classification accounts for all 246 failures in that run:

| Category | Count | Evidence and attribution |
| --- | ---: | --- |
| Fixture listeners | 228 | Nineteen test files fail at `Bun.serve({ port: 0 })` with `EADDRINUSE`, before exercising their target behavior. Executor dependency. |
| Home/cache writes | 8 | `EROFS` under `/root/.claude/projects` or `/root/.cache/neo/codex-launchers`, including one downstream planner-follow-up timeout. Executor dependency. |
| Child stdio | 3 | `EPERM` on `stdin.flush()` in two updater probes and one fake codebase-memory fixture. Executor dependency exposing the updater defect above. The codebase-memory transport already uses `try/finally`; no speculative repair there. |
| Browser startup | 5 | Chromium exits after denied `setsockopt`. Executor dependency. |
| PATH fixture | 1 | Secret-isolation marker falls beyond the capture cap. Confirmed test portability defect. |
| Detached process | 1 | `tests/deploy-shim-core.test.ts` receives a PID but the expected output is absent after 900 ms. Attribution remains unconfirmed until a supported-executor rerun. |

These categories describe the recorded failure evidence, not a claim that every affected integration behavior passes. Request #944 includes detached-process capability as well as the other executor dependencies.

## Terms and interface

Use the existing CONTEXT.md terms **Verification**, **Evidence**, **Scan layer**, **Finding** and **Security baseline**. No new domain concept is introduced. The implementation seam remains `UpdateSys.probeMcp(launch, timeoutMs)`: callers receive its existing `{ ok, tools, error? }` result. The verification fixture continues to test the existing verification interface.

No new ADR is needed for these repairs: containing failures follows ADR-0010, and deterministic fixtures preserve the existing contract. Rejected repairs are catching errors only in the caller, widening this worker's filesystem or network access, increasing the output cap until a particular PATH happens to fit, or removing assertions. A change to scanner publication scope would be a separate design decision and is not authorized by this small spec alone.

## Acceptance criteria

- AC1: A synchronous failure writing or flushing the initial initialize request produces `ok: false`, zero tools and a useful error; it does not escape as a rejected probe. Any spawned child is cleaned up.
- AC2: Failures writing or flushing later initialized/tools-list messages, stdout read failure, early child exit and timeout all settle once through the existing failure result. Cleanup occurs on every terminal path; cleanup failure never replaces the useful probe result. Promise-returning flush failures must be handled if supported by the pinned Bun FileSink type.
- AC3: The existing successful initialize/list exchange still returns the tool count. Existing protocol-error, missing-command and timeout behavior remains covered; no failed transport is represented as success.
- AC4: The verification fixture independently proves CI/NEO_VERIFY values, the first PATH entry, secret removal and output truncation even when the inherited PATH exceeds the capture limit. Emit compact facts or assert inside the child; preserve all behavioral assertions and the existing capture limit.
- AC5: No baseline, hook, check policy, timeout policy or production configuration is relaxed. Generated evidence and ignored research content remain untouched.

## Executor and security dependencies

The existing full suite must run on a supported executor with disposable writable home/cache fixture locations, Bun subprocess IPC, local ephemeral listeners and the configured browser capability. Request #944 to `main` owns this dependency; it must return the executor route and the exact tested SHA/logs. Do not repurpose the active worker's HOME or bypass its sandbox.

The push scan report `.security/reports/push-20261108-124607.json` records nine high Trivy DS-0002 findings in the ignored `agent/desks/research/_ext/cf-computer/` research clone. `tools/security/scan.sh:run_trivy_fs` scans the working folder, which explains their presence. That is a scan-scope mismatch requiring a supported reproduction and the existing false-positive disposition or a separately reviewed scope correction. It is not permission to delete the clone, suppress fingerprints, change the baseline or treat a Docker outage as a pass. The installed hook must run with Docker access and resolve this gate before publication.

## Completion

The lead reviews and commits the small repair, obtains final planner review, and runs the required checks against the final SHA on the supported executor. Once verification and the security gate pass, the lead uses the existing authorization for a normal push of `dev`, verifies `origin`'s live `refs/heads/dev` SHA, and reports CI state. No force push, branch merge, production deployment or service restart is included. If the executor or finding disposition remains unavailable, report its exact owner and dependency with all completed local work committed.
