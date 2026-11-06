# Engine commands are bounded; workers are kept away from the engine's keys

**Status:** accepted (2026-11-06), world-class plan W0 (`docs/superpowers/plans/2026-11-02-world-class-coding-agent.md`).
D1 and D2 are built or settled. D3 and D4 were declined by the operator (decision #860630d4, "keep as today").
Related: ADR-0024 (security kit), ADR-0030/0039 (secret guard), ADR-0050 §7 (worker env scrub),
ADR-0074–0078 (Codex grants), ADR-0081 (publication hold).

## Context

Later phases make the engine run commands itself: the clean-checkout gate (W1), the reproduction gate (W2),
loop gates (W2.0) and deploy tools (W5). Today each caller spawns its own process (`goal.ts commandGoal`,
the updaters, backup). A gate command can hang, print megabytes, or inherit the engine's keys from
`process.env`. Workers run as root, so the write fence and the secret guard are tool-level only: a script
file or an absolute path can bypass them (ADR-0030 records this).

## Decision

1. **D1 Bounded command.** Every command the engine runs for a check or gate goes through one runner,
   `runCommand` (`src/engine/run-command.ts`): a timeout (TERM, then KILL after a grace, the whole process
   group), a cap on kept output per stream with a visible marker, and a scrubbed env. The env is the worker
   scrub (`worker-env.ts`) forced to `strip` with no inherited SDK keys; with no scrub configured it falls
   back to a short allow-list (fail closed). It never throws: a spawn failure is a result. Knobs:
   `runCommand.{timeoutMs,maxOutputChars,killGraceMs}`. `commandGoal` is rebuilt on it.
2. **D2 Codex approval policy stays `on-request`** (operator, 2026-11-06, decision #a26f32a3). W0.2 changes
   no code. Sandbox, network and workspace grants stay as ADR-0074–0078 set them.
3. **D3 Worker user: declined (operator, 2026-11-06).** Workers keep running as the engine's user. The
   write fence and the secret guard stay tool-level (ADR-0030/0039); the known gap stays named. D1 still
   keeps engine keys out of every command the engine runs itself.
4. **D4 SDK sandbox: declined with D3.** No `sandbox` option is passed. Re-open both only by an operator
   order; the proposal was `neo-worker` with group-writable project folders and an engine-only `.env`/`data/`,
   with the SDK sandbox as an interim layer.

## Rejected

- **Each caller keeps its own spawn.** Timeouts, caps and env rules drift per caller; one seam is testable.
- **Pass the full `process.env` to gate commands.** The engine's keys would reach project scripts.
- **A stronger guard while staying root.** The guard parses tool calls; a script bypasses it.
- **Sandbox on by default.** Docker cannot run inside it and many projects need Docker.
