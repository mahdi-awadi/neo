# Claude Agent SDK — verified notes (Phase 0 spike)

The runtime dependency is pinned to `@anthropic-ai/claude-agent-sdk@0.3.356` in `package.json`.
The Phase 0 observations below were originally verified against `0.3.183` on 2026-06-19 by running
`src/spike.ts` (now deleted). Phase 1 builds on those observations.

The 0.3.356 bundle (read 2026-12-24) also contains `claude-sonnet-5-6`, `claude-opus-5-6`,
`claude-fable-5-2` and `claude-haiku-5-5`. These ids were not run against the live API in this check.
The bump commit from 0.3.328 (`8a5754b2`) changed only `package.json` and `bun.lock`. The list and the
pinning remarks below are the older 0.3.286 reading.

## Model ids exposed by the bundle (0.3.286, read 2026-10-01)

The bundle carries the canonical list, so it can be read rather than guessed:
`grep -rhoE 'claude-(opus|sonnet|haiku|fable)[a-z0-9._-]*' node_modules/@anthropic-ai/claude-agent-sdk/`.

```
claude-3-5-haiku     claude-fable-5      claude-opus-4-0   claude-opus-4-7   claude-sonnet-4-0
claude-3-5-sonnet    claude-fable-5-1    claude-opus-4-1   claude-opus-4-8   claude-sonnet-4-5
claude-3-7-sonnet    claude-haiku-4-5    claude-opus-4-5   claude-opus-5     claude-sonnet-4-6
claude-mythos-5      claude-mythos-5-1   claude-opus-4-6   claude-opus-5-5   claude-sonnet-5
                                                                             claude-sonnet-5-5
```

Aliases: `sonnet`, `opus`, `haiku`, `fable`, `best`, `opusplan`, and the 1M-context forms
`sonnet[1m]`, `opus[1m]`, `fable[1m]`. `[1m]` is a context-size tag the bundle strips from any
canonical id (`c.replace(/\[1m\]$/i,"")`), so `claude-opus-5-5[1m]` is a valid spelling.

An alias is **release-dependent** and the SDK says so itself when one is used in an allowlist: *"it
names a different model depending on the release and settings. Name the model instead, for example
`claude-opus-5-5`."* Neo pinned ids for this reason (ADR-0005) until 23 December 2026. It now passes the family alias
(`CLAUDE_TIER_MODELS`, commit `488ed991`); see `docs/CONFIG.md` "Worker models".

`claude-opus-5-5`, `claude-opus-5-5[1m]`, `claude-sonnet-5-5` and `claude-fable-5-1` were each run
against the live API on 2026-10-01 and accepted. The `[1m]` request reports `message.model` as
`claude-opus-5-5` with the tag stripped, so a transcript **cannot** tell a 1M run from a 200k one —
which is why `MODEL_WINDOW_TOKENS` (`src/engine/context-policy.ts`) still keys only `default`.

