# Auto-memory is the one project memory; Neo memory Phase 2 is retired; a repeated correction becomes a proposed rule or check, never a memory line

**Status:** accepted (2026-11-07; the operator approved the W7 spec; built on `dev` `1e2609a`…`d040d0a` plus the wiring `5014c98`, ledger v22). Proposed 2026-11-06. Phase W7 of the world-class plan, tasks 7.6 and 7.7, and roadmap decision 9
("ADR-0020: auto-memory as the one project memory; retire or re-point memory Phase 2"), which the operator accepted
on 2026-11-06 (`docs/HISTORY.md`, "roadmap decisions"). It folds in the open plans
`docs/superpowers/plans/2026-07-23-memory-phase2.md` (built, off) and
`docs/superpowers/plans/2026-10-06-one-project-memory.md` (step 1 built). Spec:
`docs/superpowers/specs/2026-11-06-wcca-w7-index-the-why.md`. It decides ADR-0020's open items 2–4. Related:
ADR-0099 (the why index), ADR-0094 (protected instruction files, W7.5), ADR-0018 (attention items), ADR-0085 (the
verification policy).

## Context

- **Auto-memory** (Claude Code's own per-repository notes) is the only learned memory that runs. Measured
  2026-11-06: 897 notes in the 12 folders of the tracked repositories; the `MEMORY.md` index of eticket-v3 is
  21,660 bytes and of waselni 21,476 bytes, close to the part the CLI loads (200 lines / 25 KB, ADR-0020). Past
  that part, index lines are not loaded, and nobody is told.
- **Neo memory (Phase 2)** is a second implementation of the same idea: capped `§`-entry files in
  `<folder>/memory/`, a frozen snapshot, an FTS index file, the `memory`/`memory_search` tools, daily logs, a flush
  sentence and the `memory-dream` loop. It is built and off: `config.json` has no `memory` key, so `memory.scopes`
  is `[]`. About 1,100 lines of code and five test files keep it alive. Three other modules use its helpers
  (`safeFtsQuery`, `scanMemoryText`, `MEMORY_INJECTION_PATTERNS`).
- `agent/memory/` still holds the 4 files ADR-0020 said to move. Test runs left auto-memory folders under
  `/tmp-*` keys.
- The operator corrects Neo by denying approvals, by `/kill`, and in words. Nothing records these as one fact, and
  the old plan P7 would have turned them into memory lines applied under caps.
- The operator's pain list of 2026-11-06 includes the pile of cards (problem 6): a nightly loop that posts a card
  each night would add to it.

## Decision

1. **Auto-memory is the one project memory.** Neo memory Phase 2 is retired: its modules, tools, loop, gate,
   snapshot, daily log and flush wiring are removed. `memory.scopes` (and every other `memory.*` key) is ignored; when
   a value is set, the engine sends one alert at boot. The shared helpers move to neutral modules with no change in
   behaviour.
2. **Its two useful ideas are re-pointed, not kept.** Recall becomes the task-history kind `memory` (ADR-0099): the
   notes of each tracked repository's auto-memory folder, with their provenance, keyword-searchable now. The dream
   budgets become the budgets of a **memory tidy**: a proposal that shrinks a project's auto-memory (merge, shorten
   or remove `project`/`reference` notes, rewrite the index) so the index loads whole. `feedback` and `user` notes
   are never changed by a tidy. A tidy is applied only by the operator's tap, by engine code, after a backup and a
   check that no file changed since the proposal.
3. **`/memory` makes auto-memory visible** in Telegram and the console: per project the notes, the index size
   against the load limit, the lines that are not loaded, broken links and unlinked notes; one note; a search (the
   history kind `memory`); and removal of one note to an engine-owned trash folder. A deterministic attention item
   says when an index is near the load limit (housekeeping) or past it (needs you).
   The heartbeat reads only `MEMORY.md` for this check. It uses the same byte and line
   limits as the full report without reopening every note at each tick.
4. **A typed correction is a feedback note.** `/correct [project] <text>` writes an auto-memory note of type
   `feedback` in the project's folder, puts its index line in an "Operator corrections" section at the top of
   `MEMORY.md` (so it loads even when the index is long), saves a remembered history entry, and records a
   correction row.
