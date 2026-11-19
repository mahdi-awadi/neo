# Autonomous runs run in the OS sandbox

**Status:** accepted (2026-11-19; built on branch `track-s`, plan v2 step S.1, decision D12 (a)). Not live until the
operator's reload (ADR-0054) and `sandbox.autonomous: "on"`. Reuses the customer sandbox of ADR-0093; does not change
ADR-0094 (instruction files), ADR-0106 (worker network) or the customer firewall.

## Context

Loops, golden replays and engine-started work run with no human watching. Their only guard is the governor: a
deterministic rule set over tool calls. A rule can miss a shell shape (a keyword regex is bypassable; a new program
writes where no reader looks). Then a loop's shell can write anywhere the daemon user can, and reach any host. The
customer path already runs its shell commands in the Agent SDK's OS sandbox (bubblewrap and socat on Linux,
ADR-0093); `bwrap` 0.10.0 and `socat` are now installed on this host, and unprivileged namespaces work.

## Decision

1. **Scope (code, not config).** `inAutonomousScope`: a loop (the secretary loop too) and a `background` dispatch (the
   engine started it: a replay or golden run, an incident sweep, a PR or dependency round, any other dispatch with workClass `background`). Never an
   interactive operator order, the operator's own sessions, helper runs of an interactive order (tester, review,
   handoff), customer work (it keeps its own, stricter sandbox) or a Codex run (Codex has its own sandbox policy).
2. **The sandbox.** One builder, `osSandbox` (customer-session.ts), now serves both paths; the customer output is
   unchanged. An autonomous run gets: `enabled`, `failIfUnavailable`, no unsandboxed escape, no auto-allow (the governor
   still decides every call), writes only in the run folder (for a linked worktree also the git directories its branch
   needs, `laneGitWritePaths`), the system temp folder and `sandbox.extraWritable`; reads are not limited (a loop reads
   the code it checks, tool caches and skills); network only to `sandbox.allowedDomains`, a strict allowlist (so the
   ADR-0106 public default does not widen it).
3. **Refuse without it.** With the knob on and the OS sandbox missing (`sandboxMissing`: `bwrap` or `socat` not on
   PATH), the run does not start: a loop fire ends at once with the text and a once-a-day notice (no worker, no
   throw), and a dispatch is refused (`dispatch_refused`, reason `sandbox_missing`). The text names the cause and the
   two ways out. The CLI's `failIfUnavailable` is the second gate.
4. **The knob.** `sandbox.autonomous`: `"off"` (default, today's behaviour) or `"on"`. `allowedDomains` and
   `extraWritable` are config, never code.

## Known limits

- The SDK sandbox confines the shell (Bash) only. File tools (Write, Edit) stay under the governor: the project fence
  (ADR-0031) asks before a write into another project, and an autonomous escalation is denied on a loop and asked on a
  background dispatch. A file-tool write outside `/home` is still allowed by ADR-0012's standing approval. The CLI's
  `blockWritesOutsideWorkingDirectories` was not reused: its setting also blocks reads outside the folder.
- A loop whose folder is a linked worktree gets no extra git directories (its commits fail in the sandbox); loops run in
  main checkouts today.
- A background brief delivered into an already running session keeps that session's options.

## Rejected options

- **A rootless container (podman) per run.** Heavier start, a second image to maintain, and the CLI, the governor hook
  and Neo's in-process MCP server would have to cross the container boundary. The SDK sandbox wraps only the shell and
  keeps everything else as it is (D12 (a)).
- **The sandbox for every run, interactive orders included.** The operator's own orders often need the network and
  other folders (deploys through prod-ops, cross-project work the operator approves); a sandbox there would turn
  approvals into silent failures. D12 limits it to runs nobody watches.
- **A fresh temp folder per run as the only scratch.** Tools (`bun test`, `git`) write to the system temp folder by
  name; a per-run folder would need `TMPDIR` plumbing through every runner for little gain on a single-user host.
- **Fall back to running unsandboxed when the sandbox is missing.** That is the failure the knob exists to prevent;
  the run refuses instead.
- **Deny reads of the home folder, as for customers.** Autonomous runs are the operator's own work; they read skills,
  `~/.gitconfig` and tool caches. The risk this ADR closes is writes and network, not reads.

## Consequences

- With the knob on, a loop that needs a host (a package registry, GitHub) lists it in `sandbox.allowedDomains`.
- Rollback without code: `sandbox.autonomous: "off"` and a reload.
- No ledger migration.
