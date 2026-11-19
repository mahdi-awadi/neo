# The weekly race adds Hermes Agent, in a container, on API credits

**Status:** accepted (plan v2 B.3, decision D8 (b), 19 Nov 2026). Built on branch `track-b3`, not live. Off by default.
**Plan:** `docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §4 (B.3), rule 4.
**Builds on:** ADR-0116 (the plain Claude Code baseline, `BaselineHarness`, the race table), ADR-0114 (golden set,
sealed clone, `gradeRun`, the nightly loop), the explicit API-credit mode (`claudeAuth`, `NEO_CLAUDE_API_KEY`).

## Context

D8 (b): the race has plain Claude Code every night and Hermes Agent (Nous Research, MIT) once a week. Hermes is a
third-party agent. It must never touch the subscription, and it must not see the host, the live project or the
held-out tests.

Probe (19 Nov, by hand, no key, no spend): image `nousresearch/hermes-agent:v0.23.2`, index digest
`sha256:d6746a084e9341baada483e3d6210444d3c1aeb7c130f0915150065fb2851459` (1.1 GB compressed, published 16 Nov).
`hermes --version` = v0.23.2 (upstream `ae2a81cc`). Facts found in the image, not only in the docs:

- `hermes chat --oneshot --query-file <f> --format stream-json` prints JSON lines and ends with a `result` record:
  `exit_code`, `text`, `tokens {input, output, total, cache_read, cache_write}`. `--run-budget` is refused by the
  one-shot gateway ("Unsupported gateway CLI options").
- The image refuses to run its gateway as root. It runs as UID 10000.
- **Hermes mandates the native Messages API for `api.anthropic.com`** (`_HOST_MANDATED_API_MODES`); the OpenAI shim
  is not used for that host. Checked by a run: `--provider custom --base-url http://api.anthropic.com:8000/v1` against
  a fake server still posted to `/v1/messages`. With `--provider anthropic` it reads `ANTHROPIC_API_KEY` (checked against a fake
  Messages server: `x-api-key` carried the env value; `--reasoning high` became `output_config.effort: high`).
- Toolsets on by default include `web`, `browser`, `image_gen`, `tts`, `cronjob`, `computer_use` and `memory`.
- In the hardened container (the exact flags below, no network), a fake model's `terminal` tool call wrote a file and
  made a git commit in the clone as UID 10000; after the clone went back to its owner, host git read the commit.
  The image has `node`, `python3` and `git`, but no `bun` and no `go`.
- Hermes's `tokens.total` counts the main conversation only: an auxiliary call (the session title) went to the same
  endpoint and was not in the total.
- An end-to-end run of the harness with a dummy key went through the egress proxy to the real API and got
  `HTTP 401: invalid x-api-key`, then removed every container and the network. No real key was read or used.

## Decision

1. **Selected like the baseline.** The reserved candidate `hermes` selects the harness:
   `/replay run <cohort> --candidate hermes`, or the weekly loop. Golden cohorts only. `replay.candidates.hermes` is
   refused. `createReplayRunner` now keeps one table of reserved baselines (`claude-code`, `hermes`).
2. **Same entry, same clone, same grade.** `goldenDispatcher` makes the sealed clone, Hermes runs in it, the runner
   grades with `gradeRun` and removes the clone. A run that did not start is `failed` "not started", never graded
   (so a missing key never becomes a Hermes fail in the table).
3. **Same model, native route.** The model and effort per size come from the same `profileDeps` the Neo dispatch
   uses. A full `claude-…` id passes (a `[1m]` suffix is dropped); an alias (`sonnet`, `opus`) needs
   `replay.hermes.models.<alias>`, else refused (no hardcoded id). The effort goes as `--reasoning`. The route is
   the native Messages API, not the OpenAI-compatible one the plan named: Hermes forces it for this host (checked).
   Hermes's Messages code sets `cache_control` (found in its source; the cache hit rate was not measured).