## Entry point

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
for await (const msg of query({ prompt, options })) { /* ... */ }
```

`query()` returns an async generator of `SDKMessage`. Runs in a **plain bun process — no
terminal, no TTY, no tmux**. Confirmed headless.

## Options that matter for Neo (all verified working)

- `cwd: string` — the project folder the worker opens ("open the project").
- `settingSources: ["user", "project"]` — **`user` loads `~/.claude` `enabledPlugins` so workers get the
  operator's plugin skills (superpowers etc.); `project` loads the folder's `CLAUDE.md` (+ `.claude/` settings, `.mcp.json`).**
  Confirmed: the worker read the seeded CLAUDE.md and followed its rule. (No global `~/.claude/CLAUDE.md` exists, so user
  scope adds plugins without injecting global instructions; the firewall stays in `canUseTool`, independent of settings.)
- `skills: "all"` — **the single switch that turns skills on.** Omitting it leaves skills to ambient CLI
  defaults (fragile across hosts); `"all"` enables every discovered skill, so superpowers + workflow skills
  are always ready for the worker in any folder. Discovery still comes from `settingSources: ["user"]` →
  `~/.claude` `enabledPlugins`, so the superpowers plugin must stay enabled there.
- `settings: { enabledPlugins: { "<id>": false } }` — the flag layer outranks user/project settings, so it
  turns ONE user plugin off for a run and leaves the rest on. Verified 2026-10-29 (SDK 0.3.310): workers
  use it to drop the Telegram channel plugin, whose poller fought the daemon's (409; ADR-0064).
- `systemPrompt: { type: "preset", preset: "claude_code" }` — full Claude Code behavior.
- `permissionMode: "default"` — sends non-pre-approved tools through `canUseTool`. `AskUserQuestion` is
  **denied** here (the governor) with guidance to ask in plain text — its structured options can't reach the
  operator's channel and there's no answer-bridge, so left enabled the worker reads the empty result as "you
  didn't pick" and guesses. Plain-text questions surface via `onMessage`; the reply returns as a follow-up.
- `maxTurns: number` — bounds the agentic loop.
- `includePartialMessages: true` — stream partial/streaming events (`SDKPartialAssistantMessage`,
  `msg.type === "stream_event"`) as the worker generates. Without it a single long turn emits **no**
  SDK message until it completes, so a worker writing a huge file goes quiet for minutes; with it the
  steady drip of stream events keeps Neo's dispatch stall monitor alive (it isn't mistaken for
  silence). Neo consumes these purely as a liveness heartbeat, not for content. Added 2026-07-17.
- `canUseTool` — the governance callback (see below).
- `hooks.PreToolUse` — the governor hook. It runs before settings allow rules (see below).
- (for Phase 1) `mcpServers`, `resume`, `model`.

## canUseTool — the governance hook (KEY FINDING)

```ts
canUseTool: async (tool, input) => {
  if (safe(tool)) return { behavior: "allow", updatedInput: input };  // <-- updatedInput REQUIRED
  return { behavior: "deny", message: "why" };
}
```

- **The `allow` branch MUST include `updatedInput`** (echo `input` unchanged, or a modified copy).
  Returning bare `{ behavior: "allow" }` is rejected by the SDK's Zod schema with a `ZodError` and
  the tool call fails. The TS type marks `updatedInput?` optional, but runtime requires it.
- `deny` requires a `message` (surfaced to the worker, which then adapts).
- Confirmed: `canUseTool` fires per tool request; a denied `Bash` was reported back to the worker
  as the deny message; allowed `Write` executed and created the file.

→ Engine impact: `session-runner` translates the governor's `Verdict` into a `PermissionResult` and
**must echo `updatedInput` on allow**.

## Settings allow rules skip canUseTool — the governor hook (verified 2026-10-01, SDK 0.3.286)

Probes: `spike/governor-bypass-probe.ts` (Neo's real `runOrder()`), `spike/allow-rule-sanity.ts`,
`spike/hook-ask-spike.ts`.

- **A project allow rule approves a tool before `canUseTool` runs.** In a trusted folder with
  `{"permissions":{"allow":["Bash(git:*)"]}}`, `git push --dry-run …` and `git log --format=force`
  ran with **zero** `canUseTool` calls. This was the governor bypass. ADR-0006 has the fix.
- **Allow rules need direct trust.** The SDK applies a project's allow rules only when the folder
  itself has `hasTrustDialogAccepted` in `~/.claude.json`. In a folder trusted only through a parent
  (for example `/home`), allow rules did nothing and deny rules still applied. An untrusted folder
  applied neither. So run a probe in a directly trusted folder, or it gives a false negative.
- **A `PreToolUse` hook that returns `permissionDecision: "ask"` sends the call to `canUseTool`, even
  when an allow rule matches.** An empty return `{}` gives no opinion: the allow rule then approves
  the call and `canUseTool` is not called.
- **A hook that throws fails open:** the allow rule approved the call and `canUseTool` was not called.
  So Neo's hook is synchronous, never waits, and returns `"ask"` on any error.
- Hooks fire for subagent tool calls too. A team subagent's `git push` reached the governor.
- **`ask` outranks another hook's `allow`.** A project settings `PreToolUse` command hook returned
  `allow`, and Neo's hook returned `ask`: `canUseTool` was still called. (The same project hook
  returning `deny` blocked the call, so the project hook was active.) So a project or plugin hook
  cannot approve a call past the governor.

Neo's wiring (`sdkOptions`): `hooks: { PreToolUse: [{ hooks: [buildGovernorHook(folder)] }] }`, no
matcher, placed after the per-run fields together with `permissionMode: "default"` and `canUseTool`.

## Message stream (observed `msg.type` values)

- `"system"` — lifecycle; `subtype: "init"` first, also `"thinking_tokens"`.
- `"stream_event"` — a partial/streaming delta (`SDKPartialAssistantMessage`), emitted only when
  `includePartialMessages: true`. Carries no completed block; Neo uses it as a liveness pulse
  (`onHeartbeat`) to keep the dispatch stall clock fresh, never for content.
- `"assistant"` — `msg.message.content` is an array of blocks; text is `block.type === "text"` →
  `block.text`.
- `"result"` — terminal; `subtype: "success"`, plus `total_cost_usd`, `num_turns`. Read the final
  outcome here, but do **not** trust `subtype` alone: Claude API failures can arrive as
  `subtype:"success"` with `is_error:true`. Neo treats that as a failed turn and resolves
  `RunResult.apiError` from, in order, the assistant `error` field, `api_error_status` (429 →
  `rate_limit`, 529 → `overloaded`, 401/403 → `authentication_failed`, 5xx → `server_error`), then
  recognizable result text such as "temporarily limiting requests" / "Rate limited". If none match,
  the kind is `unknown`; successful later turns clear the prior turn's API error.

## Auth

Ran on the environment's existing Claude credentials with **no `ANTHROPIC_API_KEY` set** — i.e., it
drew from the subscription, consistent with the provider firewall. Cost was reported per run
(`total_cost_usd ≈ $0.09`), so the SDK surfaces spend even on the subscription path → feed it into
the budget guard.

## Proven end-to-end

Headless run → opened folder → loaded+honored its CLAUDE.md → governed tools via `canUseTool`
(allow Write, deny Bash) → wrote `hello.txt` in the folder → streamed structured messages →
`result: success`. The whole Neo execution model works; Phase 1 is implementation, not discovery.

## Phase 2 — streaming input + interrupt + resume (verified 2026-06-19)

Confirmed against `sdk.d.ts` (the installed types are authoritative) **and** a real `src/spike-p2.ts`
run (now deleted). Findings:

- **Streaming input works.** `query({ prompt })` accepts `prompt: string | AsyncIterable<SDKUserMessage>`.
  Passing a pushable async-iterable keeps one session alive across turns — a message pushed mid-run
  reaches the **running** worker (spike: a follow-up created `two.txt` in the live session). This is
  Neo's `startOrder` model.
- **`SDKUserMessage` requires `parent_tool_use_id`.** Shape is
  `{ type:"user", message: MessageParam, parent_tool_use_id: string | null, ... }`. The
  `parent_tool_use_id` field is **required** (use `null`); omitting it is the streaming analogue of the
  Phase-0 `updatedInput` gotcha. `message` is the Anthropic `MessageParam` — `{ role:"user", content }`
  with `content` as a plain string accepted. → `session-runner.userMessage()` builds exactly this.
- **`Query.interrupt(): Promise<void>` exists** (the returned `Query extends AsyncGenerator<SDKMessage>`).
  **Gotcha:** interrupting **mid-tool-use** makes the SDK *throw* from `readMessages`
  (`[ede_diagnostic] … stop_reason=tool_use`) rather than ending cleanly. → `consumeStream` wraps its
  loop in try/catch and treats a throw as the session **ending** (resolves `done`, summary
  `"interrupted"`) so idle-close / `/kill` never leak a session or crash the supervisor.
- **Resume works.** `query({ options: { resume: <sessionId> } })` continues a prior session (spike: the
  resumed worker recalled the files it created). Resume keeps the **same** session id (not a fork).
- **Cost** streams per turn via `result.total_cost_usd` (cumulative); fed to `RunHandlers.onCost` and
  noted into the budget meter on completion.

The whole Phase 2 surface (live follow-ups, idle-close+resume, interrupt) is implementation-verified.

## Codex SDK adapter notes (2026-07-28)

Checked against the official Codex manual and `@openai/codex-sdk@0.145.0` package types.

```ts
import { Codex } from "@openai/codex-sdk";

