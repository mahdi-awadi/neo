# The engine checks the index on every dispatch and hands the worker its name

**Status:** accepted (2026-10-09) · amends the 2026-07-21 dispatch-mandatory-codebase-memory design.

Workers kept reporting that codebase-memory had no index for their project. On eticket-v3 (todo
#132) only `home-eticket-v3-ui-agency-ui` was listed, so the worker indexed the repo itself. The
operator saw the same on every project.

## Root cause (evidence, 2026-10-09)

1. **The binary loses index DBs.** codebase-memory-mcp 0.8.1 writes a whole new DB file when any
   file changed: on a scratch repo, one changed file gave the DB a new inode. The process also
   crashes. `coredumpctl` shows 11 SIGABRT dumps of the binary since 2026-10-05, all inside
   `neo.service`, two of them with 75 MB and 111 MB heaps. Index files the engine had logged as
   indexed (`/home/prod-ops`, `/home/neo/agent/desks/research`) no longer exist in
   `~/.cache/codebase-memory-mcp/`. `home-eticket-v3` was listed on 2026-10-08 and missing on
   2026-10-09 until the worker rebuilt it at 10:11.
2. **The engine checked once per daemon lifetime.** `makeIndexer` cached "indexed" for each folder
   on its first check and never looked again. A DB lost after that stayed lost for every later
   dispatch until a restart. The same cache meant the engine never refreshed a stale index:
   `/var/log/neo.log` shows only "indexing / indexed" pairs, never a refresh.
3. **The preamble did not name the project.** It told the worker to `list_projects` and match
   `root_path` itself. When the DB was missing, the worker saw no match and indexed the repo
   itself, or fell back to reading files.

## Decision

- **Check on every dispatch.** `ensureIndexed` calls `list_projects` each time (0.2–0.5 s). There is
  no "already indexed" cache. Concurrent dispatches to one folder share one run.
- **Index a missing folder. Refresh a stale one.** "Stale" means the folder's git HEAD differs from
  the HEAD the engine last indexed it at. That HEAD is stored in the ledger's `meta` table
  (`cbm:<folder>`), so a restart does not re-index everything. A folder with no record is refreshed
  once. The binary's own file hashes make an unchanged repo cheap (0.04 s on /home/neo). A folder
  that is not a git repo has no freshness signal and is indexed only when missing.
- **Hand the worker the exact name.** `ensureIndexed` returns `{ project }`, read back from
  `list_projects` after indexing, never derived by the engine. Dispatch prepends one line,
  `codebaseMemoryLine`, to the brief: "indexed this project as `<name>` (fresh at its HEAD) … Do NOT
  call `list_projects`, `index_status` or `index_repository`". If no index could be made, the line
  says to read files and not to try to index.
- **Worktrees use the main project's index.** A worker that makes a worktree is told to use the same
  index for structure and to read the files it changed directly. A dispatch whose folder is itself a
  worktree is indexed under the name the binary gives that path.

## Considered options

- **Keep the cache and invalidate it on a timer.** Rejected. A lost DB is still invisible until the
  timer fires, and the check it saves costs well under a second.
- **Re-index on every dispatch.** Rejected. On eticket-v3 a rebuild takes about 36 s and writes a new
  326 MB file. Doing that per dispatch also gives the crash more chances to lose the DB.
- **Freshness on uncommitted changes too.** Rejected. The worker's own uncommitted work changes
  constantly, so every dispatch would rebuild. The index maps committed code; the worker reads its
  own changes directly.
- **Derive the name from the path (`/home/x` → `home-x`).** Rejected. That is the binary's private
  rule. Reading the name back from `list_projects` cannot drift from it.
- **Index each worktree under its own name.** Rejected as the default. Each one would add a
  100–300 MB DB (`home-mirshad-.claude-worktrees-devqa` is 97 MB). Worktree folders are temporary
  (CLAUDE.md), and their DBs outlive them.
- **Upgrade codebase-memory-mcp to 0.11.0** to stop the crashes. Not decided here: the updater holds
  it because its release notes flag a breaking change. That is the operator's call (`/updates apply
  codebase-memory-mcp`). This ADR makes the engine correct whichever version runs.

## Consequences

- The first dispatch to a project after its HEAD moved waits for the refresh. On eticket-v3 that is
  about 36 s, before the stall clock starts.
- The preamble shrank by about 700 characters; the name line is about 520.
- Restart-gated: the running daemon keeps the old once-per-lifetime cache until it restarts.

## Amendment 2026-11-22 (a hung index no longer holds a dispatch)

On 22 Nov an eticket-v3 dispatch stayed "preparing" for 10 hours because `ensureIndexed` waited for an
index run that did not end. Now the dispatch waits for the index at most `CM_DISPATCH_WAIT_MS_DEFAULT`
(120 s, `src/engine/codebase-memory.ts`; the `waitMs` option of `makeIndexer`, 0 = wait without limit).
After that the engine logs "still indexing … the dispatch goes on without it" and the dispatch starts with
no index name. The index run itself keeps going and stays in the in-flight map until it ends, so a second
dispatch to the same folder joins that run and does not start another. The wait is a code default; it is not
yet in `config.json`.

## Shared builds · 21 December 2026

The current dispatch budget is 150 ms. One full repository index on the
shared host used about 7.7 GiB of resident memory during an active build
period. Starting one such process per project can leave too little room for
the commands that prompted those indexes. A slow chat notification could
also leave one folder permanently waiting to start.

Share only overlapping initial list reads. Each folder still checks its
own HEAD, and a warm hit need never wait in the rebuild queue. Run one
rebuild at a time per shared indexer. A waiting rebuild checks the list
and HEAD again when it gets its turn. Confirm the result with a fresh
list before recording the HEAD. Bound the wait for the optional first
index notice and release the slot on success or failure.

On Linux, ask the scheduler to give the newly spawned rebuild process
lower priority. Leave list reads, the daemon, other processes and the
indexer's configured worker count alone. Scheduling is best effort. The
existing tool timeout remains separate from the dispatch budget.

In an isolated 360-file TypeScript fixture, the default worker count and
limits of one and two produced 10,801 nodes and 20,160 edges each. The
smaller settings showed no consistent reduction in peak resident memory.
The concurrency limit covers rebuilds launched by the engine's shared
indexer. A single large build, a worker's own MCP calls and other software
on the host can still consume significant resources.

## Finish or release a rebuild after a stop request · 21 December 2026

The original client sent one termination request when the configured
deadline elapsed, then kept reading stdout indefinitely. An unresponsive
process could retain the shared rebuild slot for every project. Even a
successful, single-use server could outlive its request. Forcing a stop
at the first deadline would also interrupt useful work. On 21 December,
a large repository finished successfully after roughly 10 minutes and
43 seconds with the default five-minute deadline.

Keep the first stop request. Allow an already submitted rebuild two
more intervals to finish writing the index. The default total is 15
minutes. This covers the measured completion with room for variation.
On a complete reply, confirm the project through a fresh list read
before saving its HEAD. At the final deadline, reject the outstanding
read, close both pipes and end that one subprocess. Release the slot
even if another process still holds a pipe. A failed refresh leaves
the previous HEAD in place. The normal worker launch budget is still
150 ms. A zero operation timeout disables both deadlines.

Initialization and list reads do not write an index. Reject those
requests at their first deadline. Use the existing command shutdown
grace for a server that stays alive after its request ends. Use the
subprocess handle owned by this invocation, without searching by
process name or signalling an SDK worker.