4. **Billing: API credits only.** The key is read by name through the engine env (`requireClaudeApiKey` with
   `claudeAuth.apiKeyEnv`, default `NEO_CLAUDE_API_KEY`). It goes into the docker CLI's env and into the container by
   name (`-e ANTHROPIC_API_KEY`); it is on no argv, no file, no log. No key = "unavailable: … not set (Hermes runs on
   API credits only; it never uses the subscription)"; there is no fallback. Nothing of `~/.claude` or `~/.hermes`
   is mounted, so no OAuth login can be found.
5. **Containment, per run** (`runHermes`, names `neo-hermes-r<run>-<rand>-…`):
   - an internal Docker network (`--internal`, no route out);
   - an egress proxy container (the same image, `tools/replay/hermes/egress-proxy.py`) on the bridge and the internal
     network. It tunnels `CONNECT` only to `replay.hermes.egressAllow` (default `api.anthropic.com:443`) and refuses
     all else. Probe: allowed host 401, `example.com` refused by the proxy, direct access has no DNS;
   - the agent container on the internal network only, `--user 10000:10000`, `--cap-drop ALL`,
     `--security-opt no-new-privileges`, `--read-only`, a 2 GB tmpfs `/tmp` (HOME and `HERMES_HOME`), `--memory` =
     `--memory-swap` (`memoryMb`), `--pids-limit`, `--cpus`, `--init`, `--pull never`, a tmpfs on the image's
     `VOLUME /opt/data` (so no anonymous volume is made), `NO_PROXY` for localhost (a test server the agent starts
     is not sent to the proxy);
   - two mounts only: the sealed clone (read-write, `/work`) and the run's output folder (`/out`, holds the brief).
     A fence root (the live project, its auto-memory folder, the held-out overlay store) that equals, holds or sits
     in a mount refuses the run. No Docker socket, no home folder;
   - a root engine hands the clone and the output folder to UID 10000 for the run and gives the clone back to its
     owner after it (the grader's git then reads it as before). A non-root engine other than UID 10000 is refused;
   - `finally`: `docker rm -f -v` of both containers and `docker network rm`, also after a timeout (killing the docker
     client does not stop a container).
6. **The invocation:** `hermes chat --oneshot --query-file /out/brief.txt --format stream-json --provider anthropic
   --model <id> [--reasoning <effort>] -t <toolsets> --yolo --ignore-user-config --source tool [--max-turns N]`.
   Toolsets default `terminal,file,code_execution,todo,delegation` (close to Claude Code's Bash, files, tasks and
   subagents; no web, browser, memory or chat-app tools). `--yolo`: no one can answer a prompt; the container is the
   fence. `--ignore-user-config`: a fresh `HERMES_HOME` on tmpfs. Project rules files Hermes reads by itself
   (`AGENTS.md`, `.cursorrules`) stay on, as Claude Code reads `CLAUDE.md`. The brief gets the same commit line as the
   baseline. Git identity in the container: `Hermes race <hermes-race@localhost>`.
7. **Harness key.** sha = `hermes-<version with _>` (for example `hermes-0_23_2`, the image label
   `neo.hermes.version`). cfg = sha256 of the local image id, both argv templates, the commit line, `timeoutMinutes`
   and the model per size. A new image, model, toolset or cap is a new harness.
8. **Outcomes and tokens.** As ADR-0116: no verdict, so the run is stored `unavailable` and the golden grade decides;
   a timeout is graded; an error result with no tokens (a refused key) is `failed`. Tokens = the result record's
   `total` on the run row. **No `spend` row**: Hermes is not booked on the spend journal, so its tokens never reach the
   subscription pace, `/usage` or the golden night and week caps. The Hermes cap reads the tokens of its own runs.
   A timed-out run has no token count: while one is in the 7-day window, the cap holds (fail closed).
9. **Weekly cadence and cap.** The built-in loop `hermes-race` (script-only, off, observe) fires on `replay.hermes.cron`
   (default `45 3 * * 0`). Its gate needs `replay.enabled`, `replay.golden.enabled`, `replay.hermes.enabled` and the
   week cap (`replay.hermes.weekTokens` > 0, the 7-day Hermes tokens of the cohort under it, and no run of unknown
   spend in that window); it reuses the golden
   rotation (`entriesPerNight`, `runsPerEntry`) and asks the cap again before each run. A harness refusal (no key, no
   image, no model id) is a quiet skip with the reason. No pace check: API credits. A run started by hand also checks
   the cap before it starts.
10. **The report.** `harnessName` names a `hermes-` sha "Hermes Agent". The race table lists a harness only when it
    has graded runs, so the third column appears only when Hermes ran. Every number stays an LTR isolate.

11. **Toolchain.** The race image adds Bun 1.3.11 (the engine host's version, `oven/bun:1.3.11` pinned by digest), so
    a Bun project's tests run for Hermes as they do for Neo and the baseline. Go is not in the image (see limits).

## Rejected options

- **The OpenAI-compatible route** (`--provider custom --base-url https://api.anthropic.com/v1/`). Hermes v0.23.2
  overrides it to native Messages for this host; the shim also has no prompt caching (an unfair token column).
- **`--api-key` on the command line.** It shows in `ps` and `docker inspect`.
- **The image's own entrypoint (s6 `/init`).** It starts a supervision tree and wants root to drop privileges; the
  race needs one foreground process.
- **The official image tag alone, or `latest`.** Unpinned. The Dockerfile pins the base by digest; the engine runs a
  local tag with `--pull never` and hashes the local image id.
- **A PyPI install.** PyPI has v0.19.0 (July); the project ships through the image now.
- **Running as root in the container** (`HERMES_ALLOW_ROOT_GATEWAY=1`). Root plus a shared clone is a larger
  surface than handing the clone to UID 10000 for the run.
- **Open egress.** The agent's shell can read its own key; the proxy limits where it can go.
- **Booking Hermes on the spend journal.** It would count API credits against the subscription pace.

## Known limits

- Not run end to end with a real model: no key was read and no spend was approved. The dummy-key run proves the
  command line, the proxy path, the 401 handling and the cleanup.
- The agent's shell can read `ANTHROPIC_API_KEY`; it can reach only the API host, and the clone is thrown away.
- The image is 1.1 GB compressed (Chromium and desktop tools); the race does not use them.
- Hermes has no token budget flag, and `--run-budget` is refused in one-shot mode: one run can overshoot the week
  cap; `timeoutMinutes` bounds it.
- Hermes's auxiliary calls (for example the session title) go to the same model and are **not** in `tokens.total`:
  the token column and the week cap under-count Hermes a little.
- A run can overshoot the cap by one run; a timed-out run holds the cap for 7 days (its spend is unknown).
- No Go toolchain in the image: a Go entry's tests cannot run for Hermes. Add a pinned stage before racing Go entries.
- The week cap is per cohort (the cohort the loop races).
- The baseline shell of ADR-0116 has no network; Hermes reaches the API host only (no package installs either).

## Build

```
docker build -t neo-hermes-race:v0.23.2 tools/replay/hermes
```

Built once by hand on 19 Nov (about 10 s after the 1.1 GB base pull): local image id
`sha256:90bfda2b5a61c6db3342c9dadbfc0f8f79c207c1373b78f2155085a62b7b1489`. Both stages are fetched by digest.

## Configuration

`replay.hermes`: `enabled` (`false`), `docker` (`"docker"`), `image` (`"neo-hermes-race:v0.23.2"`), `cron`
(`"45 3 * * 0"`), `weekTokens` (`0` = refused), `timeoutMinutes` (`60`), `models` (`{}`), `toolsets`
(`terminal,file,code_execution,todo,delegation`), `egressAllow` (`["api.anthropic.com:443"]`), `memoryMb` (`4096`),
`pids` (`512`), `cpus` (`2`), `maxTurns` (`0` = Hermes default). See `docs/CONFIG.md` and `docs/loops.md`.