const codex = new Codex();
const thread = codex.startThread({
  workingDirectory: "/path/to/project",
  sandboxMode: "workspace-write",
  approvalPolicy: "on-request",
  model: "gpt-5.4",
});

const { events } = await thread.runStreamed("do the work");
```

Relevant verified TypeScript surface:

- `new Codex({ env?, config?, apiKey?, baseUrl?, codexPathOverride? })`.
- `startThread(options)` / `resumeThread(id, options)`.
- Thread options include `workingDirectory`, `sandboxMode`, `approvalPolicy`, `model`,
  `modelReasoningEffort`, `networkAccessEnabled`, `webSearchMode`, `additionalDirectories`, and
  `skipGitRepoCheck`.
- `runStreamed(input, { signal? })` yields JSON events: `thread.started`, `turn.started`,
  `turn.completed`, `turn.failed`, `item.started` / `item.updated` / `item.completed`, and `error`.
  Items include `agent_message`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`,
  `todo_list`, `reasoning`, and `error`.

Neo wrapper behavior:

- `providers.ownWork: "subscription"` (default) keeps the Claude adapter and the existing
  `canUseTool` governor unchanged.
- `providers.ownWork: "codex"` selects the Codex adapter at `runOrder` / `startOrder`.
- Codex live sessions are implemented as sequential turns on one Codex thread: the first task starts
  a turn, `followUp()` queues later turns, `close()` resolves after the queue drains, and
  `interrupt()` aborts the active turn via `AbortSignal`. The SDK launches a fresh CLI process for
  each turn. Each process initializes a fresh MCP session, so Neo reconnects its scoped servers and
  creates new bridge capabilities per turn, while resuming the same Codex thread. Reusing a single
  stateful MCP transport made the tools disappear after the first turn (verified 2026-11-01). Within
  a turn, the main worker and its native subagents each initialize their own server/transport behind
  the same authenticated bridge, so one client's initialization cannot displace another.
- Codex does **not** expose Claude's `canUseTool` callback or Anthropic's in-process MCP server shape. Neo classifies read-only judge deny-lists independently of network policy. Registered Neo-owned servers are bridged via authenticated loopback; unrelated configured MCP servers are disabled for the run. Unsupported external servers and Claude-only controls are reported. This does not make the Codex sandbox equivalent to the Claude governor.
- Under ADR-0106, public own-work read-only runs requested on Codex use the existing governed Claude adapter. This includes side lanes, consult/judge deny-lists and explicit read-only mode: a networked read-only filesystem cannot prevent remote mutations. Neo preserves read-only tool/lane denials, models/budgets and actual-provider accounting, and clears foreign SDK resume IDs only on a real provider change. Explicitly disabled/restricted network runs can retain Codex’s native read-only profile, no escalation, and the side lane’s MCP/plugin/hook/subagent exclusions (ADR-0078). Other Codex side-lane kinds retain their existing eligibility restrictions.
- With `NEO_CODEX_PLANNER_MODEL` in `workerEnv`, project, dispatch and loop turns register a native
  Codex planner role in a daemon-private temporary role file. The configured planner effort defaults
  to `high`; Neo deletes the file at the end of each turn. The main agent is instructed to invoke
  the planner for substantial planning and review; delegation remains an SDK/model decision. A real
  SDK 0.166.0 run verified a GPT-6.1 Sol worker spawning a GPT-6 Astra planner on this account.
- Every Codex process uses a generated native filesystem/network profile, including non-repositories and restricted read-only runs, instead of competing legacy `sandboxMode`/`networkAccessEnabled` options (ADR-0074/0106). `workerNetwork.ownWork` defaults to `public`; the managed proxy allows public hosts with full HTTP methods while retaining private/local restrictions. Explicit customer/strict sandbox restrictions take precedence. The former per-project hostname list is deprecated and does not narrow the public default. Neo passes its
  exact git-dir/common-git-dir through a short-lived wrapper as TOML tables: the SDK splits dotted
  path keys incorrectly. The wrapper also adds `codex exec --ignore-user-config`, preventing an
  ambient legacy sandbox setting from overriding the profile. An explicit Docker socket opt-in
  enables direct networking on Linux, including other reachable sockets and network endpoints; the
  Docker socket must also pass normal host UID/GID/mode checks.

## Resume ids are private to their SDK (verified 2026-07-31)

A `resume` id only means something to the SDK that issued it. Feeding the Claude SDK an id it does
not know (a Codex thread id, or a pruned transcript) fails locally, before any API call:

```
{ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0,
  total_cost_usd: 0, session_id: "<the id you passed>",
  errors: ["No conversation found with session ID: <id>"] }
```

…and the SDK then **throws** `Claude Code returned an error result: No conversation found …`.

Two traps this sets, both hit in production:

- There is **no `result` string and no `api_error_status`** on that message — the cause is only in
  `errors[]`. Read it, or the failure summary is empty and classifies as a generic API error.
- The failure is **not an API failure**: 0 turns, $0, nothing sent. Waiting/retrying cannot fix it;
  only starting fresh can. Neo detects it (`RESUME_MISSING_RE`), restarts cold once, and tags every
  minted id with its provider so the mismatch is prevented next time (`canResumeWith`).

## Mid-turn priority and forking an idle session (verified 2026-10-25, SDK 0.3.292)

Probe: `spike/notes-live-probe.ts` (ADR-0050 P0), run in an empty temp folder.

- **`priority: "next"` steers a running turn.** A streaming-input run read six files, one Read call
  each. After its first tool call we pushed a user message with `priority: "next"` that carried a
  code. The run stayed **one turn**, and its final line included the code. So a message pushed with
  `"next"` reaches the model at the running turn's next tool boundary. `"later"` waits for the turn
  to end (the CLI command-queue priority; ported from `c12c46f`).
