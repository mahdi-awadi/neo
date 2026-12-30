# ADR-0057: side lanes — small, independent tasks run beside a project's main task

**Status:** accepted (2026-10-28; the operator approved the plan
`docs/superpowers/plans/2026-10-28-side-lanes.md` and it is built on `dev`, restart-gated). Spec: `docs/superpowers/specs/2026-10-28-side-lanes-design.md`.
Amends ADR-0008 (one todo at a time per project). Related: ADR-0001 (work class and reserve), ADR-0012
(out-of-folder writes), ADR-0031 (project fence), ADR-0037 (commit finish).

## Context

ADR-0008 runs one todo at a time per project. eticket-v3 has 7+ queued todos. Some are small side jobs:
create a dev super-admin user, change a password, run a test, check docker, run a CityNet API test.
They wait hours behind long builds, but they touch nothing the build touches. The operator wants them
to run at the same time.

## Decision

1. **The chief of staff decides the lane.** It already rewrites every operator order into a brief.
   `dispatch` and `todo add` get `lane: "side" | "queue"` and, for `side`, a `kind`:
   `read-only | ops | test | code`. No separate classifier call is made on this path. AI deciding is
   allowed in Neo (operator, 2026-10-28). The **engine** still enforces the lane.
2. **A brief with no lane goes to the queue** (today's behaviour). This covers plan Execute taps,
   attention briefs, `todo add` without a lane and old callers. No classifier in v1: the engine has
   no Jev or ScaleDown integration to reuse, and a wrong "side" guess costs more than a wait. A
   config switch (`lanes.noLaneClassifier`, only `"none"` in v1) leaves room for one later.
   Customer-tainted work never gets a lane; it does not go through the todo queue at all.
3. **A side lane is its own session.** It is a fresh, single-brief dispatch run with its own registry
   entry, marked with its lane, that never resumes the main session. `findByFolder` (the main-lane
   lookup used by reuse, focus, busy and replies) skips side-lane sessions. Approvals, decisions,
   the stall monitor and the result to the dispatcher already work per session, so they work per
   lane.
4. **Isolation lives in the governor**, through one new field on `GovernorCtx` (`lane`), and a
   forbidden action is **denied** with a clear message (never escalated):
   - shared-folder kinds (`read-only`, `ops`, `test`): no `Write`/`Edit`/`NotebookEdit` in the
     project folder (`read-only`: nowhere except the temp dir); no Bash write commands or
     redirections into the project folder; no git write subcommands; no container lifecycle commands
     (`docker`/`docker compose` `restart|stop|start|up|down|kill|rm|build|create`, `systemctl
     restart|stop|start`).
   - `code`: runs in a temporary git worktree on branch `side/<todo id>`, under `lanes.worktreeRoot`
     (outside the work root, so no file watcher in the main folder sees it). It is denied writes and
     git commands in the main project folder, `git checkout`/`switch` of another branch, `git push`,
     and container lifecycle commands. When it ends, the engine removes the worktree (the branch
     stays). If the branch has commits, the engine queues a main-lane todo: "merge `side/<id>`".
5. **Caps fall back to the queue.** `lanes.maxSidePerProject` (default 1) and
   `lanes.maxDispatchesHost` (default 3, counting every running dispatch run, main and side). If a cap
   is hit, the side todo waits as a queued **side** todo. It starts when a side slot frees, without
   waiting for the main queue. The interactive reserve (`heldByReserve`) applies as for any dispatch.
   `lanes.enabled: false` sends every brief to the queue.
6. **One scheduler.** The todo queue gains a lane column; its pump releases queued side todos into
   free side slots and main todos as today. Side runs go through `dispatchToProject`, with options
   that skip session reuse, the commit-finish nudge (ADR-0037), the context handoff and the main
   project's notes block.
7. **Visible everywhere.** `/list`, `/todo`, the console Queue tab and the `todo` tool show side lanes
   in their own section, with the kind: `▷ #812 side·ops running 3m — create dev super-admin`.

## Rejected

- **An external classifier on every brief.** The chief of staff already reads the order and writes the
  brief, so a second model call adds cost, delay and a second opinion that can disagree.
- **Running side tasks inside the main session (subagents).** The main worker would have to stop and
  delegate. Its context and turn are shared, so nothing actually runs in parallel from the queue's view.
- **A second scheduler or a second session table.** The todo queue, registry and dispatch already hold
  every needed state; a lane is a column and a field.
- **Isolation by prompt only.** A worker that misreads its brief would edit the main tree. The
  governor must deny it.
- **A worktree for every side task.** `ops`, `test` and `read-only` tasks act on the running services
  and the current code. A worktree would make them test the wrong tree, and it costs a dependency
  install.
- **Escalating a forbidden side-lane action to the operator.** The answer is always "no"; asking only
  blocks the lane.

## As built (differences from the first draft)

- The shell reader moved to `src/engine/bash-walk.ts`, shared by the project fence and the lane rules
  (`laneVerdict` in `lanes.ts`). This avoids an import cycle between `governor.ts` and `lanes.ts`.
- The PreToolUse hook turns the lane's deny into "ask", as it does for every non-allow verdict, so the
  call reaches `canUseTool`, which denies it. A project's settings allow rule cannot skip it.
- A side todo that dispatch refuses (no worktree, or the Codex SDK) is moved to the main queue, so no
  work is lost.
- A retried `code` lane whose `side/<id>` branch survived a restart continues on that branch.
- Writes to `/dev/null`, `/dev/stdout` and `/dev/stderr` are never refused.

Fixed after the independent reviews (2026-10-28):

- The shell reader now sees **quoted** redirect targets (`> "/path"`). This also closes a gap the
  project fence had before. It looks through wrapper commands (`sudo -E`, `timeout 30`, `nohup`,
  `command`, `exec`, `time`, `nice`, `stdbuf`, `xargs`).
- Container lifecycle also covers `--project-directory`, `compose run`, `system`/`volume`/`container`
  `prune`/`rm` and `service X restart`. A plain `docker run` (a separate one-off container) stays allowed.
- Lane path checks resolve symlinks. `update-ref`/`symbolic-ref` are git writes. A `code` lane may not
  delete, rename or force a branch.
- Side-lane orders are recorded under their own pseudo-chat (`SIDE_CHAT`), so `lastSessionFor`, the
  reload snapshot and consult forks never pick up a side conversation for the main lane. Side sessions
  are never snapshotted on reload. A finished side session is removed, which frees its name.
- A side lane's `ask_operator` marks its own session blocked. Its open question parks a **side**
  continuation (or holds an early answer for it), so the answer resumes that lane, not the main session.
- Done-closing (`closeSupersededTodos`) and queue positions stay within one lane. A `code` lane's
  merge todo is queued only when it ends well (never for a failed or retried run, never twice). A kept
  dirty worktree is reused by the retry.
- `cancel` on a running side todo names the side session for `/kill`.

## Known limits

- The governor reads Bash text. An interpreter that writes files itself (`python -c`, `node -e`) is not
  parsed, nor is a path in a shell variable (`D=/home/p; cd $D`), nor `make <target>`, `npm install`
  or `curl -o`. This is the same limit as the project fence (ADR-0031). The kinds are small, declared tasks,
  and `code` work is isolated physically in a worktree.
- A `code` side lane cannot run a dockerized test stack bound to the main folder. It suits small code
  changes checked by unit tests.

## Amendment 2026-11-17: shared-folder kinds are side lanes on a free project too

Bug: a `read-only` side todo for `/home/prod-ops` (#1418) never started. The project had no running or queued
work, and the rule "a free project simply runs in the main lane" turned the side brief into a main-lane todo.
The main lane then applied the worker transition: the project's earlier 1M session must be handed off before a
200k worker starts, and a handoff needs a clean tree. `/home/prod-ops` is an ops workspace with 50+ uncommitted
files that belong to the operator, so the todo waited for ever.

Decision: a side brief of a shared-folder kind (`read-only`, `ops`, `test`: `isSharedFolderKind` in `lanes.ts`)
is a side lane even when the project is free (`todo-queue.ts`, `submit`). These kinds never write the project's
files, so they need no clean tree and no handoff, and they start in their own fresh session at once. A `code`
lane, a `queue` lane and an unlaned brief keep the clean-tree rule. A free project under a hold (reload,
cooldown, reserve) is still refused by dispatch, as before. If a side lane cannot start (lanes off, Codex), the
todo still joins the main lane, so its work is never lost.

Rejected: letting the handoff of a large session proceed without a clean tree when the next todo is non-editing.
The handoff exists to keep uncommitted work out of a lossy switch and to give the next worker a note that
matches the tree; relaxing it for one kind of todo would need a second rule inside the transition and would
still resume the fat session for no reason. The lane route needs no handoff at all.
Test: `tests/side-lane-free-project.test.ts`.

## Select work by lane (2026-12-20)

Each queue pass visits only projects with queued work in that lane. Keep each
project's place based on its oldest queued item across both lanes. Read the
first side item through the same ordered index as the main queue. A held item
still allows the engine to look for eligible work further down the queue.

Capacity comes from a single count of running todos. The host total includes
all projects, and each project keeps separate counts for main work, operator
side work and customer side work. Idle sessions and waiting todos consume no
slots. The queue checks the ledger again before each new placement.