5. **Corrections are durable pointers.** The ledger table `corrections` (v22) records each sign that the operator
   corrected Neo: an explicit Deny tap on an approval (not a timeout), `/kill`, `/correct`, and, only when its window
   is set, a message to a project soon after its result. A row holds pointers (order, thread, message, tool and a
   normalized pattern, the note and the remembered ref), never text. Nothing is recorded for a customer-driven
   session.
6. **A repeated correction becomes a proposed rule or check, never a memory line.** A built-in loop,
   `corrections-review` (off by default), wakes a model only when a project has a group of at least
   `corrections.minRepeats` corrections with something new. The worker proposes through one tool: a path-scoped
   rule line (`.claude/rules/<name>.md`), a check (`.neo/checks.json`), or a governor rule (W5.4's rules; only `ask`
   or `deny`, never `allow`). The engine checks the evidence (the corrections exist, belong to the project, reach the
   count, back no other proposal), the text (no secret, no injection shape), and the kind (a check must pass at HEAD
   before it is offered). Each proposal is an attention item that holds the exact text and its hash. Apply runs
   engine code: a governor rule is written as a row; a rule line or a check becomes an operator-caused todo with the
   exact text, through ADR-0094's approved route, and a check change still needs the verification policy's Accept
   (ADR-0085). Reject keeps the group quiet for a cooldown. One correction alone proposes nothing.
7. **Where facts go.** The handoff and wrap-up prompts get one line in place of Phase 2's flush sentence: learned
   facts go to this project's auto-memory, the state of the work to the handoff note, rules to CLAUDE.md or
   `.claude/rules/` through the operator; never a secret, never another project's memory.
8. **The leftovers move once,** by an operator-run admin tool with a dry run: the 4 `agent/memory/` files become
   `-home-neo` auto-memory notes; auto-memory folders whose key is a temporary path go to the trash folder.

## Considered options (rejected)

- **Turn Phase 2 on.** A second memory beside auto-memory: two indexes loaded into a session, drift between them
  (seen in ADR-0020: the same facts in `-home-neo` and `-home-eticket-v3`).
- **Keep Phase 2 built and off.** Dead code, a second vocabulary ("Neo memory"), and tests to maintain for nothing.
- **Point Phase 2's three-operation write tool at auto-memory.** The CLI owns that folder's format (front matter,
  one index line per note); a second writer with another format breaks it.
- **Move auto-memory into the repository or the company folder** (ADR-0020 options a and b) and **turn it off for
  workers** (option d): rejected there for reasons that still hold.
- **A nightly dream that edits memory, or posts a card every night.** Memory poisoning without review, or more
  cards in the pile.
- **Apply corrections automatically under caps** (old plan P7). A learned change that nobody read can widen what Neo
  does; every learned change is applied only by a tap.
- **Corrections as memory lines.** A prose line is loaded, not enforced. The operator wants the mistake to fail a
  check or meet a rule.
- **Corrections only in `events`.** `events` is the diagnostic log and is pruned at 50,000 rows; W2 made the same
  call for cause records.
- **A `proposals` table.** Attention items are the one board (ADR-0018). W1's policy acceptance already keeps an
  exact hash in an item's facts and acts on a tap; a tidy's files live in an engine-owned folder.
- **Group free-text corrections by text matching.** Similar words do not mean the same correction. The worker judges
  similarity; the engine checks the evidence.
- **Append a correction's index line at the end of `MEMORY.md`.** The end is the part that is cut first past the load
  limit.

## Consequences

- No behaviour change from the retirement: Phase 2 was off. Consult runs lose `memory_search` (it searched an empty
  index); `history_search` covers recall.
- Auto-memory writes by workers stay as ADR-0020 decided. ADR-0094 decides which paths may write auto-memory; this
  ADR needs operator-path workers to keep writing notes and their index lines without an approval prompt, and needs
  ADR-0094's operator-approved route for the todo that applies a rule line. The engine's own writes (`/correct`,
  `/memory forget`, a tidy) are recorded as `memory_write` events with the new file hashes, so ADR-0094's change
  report can tell them from an unknown edit.
- The `corrections-review` loop costs tokens only when its gate finds a new repeated group. Recording corrections
  costs one row each.
- The governor-rule proposal kind works only when W5.4's rules exist; until then the tool refuses it.