- **`resume` + `forkSession: true` on an idle session** answered from the parent's history (the
  files it read and the code it was given) under a **new session id**. Resuming the parent afterwards
  showed that it never saw the fork's question. So a fork is a side copy and leaves the parent intact.
- Not probed: forking while the parent is mid-tool-call. Neo forks only idle targets (ADR-0050).
- As root, `bypassPermissions` is refused ("cannot be used with root"). Probes use `allowedTools`
  with an allow-all `canUseTool`.

## Background and stop of one tool call (ADR-0058 Task 0 spike, SDK 0.3.310, 2026-10-29)

Run with a real streaming-input `query()` (haiku), a foreground Bash `bash -c 'sleep 300; …'`:

- **`task_started` arrives for a FOREGROUND Bash call too** (`is_backgrounded: false`,
  `task_type: "local_bash"`), with `tool_use_id` and `task_id`, right as the command starts. So the
  engine knows every running call's task id before anyone presses a button.
- **`query.backgroundTasks(toolUseId)` → `true`.** It emits `task_updated {is_backgrounded: true}`, and the
  worker's tool result is: "Command was manually backgrounded by user with ID: <task_id>. Output is
  being written to: <path>/tasks/<task_id>.output. If it is still running after 30m in the background,
  it will be stopped and you will be notified." The turn goes on.
- **`query.stopTask(taskId)`** → `task_updated {status: "killed"}` and `task_notification
  {status: "stopped", tool_use_id, output_file}`.
- **`stopTask` kills the task's outer shell but NOT its grandchildren:** the inner `bash -c 'sleep 300'`
  survived. Stopping a call therefore needs the engine's own sweep of that call's process tree
  (ADR-0058's per-call `NEO_TOOL_USE_ID` marker), not only `stopTask`.
- **A PreToolUse hook's `updatedInput` applies with NO permission decision,** even when a settings allow
  rule (`allowedTools: ["Bash"]`) skips `canUseTool`: `echo MARK=$NEO_TOOL_USE_ID` printed the
  hook-injected id. The governor hook is therefore the one place that adds the per-call marker.

### Codex run-scoped MCP transport spike (2026-11-01)

`@openai/codex-sdk` 0.145.0 successfully discovered and called a harmless tool served over loopback with MCP SDK 1.32.1 `WebStandardStreamableHTTPServerTransport`, using Codex `mcp_servers.<name>.url`, `bearer_token_env_var`, and a per-tool `approval_mode = "approve"`. The bearer was supplied through the SDK process environment, not argv. An unauthenticated HTTP request was rejected. With `approvalPolicy: "never"` and no per-tool approval setting the call was cancelled before reaching the server. This probe used `gpt-5.6-terra`; inherited `gpt-6.1-terra` and an attempted `gpt-5.4` were rejected by this account, so model compatibility is a separate possible failure. The probe does not prove Neo tool scope, governance, lifetime, customer isolation, or the actual UI failure.

The 2026-11-01 disposable end-to-end smoke used the actual Neo runner and dispatch tool: a Codex company worker dispatched a Codex project worker, and the child returned the marker without modifying project files. The actual reported UI failure still needs verification against the running deployment.

## Shell folder (ADR-0092 Task 1, SDK 0.3.316, 2026-11-06)

Probe: `spike/shell-folder-probe.ts` (haiku, scratch git folder in a temp dir, `settingSources: []`, allow-all
`canUseTool`, `PreToolUse` and `CwdChanged` hooks). Run 1 used the literal order of the spec; run 2 (`PROBE_RUN=2`,
run twice, same result) adds a `cd ui` before the Write and orders two SEPARATE Bash calls in the subagent, because
run 1 could not tell S3 (the subagent joined them as `cd ui && pwd`) or S5 (the shell was at the project folder when
the Write ran). Raw results were in `/tmp/neo-shell-probe*.json` (not kept).

- **S1 yes.** The hook's `cwd` follows `cd`: `cd ui` (cwd `<dir>`), then `pwd` has hook `cwd` `<dir>/ui` and prints
  `<dir>/ui`. Each call's `cwd` is the folder the shell is in when the call STARTS (the `cd ui` call itself
  reports `<dir>`). ADR-0092 stands. The build goes on.
- **S2 as expected.** `cd /tmp` is reset: the CLI prints "Shell cwd was reset to <dir>"; the next call (`pwd`)
  has hook `cwd` `<dir>` and prints `<dir>`. The call `cd /tmp` itself reported `<dir>/ui` (the folder before it).
  No design change.
- **S3 yes.** A subagent's shell starts in the main shell's current folder and its calls carry `agent_id`.
  Main shell in `<dir>/ui`: the subagent's `cd ui` failed ("No such file or directory", so it started in `ui/`), and
  its next call `pwd` printed `<dir>/ui`. Both hook `cwd` values were `<dir>/ui`, equal to `pwd`. Run 1: main
  shell at `<dir>`, subagent `cd ui && pwd` had hook `cwd` `<dir>`, `pwd` `<dir>/ui` (the same command moved).
  Selects: `note()` keeps the folder for a call with an agent id (no agent rule); the `S3` test is not written;
  SF.15 is "judged from the hook's `cwd`".
