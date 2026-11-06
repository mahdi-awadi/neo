# A shell call is judged from the folder its shell is in

**Status:** accepted (2026-11-06; built `41a44fd`, `bd5370c`; the probe on SDK 0.3.316 confirmed the hook's cwd follows `cd`, subagents start in the main shell's folder and relative file-tool paths follow the shell — `docs/sdk-notes.md`) · roadmap step 4 (`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md`,
§2.1 item 3) · amends ADR-0031 (project fence), ADR-0072 (upgrade guard), ADR-0085 §9.6 (held-out fence) and
ADR-0086 (cause gate). Spec: `docs/superpowers/specs/2026-11-06-shell-folder-paths.md`. Plan:
`docs/superpowers/plans/2026-11-06-shell-folder-paths.md`.

Numbering: the world-class plan reserved 0092 for its W6 change-set ADR. That plan's own rule applies: each phase
takes the next free number at its design step, so W6 takes a later number.

## Context

A worker's shell keeps its folder from one call to the next. After `cd ui`, the next command runs in
`<project>/ui`. The CLI resets the folder only when a `cd` leaves the session's working directories (the project
folder); ADR-0031 already records that reset. The probe in this ADR's plan re-checks both facts on SDK 0.3.316.

Neo reads every shell command as if it started at the top of the project folder:

- the upgrade guard (`src/engine/size-guard.ts:306`, and `:285` marks a missing file as new);
- the project fence (`src/engine/governor.ts:101-117`);
- the held-out fence (`governor.ts:193-204`);
- the cause gate (`governor.ts:317-345`);
- and the other shell readers on the same path: the side-lane rules (`src/engine/lanes.ts:147`), the bisect
  guard (`governor.ts:264-289`) and the publication rule (`src/engine/github-actions-policy.ts:37`, `:52`).

The governor hook gives `decide()` only the tool and its input (`src/engine/session-runner.ts:633`). The SDK
gives every hook the shell's real folder as `cwd` (`sdk.d.ts:178`), and the tool-use id. `canUseTool` gets the
tool-use id (`toolUseID`, `sdk.d.ts:295`) but no folder.

What this cost on 6 Nov: gold #1190 was a quick order. Its worker ran `sed -i … package.json` while its shell
was in `ui/`. The guard saw a new `package.json` at the project root, the "new module" rule moved the order to
big, and the worker stopped to write a plan. The real file was `ui/package.json`, a version bump (rule `deps`:
standard).

The same mistake can also let a write through. From a shell in `/home/gold/ui`, the path
`../../eticket-v3/notes.md` is in `/home/eticket-v3`. Read from the project root it is `/eticket-v3/notes.md`,
which is outside the work root, so the fence allows it. And for Neo's own project the held-out suite is inside
the project folder (`company/heldout`). A `cd` into it in one call and a plain `cat` in the next call pass the
held-out fence.

## Decision

1. **One input: the shell folder.** The governor hook reads the `cwd` the CLI reports for the call. One pure
   function (`shellFolderOf`) accepts it only when it is an absolute path. Anything else (missing, empty,
   relative, not a string) gives no shell folder, and the rules use the project folder as they do today.
2. **One record per run.** The hook notes each call's shell folder under the call's tool-use id
   (`ShellFolderLog`, bounded). `canUseTool` reads it back by `toolUseID`. So the hook and `canUseTool` judge
   the same call from the same folder. This matters because the hook's verdict is not final: for anything it
   does not allow, it sends the call to `canUseTool`, which decides again (ADR-0006). The stream observers read
   the record too. An entry goes when the call's result arrives.
3. **Every shell reader starts there; the fences still judge against the project folder.** `GovernorCtx` gains
   `shellFolder`. Every reader of a shell command on the governor path starts from it: the project fence, the
   held-out fence, the cause gate, the side-lane rules, the bisect guard and the publication rule. The questions
   "is this another project?", "is this in the gate root?" and "is this inside the lane's project?" are still
   asked about the session's project folder. A relative file path in Write or Edit also resolves from the shell
   folder, if the probe shows that the CLI does the same (Decision 5).
4. **The upgrade guard counts the real file.** `touchOf` takes the shell folder. The guard's steer gets the
   call's id and shell folder from the hook and records the touch under that id. The stream may report a call
   before the hook runs; a touch built then is replaced by the hook's.
5. **Proved on the real CLI first.** A scripted SDK run (`spike/shell-folder-probe.ts`) records, on SDK 0.3.316:
   that the hook's `cwd` follows a `cd` inside the project; what happens after a `cd` out of it; whether
   `canUseTool`'s `toolUseID` is the hook's `tool_use_id`; what a subagent's calls report; and where a relative
   `file_path` lands. The findings go to `docs/sdk-notes.md`. If the hook's `cwd` does not follow a `cd`, the
   build stops at that point and this ADR is revised.

## Considered options

- **Send the shell back to the project folder after every call** (`CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1`
  in the worker env). Rejected. It changes how every worker works (models expect a `cd` to stay). It also
  depends on a CLI promise that the engine never sees: if that promise changed in an SDK update, the bug would
  come back without a sign. Reading the folder the CLI reports is an observation, not an assumption.
- **Track the folder with the `CwdChanged` hook.** Rejected as the source. It is a second copy of a fact that the
  `PreToolUse` input already carries for each call. An event can be missed or come in a different order, and
  subagents keep their own folders. The probe records it only as a cross-check.
- **Read the live shell's folder from `/proc/<pid>/cwd`.** Rejected: a race against a process that may not exist
  between calls, and Linux-only.
- **Make the hook's verdict final** (deny in the hook, so `canUseTool` needs no folder). Rejected. The hook never
  resolves an escalation (ADR-0006): trust, the operator's approval and the fail-safe deny live in `canUseTool`,
  so `canUseTool` must see the same folder.
- **Fix each rule separately.** Rejected: six copies of the same reading drift apart. One resolver, one context
  field.
- **A config switch back to the old reading.** Rejected: the old reading is the bug. To roll back, revert the
  commits.

## Consequences

- Verdicts change in both directions, and both are corrections: fewer false "big" moves and fewer false fence
  escalations for work in a sub-folder; new escalations or denials where a relative path really reaches another
  project or the held-out suite.
- ADR-0031's note "a `cd` does not carry into the next Bash call" stays true only for a `cd` that leaves the
  project. Inside the project, the engine now follows the shell.
- Known limits stay: code that writes files by itself (`python -c`), `tar -C`, `make -C`; a lone `cd` into the
  held-out folder is not refused by itself, but every call after it from there is.
- Codex is unchanged: it has no hook, and its own sandbox limits its writes.
- No ledger migration, no new config key, no new user-facing text, no preamble change.
- Built after todo #1194 lands, on top of its edits. Built on dev, not live until the operator's reload
  (ADR-0054).
