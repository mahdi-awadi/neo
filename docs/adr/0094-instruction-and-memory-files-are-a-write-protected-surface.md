# Instruction and memory files are a write-protected surface

**Status:** accepted (2026-11-06; built `939ab1b`, `d9c984b`) · world-class plan W7.5 and review focus 9 · roadmap step 20 · narrows ADR-0012
(the standing out-of-folder write approval no longer covers instruction files on autonomous paths) · builds on
ADR-0092 (shell folder). Spec: `docs/superpowers/specs/2026-11-06-protected-instruction-files.md`. Plan:
`docs/superpowers/plans/2026-11-06-protected-instruction-files.md`.

## Context

Some files steer every later session in a folder: `CLAUDE.md`, `AGENTS.md`, `MEMORY.md` and memory files,
`.mcp.json`, and `.claude/` and `.codex/` (settings, hooks, allow rules, agents, skills). A wrong line in memory
becomes a standing belief; a changed setting or `.mcp.json` starts code at the next session.

Today any worker may write these files. Inside the project folder every write is allowed. Outside it, own work —
loops included — has the operator's standing approval (ADR-0012), so a loop can rewrite `~/.claude/settings.json`
or the operator's auto-memory without anyone being asked. Nobody watches a loop, an engine-started background
dispatch, customer work or the engine's helper runs. The world-class plan (W7.5) and the roadmap (step 20) ask for
write protection there, and no change on the operator's own paths.

## Decision

1. **The set.** An instruction file is any path whose name is `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
   `MEMORY.md` or `.mcp.json`; any path with a `.claude` or `.codex` segment; and the project's own `memory/` folder.
   The path as written and its real path are both checked. The set is config (`governor.instructionFiles`).
   Also in the set: `AGENTS.override.md`, `.agents/`, `~/.claude.json` and `/etc/claude-code/` (managed settings and MCP; `files` in the config; not hashed by the check), a protected folder itself, and every operand of a move, removal, link or download, so a move or a write into the folder counts.
2. **Who.** The operator's sessions and the dispatches the operator ordered: unchanged. A background dispatch the
   engine started: an approval card with a short preview of the change (a fenced escalation; trust never approves
   it). Loops, customer work and the engine's helper runs: a plain deny that tells the worker to put its proposal in
   its result. The table is code, not config. A dispatch site that sets nothing is protected (fail closed).
3. **Where.** One governor rule in `decide()`, after the cause gate and before the safe-tool allow and the standing
   approval, used by both entry points (hook and `canUseTool`). It reads file tools and shell writes through one
   shared write-target reader (moved out of the cause gate), from the shell folder (ADR-0092).
4. **The preview.** Bounded; withheld when it matches a secret pattern.
5. **The instruction check.** The engine hashes the instruction files at the start and the end of every autonomous
   run, on both SDKs. A change the operator did not approve during the run raises one attention item. This catches
   what a tool-level rule cannot read: a script, interpreter code, a Codex worker.
6. **No CLI block here.** `blockWritesOutsideWorkingDirectories` is not turned on for loops or background
   dispatches: it would refuse every out-of-folder file write (a wider change than this decision) and it lets
   auto-memory through. Customer sessions use it (ADR-0093).

## Considered options

- **Only tell workers in the brief.** Rejected: rules live in code (`CLAUDE.md`); a preamble line costs every run and
  does not hold.
- **Deny on operator paths too.** Rejected: the operator keeps these files current through their own sessions
  ("save new facts to docs and memory").
- **Escalate on loops as well.** Rejected: a loop's escalations are denied anyway (ADR-0004); a plain deny is clearer
  and records the same refusal.
- **Turn auto-memory off on autonomous paths.** Rejected: those runs lose the project facts they read; only writing
  is the risk. Tainted briefs and customer sessions already run with it off.
- **Lock the files with file modes or `chattr`.** Rejected: workers run as root (ADR-0084 D3), and a lock would also
  stop the operator's own edits.
- **Restore a changed file automatically after the check.** Rejected: it could undo an operator edit made at the same
  time; the check reports and the operator decides.
- **Put `.neo/` in the set.** Rejected: W1 freezes the check policy for each dispatch and lints a change to it
  (ADR-0085).
- **Turn on `blockWritesOutsideWorkingDirectories` for every autonomous path.** Rejected (Decision 6).

## Consequences

- A loop that wants a change in an instruction file reports it; the operator applies it.
- An engine-started background dispatch asks with an approval card; an unanswered card is denied (ADR-0012).
- A Codex autonomous run has no governor; it gets only the check.
- Rollback without code: `governor.instructionFiles.enabled: false` and a reload.
- No ledger migration, no preamble change. Built after todo #1194 and ADR-0092. Not live until the operator's reload
  (ADR-0054).

## Amendment (2026-11-19, plan v2 S.4): skills stay local or signed

A skill or plugin runs with the operator's rights in every later session, and public skill hubs have shipped
malicious skills. So an install is not left to the autonomous-path rule above:

- **What counts.** A write under a `governor.instructionFiles.skillDirs` folder (default `.claude/skills` and
  `.claude/plugins`, anywhere: a project, `~/.claude/skills`, `~/.claude/plugins`), through the shared write reader
  (`writeItemsOf`); an unpack into one (`git clone` destination, a git write in a repository there, `unzip -d`,
  `tar -x -C`, `wget -P`, `curl -O`); and an installer command (`claude plugin install|add|update|enable`,
  `claude plugin marketplace add|update`, `skills add|install|update`, also through `npx`, `bunx`, `pnpm dlx`,
  `npm exec`). Reading or running an installed skill (`python ~/.claude/skills/x/run.py`) is not an install.
- **Where.** On every governed run, the operator's own sessions and interactive dispatches included. The rule is a
  module setting of the governor (`setSkillInstallGuard`, set at boot), not the run's `instructionFiles` guard: that
  guard also fences every escalation of a run and drives the end-of-run check, which an operator run must not get.
- **Verdict.** A fenced escalation that names the install: an approval card that project trust never approves. The
  strictest of it and the other rules wins, so a loop still gets the plain deny of this ADR, and another escalation
  of the same command (a `git push`) is shown on the same card. A reader that throws asks.
- **Switch.** `instructionFiles.enabled: false` turns it off with the rest; `skillDirs: []` turns off only this rule.
  There is no separate on/off knob: the plan's goal is that an install is never silently allowed.

Rejected: a keyword regex on the command (a skill script run would ask every time); signing or a hub allowlist now
(no signer exists yet; the card is the gate until one does).

## Follow-up check for memory writes · 21 December 2026

The attention check reads the latest memory writes once per scan. To attribute
a reported change to Neo, it must read the complete regular file within the
instruction snapshot byte limit and match the newest recorded digest. Use
the same nonblocking open as the instruction check. A replaced link, pipe,
oversized file or incomplete read leaves the change visible.