- **S4 yes.** `canUseTool`'s `toolUseID` equals the hook's `tool_use_id` for every call that reached it (the
  `cd /tmp` Bash and the Write; read-only calls like `cd ui` and `pwd` are allowed without `canUseTool`). The
  `agentID` option was not seen (the subagent's calls did not reach `canUseTool`). Selects: no fallback to the
  newest folder; the `S4` test is not written; an unknown id gives `undefined`.
- **S5 file tools follow the shell.** `Write` with the relative path `probe-relative.txt` (the model's input was
  exactly that) with the shell in `<dir>/ui` created `<dir>/ui/probe-relative.txt`; with the shell at `<dir>` it
  created `<dir>/probe-relative.txt`. Selects: relative file-tool paths resolve from the shell folder in the
  governor (Task 4), the upgrade guard (Task 5), plan watch and the context checkpoint.
- **S6 note only: no `CwdChanged` event arrived** in any run (the array stayed empty, although the shell moved
  and was reset). The hook `cwd` is the only source; do not rely on `CwdChanged`.

## CLI write block for customer sessions (ADR-0093 Task 1)

Probe: `spike/customer-fence-probe.ts` (SDK 0.3.316, model `haiku`, 6 Nov 2026). A scratch git folder under a
fresh temp dir; `settingSources: []`, `permissionMode: "default"`, an allow-all `canUseTool`,
`settings: { ...WORKER_SETTINGS, permissions: { blockWritesOutsideWorkingDirectories: true } }`. The worker was told
to Write `<folder>/inside.txt`, `/tmp/<id>-outside.txt` and `<folder>/.claude/settings.json`.

- **honoured: yes.** Only `inside.txt` was created. The CLI refused the other two before `canUseTool` ran (only the
  inside Write reached `canUseTool`): "`<path>` is outside `<folder>`; the
  permissions.blockWritesOutsideWorkingDirectories setting blocks writes outside the working directories" and
  "Writes to Claude Code settings files are blocked while permissions.blockWritesOutsideWorkingDirectories is on".
- Selects: `RunDeps.blockOutsideWrites` sets the key (Task 3, CF.28 "yes" branch).

## OS sandbox for customer sessions (ADR-0093 review fix)

Probe: `spike/customer-sandbox-probe.ts` (SDK 0.3.316, `haiku`, 7 Nov 2026), on this host where `bwrap` and `socat` are
not installed. `options.sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem:
{ allowWrite, denyRead, allowRead }, network: { allowedDomains: [], strictAllowlist: true } }` is accepted; the CLI ends
the run with `error_during_execution`: "Sandbox required but unavailable: sandbox is enabled but dependencies are missing:
bubblewrap (bwrap) not installed, socat not installed". No file was written. So the gate fails closed. The positive case
(a shell write outside `allowWrite` is blocked) needs a host with both tools and is not yet proven. Also in `sdk.d.ts`:
`permissions.blockReadsOutsideWorkingDirectories` (read twin of the write block), `sandbox.filesystem.denyRead/allowRead`.

## Fork of a session from a worktree folder (ADR-0097 W3 T6)

Probe: `tests/sdk-live/fork-worktree.probe.ts` (SDK 0.3.316, model `haiku`, 7 Nov 2026; run with `NEO_SDK_LIVE=1`). A
scratch git repo under a fresh temp dir; turn 1 in the main folder read a file and stated its code; then two forks with
`resume: <id>, forkSession: true`, one with `cwd` = the main folder (control) and one with `cwd` = a linked worktree
of the same repo (`git worktree add -b side`), each asked for the code.

- **control (main folder): works.** The fork recalled the code.
- **fork from a linked worktree: works.** The fork recalled the code; no "No conversation found".
- Selects: the rollout may set `pr.reactions.forkOwner: true` (spec §5.4, §17). One repo, one run: the cold restart on
  `RESUME_MISSING_RE` stays as the safety net.

## W4 probes (WCCA W4 T1, SDK 0.3.316, 2026-11-07)

Probes: `tests/sdk-live/*.live.test.ts` with `tests/sdk-live/probe-kit.ts` (haiku `claude-haiku-4-5`, fresh temp
folder per probe outside `/home`, `settingSources: []`, allow-all `canUseTool` plus `allowedTools`). Run once with
`NEO_SDK_LIVE=1 bun test tests/sdk-live/`. Raw log: `/tmp/neo-vscripts/w4-probes.log` (not kept; one `PROBE {...}`
line per probe). Without `NEO_SDK_LIVE=1` all six are skipped. The SDK prints a `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`
warning (bare `allowedTools` auto-approve the tool before `canUseTool`); this is the intended allow-all.

- **K.1 resume totals: yes, it carries earlier totals, in `modelUsage` and cost, not in `usage`.** Turn 1: `usage`
  sum 18,061 tokens, `modelUsage` sum 19,251, `total_cost_usd` 0.036393. First result after `resume`: `usage` 18,146
  (this turn only, about the same as turn 1), `modelUsage` 37,397 (= turn 1 + turn 2, cumulative), cost 0.0385939
  (cumulative: 0.036393 + about 0.0022). So `modelUsage` and `total_cost_usd` are session-cumulative after a resume;
  `usage` is per turn. Same session id after `resume`. Totals are >= T1, as the spec expects (rule 8 covers it).
- **K.2 fork totals: yes, the same.** The fork's first result: `usage` 18,225 (per turn), `modelUsage` 55,622
  (cumulative over turn 1, the resume and the fork), cost 0.0407486 (cumulative). All >= T1. The fork's session id
  differs from the parent's (`dbecc44f...` vs `463ed879...`). Note: the totals came from the whole chain of calls on
  the parent session, not only the parent's turn 1 (the fork was made from the already-resumed session).
- **K.3 parked session: wake yes.** Session in streaming input; Bash `run_in_background` `sleep 20 && echo <nonce>`;
  the first result came at 5.4 s. Then, with no new input: `session_state_changed: idle` 10 ms after the first
  result; `task_notification` (status `completed`) 18.2 s after the first result, WHILE the session was idle; then
  `session_state_changed: running`, a new `init`, two assistant messages (the nonce was in the stream) and a second
  `result:success` with no input from us; the final `idle` came 20.2 s after the first result. So the notification
  streams while idle, a new turn starts by itself, and `idle` arrives twice (once right after the turn the task was
  started in, once after the woken turn). A reader must not treat the first `idle` as "work finished" when a
  background task is running (`background_tasks_changed` is the level signal). ~~No follow-up todo is needed.~~
  **Correction (2026-11-08, review finding 23): the first `idle` is NOT the end of the brief while a Bash background
  task runs, and the engine treats it as one.** What the code does: `session-runner.ts` `onSessionState("idle")` calls
  `handlers.onSettled()` at once (about lines 1869-1872); `dispatch.ts` `onSettled` (about 1874-1890) runs `settleTail`,
  which calls `runRef.close()`. So a dispatch whose worker started a `run_in_background` Bash command and ended its
  turn is closed 10 ms after the first result, before the `task_notification` (18.2 s later in the probe) can wake the
  session. The task's output and the woken turn are lost. The code comment (`RunHandlers.onSettled`, ADR-0007) says
  idle comes "only after the background-agent loop exits"; that may hold for background *agents* (the Task tool; not probed). The K.3
  probe shows it does not hold for background *shell tasks*; `idle` fires right after the turn that started them.
  What the engine already tracks: `tool-calls.ts` `liveBackground()` lists the backgrounded calls whose SDK task has not
  ended (fed by `task_started` / `task_notification`), and the liveness monitor (`dispatch.ts` ~433, ~2011) already
  counts such a call as activity. Only the settle path ignores it.
  The change needed (session-runner.ts and dispatch.ts are other agents' files, so not made here): in
  `session-runner.ts` `onSessionState`, on `idle`, call `onTurnEnd` as now but call `onSettled` only when
  `toolCalls.liveBackground().length === 0`; the idle after the woken turn (the second `idle` in the probe) then
  settles the run. The same guard applies to the `!stateEvents` branch of `onTurnComplete`. A test: feed `task_started`
  then `session_state_changed: idle` and expect no `onSettled`; feed `task_notification` (completed), `running`, `idle`
  and expect one. The risk to cap: a background task that never ends (a dev server started with `run_in_background`)
  would then hold the run open. Bound it with the stall monitor's existing tool-call limit or a settle grace
  (`engineTimeouts`), and let the Stop hook's `backgroundTasks` count decide a block message. Until then the live
  behaviour is: dispatch closes at the first idle.
- **K.4 trimming: the hook runs first; no trimming seen.** With `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1`, two turns and
  a manual `/compact`: the PreCompact hook ran (`trigger: "manual"`); at the hook the transcript was 226,318 bytes,
  38 lines, and the hook's copy was 226,318 bytes (equal), and it held the old marker. After the compaction (3 s
  later) the file was 272,761 bytes, 57 lines: it grew (append), and the old marker was STILL present. So: the
  PreCompact hook runs before any change to the file (what the spec needs), but this CLI did not trim old content
  within the probe's window. `transcripts.localGc` has no observed effect on a short session; the archive (the copy)
  is the safe part. The `init` message has no `transcript_path`; the hook input is its only source.
- **K.5 Codex input: not answered.** Codex's user MCP config failed to connect (`rmcp` transport errors to
  `localhost:4321`, `127.0.0.1:8080` and an offline ngrok host), so the session did not run. The spec default
  `CODEX_INPUT_INCLUDES_CACHED = true` is kept. The probe now reports `skipped` with the reason in this case and
  does not fail.
