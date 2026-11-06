# Remove fixed task limits (configurable; "no limit" by default)

Operator order (2026-11-06): "Remove all limits from any task or job I never gave you; they must be configurable, not
fixed." Trigger: an eticket-v3 worker ran `git push` as a foreground shell call. Claude Code's 10-minute cap on a
foreground shell call killed it while the pre-push security scan was still running. Nobody chose that limit.

Neo moved this order to **big** because it touches `src/engine/session-runner.ts` (only the worker's environment
variables change there; no permission or approval logic changes).

## The rule

- A limit that stops or cuts short work becomes a `config.json` key, documented in `docs/CONFIG.md`.
- Its default is **no limit** (`0`), unless it protects safety or the subscription. Those keep their value and stay
  configurable; they are listed below.
- Internal guards that only keep the engine itself from hanging (a 5-second git read inside the daemon) keep their
  value but move into config.
- "No limit" for a timer is `2147483647` ms (about 24.8 days): the largest delay a timer allows. A bigger number fires at once.

## A. The cap that killed the push (Claude Code's own shell limit)

- New config `workerShell: { defaultTimeoutMs, maxTimeoutMs }`, default `0` = no limit.
- The engine sets `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` in every worker's environment from it
  (`shellTimeoutEnv` in `src/engine/worker-env.ts`, merged in `resolvedRunDeps`, `session-runner.ts`). The secret
  scrub keeps both names. Codex does not read them (noted in the docs).

## B. The silence abort (the "~5 minutes with no step" rule)

- `dispatchStallMs` default `300000` → `0` = off (opt-in). Consult uses the same key and treats `0` as no bound.
- When it is on, it never aborts a run whose shell command still has a live process, or that has a backgrounded task
  running: that counts as activity (reuses `markedPids` from `proc-tree.ts`).
- `dispatchGraceMs` (75 s wrap-up before an abort) stays configurable.

## C. The worker rules (preamble)

- The sentence "Neo ABORTS a run after ~5 min with no streamed step" is removed.
- New rule: any command that may take more than a few minutes (push, security scan, build, test suite, image pull, CI
  wait) runs with `run_in_background` and is polled; never a foreground shell call with a timeout.
- The preambles get shorter, not longer (quick 4037 → 4028, standard 5710 → 5707, big 6060 → 6057 characters).

## D. Work limits whose default becomes "no limit"

| Key | Today | New default | Where |
|---|---|---|---|
| `runCommand.timeoutMs` | 10 min | 0 | `run-command.ts:12` (every command the engine runs for a worker) |
| `verify.checkTimeoutMs` | 30 min | 0 | `verify-cfg.ts:91` |
| `verify.totalTimeoutMs` | 60 min | 0 | `verify-cfg.ts:92`; the Stop hook timeout derived from it uses the no-limit value |
| `verify.securitySignals.timeoutMs` | 5 min | 0 | `verify-cfg.ts:116` (the security scan) |
| `verify.review.timeoutMs` / `maxTurns` | 15 min / 40 turns | 0 / 0 | `verify-cfg.ts:112-114`, `review.ts:171` |
| Per-check `timeoutMs` bound in `.neo/checks.json` | 1 s–4 h (hard) | any value ≥ 0, 0 = none | `verify-policy.ts:61-62` |
| Verification worktree git | 60 s (hard) | config `engineTimeouts.worktreeGitMs`, 0 | `lane-worktree.ts:11` |
| `codebaseMemoryIndexTimeoutMs` | 5 min | 0 | indexing before a dispatch (`codebase-memory.ts:58`) |
| `contextPolicy.handoffTimeoutMs` | 3 min | 0 | the handoff turn (`context-policy.ts` ~851) |
| `notes.questions.consultMaxTurns` | 12 | 0 | the consult run (`consult.ts:96`) |
| Built-in loop goal commands | 5 min / 2 min (hard, in `loops.ts:158`, `:203`) | config `loops.goalTimeoutMs`, 0 | built-in loop definitions |
| `loops.gateTimeoutMs` validation bound | 1 s–600 s (hard) | any value ≥ 0 | `loop-validate.ts:11-12` |
| Post-edit security hook | 90 s (hard) | `NEO_POST_EDIT_TIMEOUT_S` / install option, default large | `tools/security/install.ts:24` |

`0` means no limit everywhere; each reader is tested for `0`, a value, and a bad value.

## E. Limits kept (they protect safety or the subscription) — configurable, unchanged values

| Key | Value | Why it stays |
|---|---|---|
| `governor.approvalTimeoutMs` / `approvalRemindMs` | 2 h / 30 min | An unanswered approval is denied, never auto-approved; `0` already waits forever |
| `subscriptionInteractiveReservePct`, `budgetWindowUsd`, `budgetWindowMs` | 20 %, $20, 5 h | Keeps headroom on the operator's own plan |
| Loop `bounds` (`maxIterations`, `budgetUsd`, `dailyFires`, `dailyTokens`) | per loop | A loop never drains the subscription |
| `tools.maxCallsPerProjectPerDay`, `tools.timeoutMs` | 200, 20 s | Rate limit on paid shared APIs |
| `todoSummary.timeoutMs` (30 s), summary `maxTurns` 1 → config | — | A one-line AI summary; cost guard |
| `apiRetryLadderMs`, `todoRetryBackoffMs` | as today | Backoff on API errors, not a kill |

## F. Engine-internal guards: same value, moved into config (`engineTimeouts`)

`gitReadMs` 5 s (`git-read.ts:11`), `revParseMs` 5 s (`codebase-memory.ts:52`), `worktreeRemoveMs` 30 s
(`attention-actions.ts:29`), `dockerApiMs` 5 s (`docker-exec.ts:12`), `codexMcpListMs` 10 s (`codex-mcp-bridge.ts:138`),
`diskKitMs` 15 s (`disk-guard-runtime.ts:64`), `stopFrontendsMs` 5 s (`reload.ts:133`). Each keeps the daemon from
blocking on a stuck call; none stops a worker's work.

## Not changed (display only)

Telegram message length, result previews, note and brief lengths: these shorten what is shown, never stop work.

## Order of work (each step test-first, then `bunx tsc --noEmit` and its tests, one commit)

1. A + B + C (the edits already in the tree are re-checked against new failing tests first).
2. D (work limits → 0).
3. E (the summary `maxTurns` into config) + F (`engineTimeouts`).
4. `docs/CONFIG.md` rows for every key; HISTORY line; a final review.

## Tests

- config: every new key's default, a value, a bad value; `dispatchStallMs` default 0.
- worker env: `shellTimeoutEnv` for 0, a value, an over-max value; the SDK options carry both variables; the scrub keeps them.
- dispatch: a long silence is not aborted by default; with the stall on, a live command or a backgrounded task is not
  aborted, and a run silent after its command ended is.
- consult: stall 0 = no bound.
- run-command / verify / review / security scan / worktree: `0` runs without a timer; a positive value still stops.
- preamble: the abort sentence is gone; the background rule is there; each size is not longer than before.

## Risks

- A hung worker is no longer stopped by default. The operator can turn the silence abort back on (`dispatchStallMs`).
- A hung check or scan now waits until it ends or the operator stops it (`/stop`, `tool_control`).
- Goes live only at the next `/reload`. No push.
