# The race: a plain Claude Code baseline on the golden set

**Status:** accepted (plan v2 B.2 and B.4, 19 Nov 2026). Built on branch `track-b2`, not live. Off by default.
**It cannot run on this host yet:** `bwrap` (bubblewrap) and `socat` are not installed, so the OS sandbox cannot
start and every `claude-code` batch is refused. The operator decides whether to install both (decision D8).

**Plan:** `docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §4 (B.2, B.4), rule 4 ("beat
the baseline, not a feeling").
**Builds on:** ADR-0114 (golden set, sealed clone, `gradeRun`, report and compare), ADR-0093 (the customer OS
sandbox, `customerSandbox` and `sandboxMissing`), ADR-0090 (replay runs and the spend journal).

## Context

The golden set grades Neo on real past orders with held-out tests. A claim that Neo is better than another agent
needs the same entries graded for that agent. The first rival is plain Claude Code: the `claude` CLI that Neo's
own worker is built on, without Neo's preamble, governor, helpers, MCP servers or memory.

## Decision

1. **Selected like a candidate.** The reserved candidate name `claude-code` selects the baseline:
   `/replay run <cohort> --candidate claude-code`, or `replay.golden.candidate: "claude-code"` for the nightly
   loop. It runs golden cohorts only. A `replay.candidates.claude-code` entry is refused (reserved name). Nothing
   runs unless a batch names it.
2. **Same entry, same clone, same grade.** The runner makes the sealed clone, the CLI runs in it, then the runner
   grades with the same `gradeRun`, writes the grade and removes the clone (`goldenDispatcher` with a
   `BaselineHarness`). The Neo path is unchanged.
3. **Same model.** The model and effort per order size come from `profileDeps(cfg, "dispatch", { orderSize })`,
   the function a Neo dispatch uses. A Codex worker SDK (no Claude model) refuses the batch.
4. **Harness key.** sha = `cc-<CLI version with _ for .>` (a key part allows no dot), for example `cc-2_1_328`.
   cfg = sha256 of the CLI version, the flag and settings template (per-run paths replaced by placeholders),
   the commit line, `timeoutMinutes` and the resolved model per size. So `golden compare <cohort> <neo key>
   <cc key>` works with T11, and a new CLI version or model is a new harness.
5. **The invocation** (`claudeCodeArgs`), in the clone, brief after `--`:

   ```
   claude -p --output-format json --model <model> [--effort <effort>]
     --setting-sources project --settings '<json>'
     --strict-mcp-config --mcp-config={"mcpServers":{}}
     --permission-mode acceptEdits --permission-prompts none
     --no-session-persistence -- "<brief>\n\nWhen the work is done, commit it with git on the current branch."
   ```

   `--setting-sources project` loads the clone's CLAUDE.md and project settings, not the operator's user
   settings, hooks or plugins. The `--settings` JSON outranks the project's settings.
6. **Safety in the CLI's own settings** (`baselineSettings`):
   - `sandbox`: `customerSandbox` with three new options. Every shell command runs in the OS sandbox;
     `failIfUnavailable: true`, `allowUnsandboxedCommands: false`; the shell writes only the clone and a
     scratch folder of the run; it cannot read the fence (the live project folder, its auto-memory folder, the
     held-out overlay store) or `replay.claudeCode.denyRead`; no network host (`allowedDomains: []`).
     `autoAllowBashIfSandboxed: true`, because no one answers a prompt in `-p`.
   - `permissions`: `acceptEdits`; deny `WebFetch`, `WebSearch`, and `Read(//<fence>/**)`, `Edit(//<fence>/**)`
     for each fence root. File tools outside the clone would prompt, and `--permission-prompts none` denies them.
   - `disableAllHooks: true`, `autoMemoryEnabled: false`; env `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
     `DISABLE_AUTOUPDATER=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
   - The child env is the engine's scrubbed command env (`runCommandBaseEnv`): no API keys, so the CLI uses the
     subscription login. `runCommand` kills the whole process group after `replay.claudeCode.timeoutMinutes`
     (default 60); an `AbortController` is aborted and the scratch folder removed in `finally`.
   - Two gates for the sandbox: `sandboxMissing()` refuses the batch (and each run) before any spawn; the CLI's
     `failIfUnavailable` refuses to start if the sandbox still cannot start.
7. **Outcomes.** No sandbox, no model, a spawn error, no result JSON, or an error result with no spend =
   `failed` "not started"/"refused", never graded. A finished run or a timed-out run is graded. The baseline
   has no verify step, so it has no verdict: `runBatch` stores the run as `unavailable` and the detail says the
   golden grade decides. The report counts the grade, never the state.
8. **Tokens.** `modelUsage` and `total_cost_usd` of the CLI result go through `modelUsageReading` and
   `readingTotal` into the run's `tokens`. One `spend` row is booked with `replay_run_id`, source `replay`,
   class `background`, so the golden night and week caps and `/usage` see the baseline's spend. A timed-out run
   has no result, so its tokens are unknown (not booked). Interventions are 0 (nobody can answer). No migration.
9. **The race table (B.4).** `golden report` and `/replay report <cohort>` start with a "Race" block: for each size
   and the total, one line per harness, named "Neo" or "plain Claude Code", with one-run (pass@1), 3 of 3
   (pass^3), tokens per verified order, median minutes and mean interventions. Every number is an LTR isolate.
   `/usage` has no replay section, so nothing was added there; the console has no golden view yet.

## Rejected options

- **`--bare`.** It never reads the OAuth login (API key only) and skips CLAUDE.md discovery. The baseline must use
  the project's CLAUDE.md and the subscription.
- **`--safe-mode`.** It turns CLAUDE.md off too.
- **`--dangerously-skip-permissions`.** No fence for the file tools.
- **No sandbox, permissions only.** Bash would run unconfined with prompts denied, or not at all. A denied Bash
  makes the baseline unable to test or commit; an allowed unconfined Bash can write anywhere and reach any remote.
- **`denyRead` of the whole home** (the customer default). It hides the toolchain under the home (`~/.bun`), so the
  baseline could not run tests. A deny list of secret folders plus the fence is used instead.
- **Docker.** It needs the operator's login inside a container and cannot limit network hosts; the OS sandbox
  is the CLI's own mechanism and is already used for customer sessions.
- **Install bubblewrap now.** A system change on a shared host; the operator decides.
- **A fake verdict** for the baseline. The golden grade is the measure; a verdict would be invented.
- **Brief on stdin.** `runCommand` has no stdin; the brief goes after `--` (refused over 100,000 characters).

## Known limits

- Not run end to end: no sandbox on this host and no real model call in tests (a fake CLI script plays it).
- The baseline shell has no network (no package installs). A Neo run has network. The race states this.
- The CLI still writes its own state under `~/.claude` (config, statsig); session files are off.
- Project hooks are off for the baseline (they would run outside the sandbox); a Neo run gets them.
- The commit line is one sentence of instruction the plain CLI does not have; without it every run fails
  "no commit". It is part of the harness hash.
- The Neo path does not fence the held-out overlay store; the baseline does.

## Configuration

`replay.claudeCode`: `cli` (default `"claude"`), `timeoutMinutes` (60), `denyRead` (default `~/.ssh`, `~/.claude`,
`~/.config`, `~/.aws`, `~/.docker`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`), `allowedDomains` (`[]`).
A race needs `replay.enabled`, `replay.golden.enabled`, bubblewrap and socat on PATH, then
`/replay run <cohort> --candidate claude-code` (or `replay.golden.candidate: "claude-code"` for the nightly loop),
and `golden compare <cohort> <neo key> <cc key>` once both cover every entry.