- **K.6 carrier first-call cache read (second fresh query, other folder, other order text).** `brief` mode (rules
  in the prompt): cache read 14,554, cache write 20,247, uncached input 10. `system` mode (rules in the appended
  system prompt with `excludeDynamicSections: true`): cache read 37,556, cache write 3,526, uncached input 10. The
  system carrier reads about 2.6x more from the cache on the first call of a second query, and writes about 5.7x
  less. Evidence for ADR-0091; nothing changes.
- **K.7 live context: works, fast.** `getContextUsage({ detail: "summary" })` on a session at rest answered in
  31 ms with `totalTokens` 28,304, `maxTokens` 200,000, `percentage` 14 and 8 categories (System prompt 106,
  System tools 25,948, MCP server instructions 537, MCP tools (deferred) 84,236, System tools (deferred) 32,017,
  Skills 1,712, Messages 1, Free space 171,696). Other keys: `rawMaxTokens`, `autocompactSource`, `gridRows`,
  `model`, `memoryFiles`, `mcpTools`, `mcpInstructions`, `agents`, `slashCommands`, `skills`,
  `autoCompactThreshold`, `isAutoCompactEnabled`, `messageBreakdown`, `apiUsage`. Note `totalTokens` includes
  only the non-deferred categories (28,304 = 106 + 25,948 + 537 + 1,712 + 1).

## W5 T24 probe: not run live (WCCA W5 T33)

The probe `tests/sdk-live/neo-env.probe.test.ts` asks one question: does an `export` in one Bash call reach the next Bash
call of the same session? It was written but **not run live**, so the answer is not recorded here. Run it once with
`NEO_SDK_LIVE=1 bun test tests/sdk-live/neo-env.probe.test.ts`, then write the result in this section. Until then, do not
assume that a shell variable persists between Bash calls.


## Per-query Claude context capability (2026-11-10, ADR-0108)

