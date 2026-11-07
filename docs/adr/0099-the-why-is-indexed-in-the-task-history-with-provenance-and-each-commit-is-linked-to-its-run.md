# The why is indexed in the task history: ADRs, terms, commits, incidents and causes, each hit with its provenance, and each commit linked to the run that made it

**Status:** accepted (2026-11-07; the operator approved the W7 spec; built on `dev` `1e2609a`…`d040d0a` plus the wiring `5014c98`, ledger v22). Proposed 2026-11-06. Phase W7 "Index the why" of the world-class plan
(`docs/superpowers/plans/2026-11-02-world-class-coding-agent.md`, tasks 7.1–7.3), as narrowed by the roadmap of
2026-11-06 (§3.1: 7.4 cut, 7.5 designed on its own as ADR-0094). Spec:
`docs/superpowers/specs/2026-11-06-wcca-w7-index-the-why.md`. Plan: none; built from spec §23 (no separate plan file).
Builds on ADR-0067 (the task history), ADR-0085 (verification), ADR-0086 (causes and incidents). Related: ADR-0100
(auto-memory and corrections), ADR-0094 (protected instruction files), ADR-0037 (the commit finish).

## Context

A worker or the operator often asks "why is this code like this?". The answer is in ADR files, in a project's
`CONTEXT.md`, in commit messages, in incidents and in cause records. The task history (ADR-0067) indexes only
Neo's own ledger rows: briefs, orders, results, digests, operator messages, plans, project notes, git/GitHub items,
decisions and remembered entries.

Facts checked on 2026-11-06 (read-only):

- The repos Neo works in hold many of these documents: eticket-v3 has 4,908 commits on its branches and 281 ADR
  files; neo has 911 commits and 89 ADRs (its `CONTEXT.md` has about 270 terms); gold has 123 ADRs, adminli 76.
  The 12 auto-memory folders of the tracked repos hold 897 notes.
