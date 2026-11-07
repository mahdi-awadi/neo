# Auto-memory — operator guide (ADR-0020, ADR-0100)

Claude's auto-memory is the project memory. Each repository has one folder of notes at
`~/.claude/projects/<repo path, with "-" for each non-letter>/memory/`. The folder holds a `MEMORY.md` index and
one file per note. All worktrees of a repository share one folder. Your own Claude Code sessions and Neo's
workers use the same folder.

Neo memory (the engine's older second store) is retired. Its `memory.*` config keys are ignored, and the engine
sends one alert at boot if any is set. Recall of notes is part of the task history (kind `memory`,
`docs/history.md`).

- Decisions: `docs/adr/0020-*.md` and `docs/adr/0100-*.md`. Terms: `CONTEXT.md`.
- Config: `docs/CONFIG.md` ("Auto-memory", "corrections"). Code: `src/engine/memory-dir.ts`,
  `src/engine/memory-tidy.ts`, `src/engine/corrections.ts`, `src/engine/proposals.ts`.

## Who writes it

The CLI writes it in your own sessions and in workers on operator paths. Customer work (a tainted brief) runs
with auto-memory off. Loops, helper runs and background dispatches cannot change it (ADR-0094). The engine itself
writes it only when you give a command or tap a button.

## The load limit

The CLI loads only the start of `MEMORY.md` into a session: the first 200 lines or 25,000 bytes. A line past
either limit is not loaded, so the worker does not see it. The limits are in `autoMemory.indexMaxLines` and
`autoMemory.indexMaxBytes`.

The engine checks each index. The state is `ok`, `near` (at `autoMemory.nearRatio`, 0.9, of a limit) or `over`.
A `near` index raises one housekeeping item. An `over` index raises one needs-you item
(`memory_over_limit`). The item resolves when the index is back to `ok`.

## Commands (admin; the console chat box takes the same commands)

| Command | What it does |
| --- | --- |
| `/memory` | One line per repository: notes, index size against the limit, state, newest note. |
| `/memory <project>` | The folder, notes by type, the index state, dangling links, unlinked notes and the newest notes. |
| `/memory show <project> <note>` | The note, quoted as data. The name must be a plain file name in the folder. |
| `/memory find <words>` | Search the history kind `memory`. |
| `/memory forget <project> <note> [reason]` | Shows the note and a Remove button. The tap moves the file to the trash folder (`autoMemory.trashDir`), removes its index lines and forgets its history entry. |
| `/memory tidy <project>` | Admin only. Writes the tidy request and starts the `memory-tidy` loop, as the Tidy button and the `tidy` tap do. Without the loop hook the request waits for the next fire. Unknown project: "No tracked project named X." |
| `/correct [<project>] <text>` | Saves a correction as a feedback note, an index line under the heading `Operator corrections` and a remembered entry. As a reply to a Neo message, it takes that message's project and thread. Text that looks like a secret writes nothing. |

Numbers in all replies stay left-to-right, also in Arabic.

## The Memory panel (console)

Each project page has a Memory panel: the index state, the notes, a Tidy button and a Remove button for each
note. The Tidy button starts a memory tidy for that project. Remove works as `/memory forget`.

## Memory tidy

Memory tidy shrinks an index that is near or over its limit. It is a proposal: nothing changes until you tap
Apply.

- The built-in loop `memory-tidy` runs it. It is **off by default** and runs in **observe** mode. Its schedule is
  `autoMemory.tidy.cron` (empty: no schedule). Turn it on with `/loop memory-tidy on`.
- The Tidy button in the Memory panel, the Tidy tap on a `memory_over_limit` item and `/memory tidy` ask for one run
  for one project. **A requested tidy runs live, even while the loop is in observe mode**: an observe worker has no
  propose tool and could do nothing. A scheduled fire with no request keeps observe and only reports what it would
  propose. The worker is still read-only; it can only propose. To let scheduled fires propose too, send
  `/loop memory-tidy live`.
- Only one tidy fire runs at a time. A second request while one runs answers "already running". Its request stays
  written, so the running fire or the next fire picks it up.
- The worker reads the notes and sends one proposal: a new index, notes to remove and notes to shorten. The engine
  checks it. It refuses a proposal that changes a `feedback` or `user` note (`autoMemory.tidy.keepTypes`), leaves a
  dangling or unlinked note, stays over the limit, grows the memory or holds a secret.
- A valid proposal gives one `memory_tidy` item with a diff. Apply writes the files after it checks that none
  changed since the proposal. Removed notes go to the trash folder. Reject keeps every file.
- Proposal folders live in `autoMemory.tidy.proposalDir` for `autoMemory.tidy.keepDays` days.

## Corrections become rules

The engine records a correction when you tap Deny on an approval, use `/kill`, use `/correct` or (if
`corrections.followUpWindowMs` is set) write right after a result. It stores a pointer, not the text.

The built-in loop `corrections-review` is **off by default** and runs in **observe** mode. It runs on
`corrections.review.cron` (Monday 09:00). When the same correction appears `corrections.minRepeats` times
within `corrections.lookbackDays`, the worker proposes the smallest rule, check or governor rule. The engine checks
it and raises one `proposal` item. Only your Apply tap queues the change. A rejected proposal is not offered again
for `corrections.rejectCooldownDays` days. The engine never runs a proposed check when it raises the proposal: the
card shows the command as text. Apply queues a todo; its worker runs the check on a clean checkout of HEAD first
(when `corrections.verifyChecks` is on) and adds it only if it passes. Turn it on with `/loop corrections-review on`, after about a month of
recorded corrections.

## The admin tool

`bun tools/memory/admin.ts <command>` is for leftovers. It changes nothing without `--apply`.

| Command | What it does |
| --- | --- |
| `status` | Every repository's memory health, and memory folders that map to no tracked repository. |
| `migrate-agent-memory [--apply]` | Turns each file of `agent/memory/` into a note of the Neo checkout's memory folder. The originals go to the trash folder. |
| `strays [--apply]` | Finds memory folders of temporary paths that still hold notes. `--apply` moves the notes to the trash folder. |

A rerun finds nothing left to do. `NEO_DIR=<folder>` names the Neo folder.