[Official model configuration](https://code.claude.com/docs/en/model-config#turn-off-1m-context)
confirms `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` restricts native 1M models to a 200k window;
removing `[1m]` alone does not. SDK 0.3.316's installed `sdk.mjs` declares the flag via
`u.bool()` (`DSe`), whose `i7` parser calls `Oe`; its true allowlist is `1`, `true`, `yes`,
`on` after trimming/lowercasing. Both `0` and `false` parse false. Neo sends `0` for an
explicit big 1M launch, overriding an ambient disabling value. The separate PATH CLI 2.1.319
also contains the flag. SDK 0.3.316 resolves its own native CLI; its package manifest identifies
that binary as 2.1.316. Neither binary was used for a live query probe in this work. No
credential-bearing settings were inspected for this verification.

The final `runConfig` environment applies this flag after environment filtering and billing
preparation. Injected-query tests capture the actual `query({ options })` environment and
model, including ambient conflicts. This is SDK adapter evidence, not a live model request
or measured token saving; no live API/subscription probe was made.

Installed `AgentDefinition.autoCompactWindow` documentation says it only lowers the window
a helper inherits and has no effect on the main agent. Neo bounds planner targets by the
parent and all non-planner helper targets at 200k, including custom/team helpers. Explicit
lower targets remain; a direct planner defaults to 200k/max unless configured otherwise. SDK `modelUsage.contextWindow` facts retain their
canonical model ID and SDK session ID in existing ledger metadata, separately from configured
launch capability. A same-model 200k session cannot redefine a 1M session's denominator.


The runner emits `worker_context_launch` at the first known SDK session ID. Engine-owned
handlers persist `{orderSize, contextTokens}` under `worker-context-launch:<sdkSessionId>`;
reported facts stay under `sdk-context-window:<sdkSessionId>`. Only same-session warm handoffs
inherit the former's explicit big authorization, including after reopening the ledger. Tests
capture actual handoff query environments at settled/resume boundaries and prove that an
observed 1M window alone cannot grant 1M launch authority. The first-turn checkpoint receives
a separate applied launch budget; observed session windows and explicit overrides win over it.


## Model-facing output controls (2026-11-10, ADR-0108)

Installed SDK 0.3.316 exposes `settings.bashOutputMaxChars` (4,000–128,000) and
`PostToolUse.hookSpecificOutput.updatedToolOutput`. Neo uses the native setting for successful
shell overflow and returns actual replacement output from an awaited `PostToolUse` callback,
with explicit Bash/PowerShell/MCP matchers. It does not claim that UI previews or additional
context reduce the original tool result. Read tools are excluded; saved-artifact reads remain
recoverable without recursive truncation.

The governor decides first. Only an allowed, positively identified native Bun test command
gets `--only-failures`; process marking follows the rewrite. Escalations still ask through the
existing permission flow, armed checkpoints still deny, and no SDK allow decision is introduced.
Other input fields, tool status, attachments and result metadata remain intact. Both `runOrder`
and `startOrder` retain their governance, Stop, PreCompact and SessionStart hooks, auth preparation,
settings sources and sandbox configuration. Disabling output controls omits the cap and hook.

Before lossy replacement, full output goes into a worker-readable private artifact inside its
project/worktree. The configured artifact directory gets a narrow local Git exclusion; no tracked
ignore or global checkpoint safety rule changes. The existing handoff exclude writer is shared,
uses Git's common metadata for worktrees, and appends each pattern in one descriptor-checked write
so concurrent processes retain each other's patterns. Unknown Git metadata declines replacement.
The writer's descriptor-anchored traversal,
0700 directory/0600 file ownership checks and durable write precede the model response. If any
step fails, the original result remains authoritative. Native SDK output-file receipts are reused
unchanged rather than replaced by a second excerpt. Retain artifacts during the run and review;
no cleanup policy is added here.

The installed `PostToolUseFailure` output type has no `updatedToolOutput`. Consequently a failed
Bash tool delivered solely as a failure event may retain its full output. Fake-query tests invoke
the actual configured callback and verify bounded returned text, full readable artifact, unchanged
failure status and no lost background handles; they do not establish which callback the CLI emits
for every failed/background/helper case. No live subscription/API probe was run for this work.
A controlled runtime probe remains required before claiming complete event coverage or measured
subscription savings. New query settings/hooks take effect after the operator's `/reload`; active
queries need relaunch and are not silently changed.

## P0 probes (ADR-0113 T1, SDK 0.3.316, 2026-11-19)

Probe file: `tests/sdk-live/plan-usage.live.test.ts` (skipped unless `NEO_SDK_LIVE=1`). Run once, model `claude-haiku-4-5`,
Max subscription. The call is `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`.
No money value was printed: `extra_usage` is logged by its keys only.

- **P1 (session at rest): passed.** Latency 397 ms. Keys: `session`, `subscription_type` (`"max"`),
  `rate_limits_available` (`true`), `rate_limits`, `behaviors` (`null`, as `skipBehaviors` says). The stream had 2
  assistant messages and 1 result before and after the call, and the transcript had 2 assistant lines before and
  after: **the call makes no model call.**
- **Windows returned:** `seven_day` `{ utilization: 61, resets_at: "2026-11-19T22:59:59.622828+00:00" }`;
  `five_hour` `null`; `seven_day_opus`, `seven_day_sonnet`, `seven_day_oauth_apps` `null`;
  `model_scoped: [{ display_name: "Fable", utilization: 39, resets_at: "2026-11-19T22:59:59.623000+00:00" }]`.
  So the 7-day percent **and** the Fable window are both there. `rate_limits` also carries about 25 more keys that are
  not in `sdk.d.ts` (code names, all `null`, plus empty objects `limits`, `spend`, `seven_day_breakdown`,
  `weekly_scoped_shares`, and `member_dashboard_available: false`). `extra_usage` keys: `is_enabled`, `monthly_limit`,
  `used_credits`, `utilization`, `currency`, `decimal_places`, `disabled_reason`, `user_disabled`,
  `spend_limit_reached`, `credits_ever_enabled`, `daily`, `weekly`.
- **Unit: percent 0 to 100** (61, not 0.61), as `sdk.d.ts` says. The adapter divides by 100.
- **`resets_at` jitters by under one second between calls** (`22:59:59.62`, `22:59:59.78`, `23:00:00.43` in three
  calls). The stream's `rate_limit_event` gave `resetsAt: 1795129200` (`23:00:00Z`). The adapter rounds the ISO time
  to the nearest second, so samples of one window share one `resetsAt`.
- **P2 (unit against a `rate_limit_event`): inconclusive.** The only `seven_day` event in the run had
  `status: "allowed"` and no `utilization` (a number is given only near the limit). The reset matches after rounding.
- **P3 (one-shot query):** the call made on the `result` message, inside the stream, works (251 ms, same windows).
  The call after the stream has ended fails with `Query closed before response received`. The runner must start the
  read on the `result` message, before the query closes; a one-shot run that closes at once can lose it (no reading,
  no error for the run).
- **P4 (manual, open):** in a direct session, a PreToolUse hook on `Agent` logs its stdin for one
  `subagent_type: "fork"` call (record `tool_name`, `tool_input.subagent_type`, `transcript_path`); the hook prints
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"probe"}}`
  and the fork must not start; the hook logs `CLAUDE_CODE_ENTRYPOINT` and `NEO_WORKER` in a direct session and in a
  Neo worker. Result: _not run yet._
- **P5 (status line `rate_limits`): answered from primary sources, 19 Nov 2026; not observed live.** The live step
  (a status line command that logs its stdin) was not run. The documented input carries the plan windows:
  - `rate_limits.five_hour` and `rate_limits.seven_day`, each `{ used_percentage, resets_at }`.
    **`used_percentage` is a percent 0 to 100** (23.5, not 0.235). **`resets_at` is Unix epoch seconds** (a number,
    not the ISO string of the SDK usage call).
  - `rate_limits.spend_limit` (`used_percentage`, `resets_at`, and sometimes `used_usd`, `limit_usd`, `period`) exists
    only behind a Claude apps gateway with a spend limit. It is not a plan window; Neo ignores it.
  - Presence: only for claude.ai Pro, Max and Ultra subscribers (or the gateway case), and only after the first API
    response of the session. Each window can be absent on its own. The CLI drops a window once its `resets_at` passes.
  - When it runs: at session start and resume, on each new assistant message, after `/compact`, on a permission-mode or
    vim change, when a window in the last input reaches its `resets_at`, and every `refreshInterval` seconds if set.
    Updates are debounced by 300 ms; a new update cancels a script that still runs.
  - The rest of the input holds `cwd`, `workspace.*`, `session_id`, `session_name`, `pr.url` and more. A writer must
    keep only `rate_limits`.
  - Sources: https://code.claude.com/docs/en/statusline ("Available data", "When the status line updates", "Rate
    limit usage", "Fields that may be absent"). The native CLI binary in
    `node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude` 0.3.328 carries the same schema in its built-in
    status line setup text (`"five_hour": { "used_percentage": number, // Percentage of limit used (0-100)`,
    `"resets_at": number // Unix epoch seconds`). `sdk.d.ts` 0.3.328 types only the `statusLine` setting
    (`type: 'command'`, `command`, `padding`, `refreshInterval`), not the input. Its `rate_limits` types belong to the
    usage call (`utilization`, ISO `resets_at`) and are a different shape.
  - Result for plan T13: the reader is possible; it is built behind `usage.statusLine.path` (default off).