- Ledger v20 (W2) has the tables `incidents` and `causes`. W2 keeps their rows on purpose ("the record W7
  indexes"). No change-feed trigger watches them.
- A commit does not say which Neo work made it. W1 records an order's base commit only when verification is on:
  none of the 1,164 dispatches of the last 30 days has one. Of the 1,254 orders of those 30 days that are not
  customer or consult orders, 1,182 (94 %) are dispatches or side lanes (chats −2 and −5); the operator's own
  chats made 72.
- A hit names its source (ref, kind, project, date), but not whether it is still true. An ADR may be superseded. A
  note that names `src/engine/plans.ts:815-822` may point at lines that moved.
- The embedder is down (#886). Search answers by words and ids only, and the backlog waits.
- Every project's `.githooks/` folder is tracked in git where the security kit is installed (neo, eticket-v3), and
  git 2.52 on this host has no config-based hooks.

## Decision

1. **Six new kinds in the one archive.** `incident` and `cause` come from the ledger through the change feed (ledger
   v22 adds their triggers). `commit`, `adr` and `term` come from the tracked repositories. `memory` (auto-memory
   notes) comes from each tracked repository's auto-memory folder (ADR-0100). Every new kind uses ADR-0067's
   chunks, word index, secret and injection rules, firewall, model tag, forget and tombstones. A repository-backed
   ref is `<kind>:<project>/<key>` (a project name has no `/`), for example `commit:neo/<sha>`,
   `adr:neo/docs/adr/0067-….md`, `term:neo/CONTEXT.md#task-history`, `memory:neo/<note>.md`.
2. **A repo feed beside the change feed.** One indexer step reads the tracked repositories (the git producer's list)
   in bounded batches. It reads committed content only (`git log --branches`, `git show HEAD:<path>`), never the
   working tree. Cursors (HEAD, branch tips, file signatures) live in `history.db` and are saved in the same
   transaction as the entries they produced. A commit that no local branch holds any more, a deleted file and a
   removed note are archived, never deleted (ADR-0067 §4.4).
3. **Provenance on every hit.** A hit carries: its origin (ledger, repository, auto-memory, remembered), the file and
   the commit its text was read at, when the history stored it, an ADR's status (from the ADR's own status line
   only; a "supersedes ADR-N" in another ADR is shown as a mention, never as a status), how a commit is linked to
   Neo's work, whether a commit is still on a branch, and **stale references**: code locations the entry names
   (`path:line`) that changed, moved or were deleted after the entry was written. The history anchors each named
   location at the commit of the entry's own time, records the lines' hash, and checks it again when the
   repository's HEAD moves. Search only reads the stored state: no git call at query time.
4. **Run commits are the engine's link.** At the end of each dispatch run (and at each turn end of an operator
   session) the engine records the run's own commits in the ledger (`run_commits`): non-merge commits between the
   run's start and end HEAD, made during the run. This needs no worker and no trailer, and covers every run.
5. **Trailers are the portable copy, written by the worker and checked by the engine.** A per-order section after
   the brief (never the preamble) gives the exact lines: `Neo-Trace: <thread ref>`, `Neo-Todo: <id>` (or
   `Neo-Order: <first 8 of the order id>` when the order has no todo) and `Neo-Plan: <plan id|none>`. Mode per
   project: `off` (default), `ask` (at a settled end, one **trailer finish** follow-up asks the run to amend its own
   local commits; it never blocks), `require` (as `ask`, and verification needs the evidence `trailers`, so enforce
   mode does not give `ready` without them). The check reads the trailers with git's own parser
   (`%(trailers:key=…)`), only for the run's own non-merge commits that no remote branch holds. A commit that
   carries another Neo order's trailers (a cherry-pick or a rebase) is accepted as "carried".
6. **It works keyword-only.** Every new kind is word- and id-searchable without the embedder (`ADR-0067`,
   `#1189`, a sha, `incident 12`, a ref). The indexer embeds waiting chunks in a configured kind order (commits last
   by default), a configured list of kinds can stay keyword-only, and coverage counts only the kinds that are
   embedded.
7. **No code index.** W7.4 is cut. Code is found with codebase-memory and grep; ADR-0067's refusal of a second
   search store stands.

## Considered options (rejected)

- **Git notes (`refs/notes/neo`) written by the engine.** Deterministic and needs no worker, but notes are not pushed
  by default, GitHub does not show them, and a rebase drops them unless every repository sets `notes.rewriteRef`.
  The engine-side link is `run_commits` anyway.
- **An engine-installed `prepare-commit-msg` hook.** It would run even with `--no-verify`, but repositories with the
  security kit track `.githooks/`, so the hook would be a tracked change in every project. A shim hooks folder set
  through `core.hooksPath` or `GIT_CONFIG_*` for worker processes would have to delegate every other hook, and one
  bug would silently skip the security kit's fail-closed hooks (ADR-0051). An operator session's cause also changes
  every turn, while a process environment does not.
- **The engine rewrites the run's commits to add trailers.** It changes the shas a worker reported and that a plan
  or a result may cite.
- **Trailer values in the dispatch preamble.** The values change per order (W4's stable prefix keeps them below the
  brief), and the preamble is at its ceiling.
- **Checking only HEAD.** A run makes several commits; all of its own commits are checked.
- **Polling `incidents` by `updated_at`.** A second sync path beside the change feed (ADR-0067 rejected polling).
- **Indexing the working tree.** Half-written files and uncommitted secrets would enter the archive.
- **Remote branches by default.** Dependency-bot branches are noise; a config entry can add `--remotes`.
- **Query-time git checks for staleness.** A git spawn per hit on every worker search, under load.
- **Anchoring staleness at the HEAD of indexing time.** Wrong for every entry the backfill indexes late.
- **"Superseded" from another ADR's mention.** Mentions are often partial ("supersedes ADR-0070 for deploys").
- **A per-project code index on the shared Meilisearch (7.4).** Cut by the operator; ADR-0067's reasons stand (no
  answer when down, no credentials, a second ranking).
- **Specs, plans and CLAUDE.md as new kinds.** Plans and specs written in a run are already history entries (the
  plans table). CLAUDE.md is loaded into every session. A config entry can add them later.

## Consequences

- Ledger v22 (migration) adds `run_commits`, `corrections` (ADR-0100) and the change-feed triggers for `incidents`,
  `causes` and `run_commits`. `history.db` v3 adds `repo_heads`, `repo_files` and `source_paths`.
- The first repo pass is a backfill of about 20,000 small chunks (commits, ADRs, terms, notes): keyword-searchable
  within minutes, meaning-searchable when the embedder runs (hours of CPU, commits last).
- Hit lines grow by one provenance line. The worker tool's description names the new kinds.
- A dispatch with trailers on gets a short section after the brief (about 300 characters) and at most one trailer
  finish turn. With trailers `off` nothing changes for workers; `run_commits` is still recorded.
- Operator sessions get no trailer section; their commits are linked by `run_commits` only.