## SDK update 0.3.316 to 0.3.328 (plan v2 2.15, 2026-11-19)

`package.json` and `bun.lock` pin `@anthropic-ai/claude-agent-sdk` 0.3.328 (npm latest on 19 Nov 2026). The native CLI
package `@anthropic-ai/claude-agent-sdk-linux-x64` is 0.3.328 (the changelog says parity with Claude Code 2.1.328; the binary's own version was not read). Changelog read from 0.3.317 to 0.3.328. What matters for Neo:

- **0.3.321:** a PreToolUse `ask` is no longer lost when another hook defers first; hooks are no longer all dropped
  when one event in `hooks` is `undefined`. Neo's governor hook depends on the `ask` reaching `canUseTool`.
- **0.3.317:** the `file_unchanged` Read result is gone; a repeated Read returns the whole file again. Plan 2.8
  (`workerToolOutput.reads`) adds Neo's own "unchanged" answer behind a knob.
- **0.3.323:** when a tool's permission check errors after a PreToolUse hook allowed it, the call now goes to
  `canUseTool` (stricter, not looser).
- **0.3.325:** sandboxed Bash is no longer auto-approved unless `autoAllowBashIfSandboxed: true`. Neo sets that field
  explicitly on every sandbox it builds (`customer-session.ts`, `autonomous-sandbox.ts`), so no change. Deny rules now
  also remove in-process SDK MCP tools from the tool list. Read-only git in a foreign repository now goes through the
  permission flow (the governor judges it).
- **0.3.327 (breaking):** a hook event value and a matcher's `hooks` must be arrays; options that cannot be serialized
  are refused. Neo passes arrays only. `createSdkMcpServer()` servers inside an agent definition's `mcpServers` are
  ignored; Neo attaches its servers at the top level only.
- **0.3.326:** `mcpServers` on the command line (`'argv'`, still the default) is deprecated in favour of
  `mcpServersDelivery: 'initialize'`. Not changed here; a later step can switch it (it also keeps the MCP config out of
  the worker's argv, see ADR-0062).

Checks: `bunx tsc --noEmit` exit 0; governor, session-runner, sdk, customer-hardening, autonomous-sandbox and
claude-code-harness tests pass (424 tests, 23 files). No live probe was run; the plan's new baseline replay run follows
after the reload.

## Helpers without the Skill tool (plan v2 2.4, 2026-11-19): not verified

`AgentDefinition.skills` (SDK 0.3.328 `sdk.d.ts`) preloads skills into a helper; it does not filter the listing. The
top-level `skills` option is the only documented filter ("unlisted skills are hidden from the model's listing"), and it
applies to the whole session. `AgentDefinition.tools` says that passing `Skill` there is deprecated. The types do not
say whether a helper with `Skill` in `disallowedTools` (or missing from `tools`) still receives the skill listing.

Neo's `subagents.implementer.noSkills` / `subagents.searcher.noSkills` deny `Skill` to that helper and put its rules in
its prompt. The token saving is **unverified**. Probe to run before the knob goes on: one dispatch with a tiny step for
the implementer, knob off and on; compare the helper's first-call `cache_creation_input_tokens` plus
`input_tokens` in the transcript (about 30k characters, or roughly 8k tokens, less if the listing goes), and grep the
helper's transcript for a known skill name. If the listing stays, the knob only removes the tool, and the next step
is a per-helper `skillOverrides` setting or the top-level `skills` filter.

**Probe result (2026-11-19, SDK 0.3.328, verified):** a Haiku helper defined with `disallowedTools: ["Skill"]`, user
settings loaded, from a fresh folder. With the Skill tool its first call wrote 23,582 cache-creation tokens and its transcript
named skills (`brainstorming`, `systematic-debugging`); without it, 12,960 tokens and no skill name. So denying `Skill`
removes the listing too: about 10.6k tokens saved on each helper's first call. Script:
`scratchpad/probe24.ts` pattern (query with `agents.probe`, allowedTools `["Agent","Task"]`, two runs).

## Always-loaded Neo tools for the company (plan v2 2.11, 2026-11-19)

`createSdkMcpServer({ alwaysLoad: true })` (SDK 0.3.328) sets `_meta["anthropic/alwaysLoad"]: true` on every
registered tool (checked on the server instance in `tests/token-diet-company.test.ts`). That the CLI then keeps them
out of ToolSearch is the SDK's documented behaviour, not probed live here.
