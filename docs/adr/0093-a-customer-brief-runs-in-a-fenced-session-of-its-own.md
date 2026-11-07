# A customer brief runs in a fenced session of its own

**Status:** accepted (2026-11-06; built `55ab552`, `c151036`, `024aba6`; the probe showed the CLI honours `blockWritesOutsideWorkingDirectories` — `docs/sdk-notes.md`) · roadmap step 7 (§2.2 "Customer work in your session") · amends ADR-0061 (the
customer-driven mark), ADR-0057 (a customer session uses the side-lane machinery), ADR-0012 (no standing write
approval for customer work; now also enforced by the CLI) and ADR-0020 (auto-memory is off for every customer
session, not only tainted ones). Every firewall rule in `CLAUDE.md` stays. Spec:
`docs/superpowers/specs/2026-11-06-customer-brief-fence.md`. Plan:
`docs/superpowers/plans/2026-11-06-customer-brief-fence.md`.

Numbering: the world-class plan reserved 0093 for its W7.1 trailers ADR; W7.1 takes the next free number at its
design step.

## Context

A customer brief is any brief that customer activity started: the ingress company run and every dispatch it makes.
The rules in `CLAUDE.md` say customer-tainted input never reaches Claude with tools, and customer work never gets
the operator's approvals. Today a customer brief can still end up inside the operator's own sessions, in both
directions (facts and lines: spec §1):

1. The ingress run resumes the operator's company session, saves its own session id as the company's, and sets the
   company's status, even while the operator's company is live.
2. A customer dispatch to a project with a live operator session is pushed into that session, which keeps the
   operator's governor (standing write approval, trust) and every operator tool. The customer-driven mark does not
   change a running session's tools, and it stays on the operator's session for good.
3. With an idle session, the customer dispatch reuses it and resumes its conversation.
4. The customer run is recorded under the dispatch chat, so the operator's next dispatch to that project resumes
   the customer-driven conversation.
5. Its result goes to the dispatcher inbox and from there into the operator's company session.
6. Only tainted briefs turn auto-memory off; an untainted customer run loads the operator's own `MEMORY.md`, and the
   ingress result goes back to the gateway.
7. Customer work cannot wait (no queue on the ingress path). If it were queued, the release would use the
   operator's launcher.

## Decision

1. **A customer session.** Every customer brief runs in a session of its own: fresh (it resumes and forks nothing),
   single-brief (it ends with its brief and is removed), recorded under the customer chat, and marked
   customer-driven from birth. No other session ever resumes, forks or joins it.
2. **One fence for every customer session.** Trust never auto-approves; every escalation is denied; the operator's
   standing write approval is off; no operator-only tool or dependency reaches it (one strip point,
   `ingressToolDeps`); Claude Code auto-memory is off; the CLI's own `blockWritesOutsideWorkingDirectories` is on
   when the SDK honours it; instruction files are denied (ADR-0094, when built).
3. **The company hop.** The ingress run gets its own customer session on the company folder, with the read-only
   lane rules. It never resumes, saves into or changes the status of the operator's company session.
4. **The project hop.** A customer dispatch never enters, resumes or reuses a project's main session. It always runs
   as a customer session beside the main lane, with the rules of its kind (ADR-0057): `read-only` (the default),
   `ops` or `test` in the project folder (refused for customers until the sandbox is proven, item 9); `code` in its own temporary worktree on a `customer/<key>` branch. It is
   refused, never moved to the main lane, when it cannot be fenced: Codex for any kind but `read-only`; `code` in a
   folder that is not a git repository; customer sessions turned off.
5. **It waits when it cannot start now.** A hold or a full customer slot makes it wait as a customer todo
   (`created_by = 'customer'`, no migration). Only the customer launcher can start one; the queue checks the row's
   origin at its one launch point.
6. **Results stay out of operator sessions.** Lines and results go to the operator's notice stream only, never to
   the dispatcher inbox or into a session.
7. **A customer branch waits for the operator's check.** A `code` customer session that ends with commits leaves its
   todo waiting for the operator's check. Accept queues the merge as the operator's own todo, with a neutral brief.
   Reject fails the todo and keeps the branch, unmerged.
8. **Never the other way.** An operator message, a focus, `project_message`, a reply route or a decision answer
   never goes into a customer session.
9. **The OS sandbox (security review, 2026-11-07).** The CLI write block covers file tools only; a shell command
   writes anywhere. So every customer session that runs tools (the company hop and every project session) runs its
   shell in the Agent SDK's OS sandbox: `sandbox: { enabled, failIfUnavailable, allowUnsandboxedCommands: false,
   filesystem: { allowWrite, denyRead: [home], allowRead }, network: { allowedDomains: [] } }`
   (`customerSandbox()`). It writes only its worktree (plus the git directories its own branch needs: its
   per-worktree git dir, the object store, the loose-ref and reflog folders of the `customer/` prefix) or a per-session
   scratch dir, and reads not the home directory except its own folder. It is refused, never run unsandboxed, when
   bubblewrap and socat are missing (`customer_fence`, and the CLI's own `failIfUnavailable`). Until the sandbox is
   proven on a host, a customer may use only the kinds `read-only` and `code`: `ops` and `test` are refused.
   Beyond the shell: the CLI blocks reads outside the working folder too (`blockReadsOutsideWorkingDirectories`);
   the company hop runs in a fresh empty folder per brief; Neo's own repo, the company folder and anything inside or
   above them are never a customer target; a customer's git is an allowlist inside its own worktree (no fetch, pull,
   worktree, config, update-ref, push, `-c`, or another repository); the company hop holds the `dispatch` tool only,
   over a submit-only queue handle; a customer run gets no memory, no `send_file` and ignores the `thread`
   argument; customer todos stay out of the task history and the superseded-todo close; a Codex company hop is refused.
10. **One seam.** `src/engine/customer-session.ts` decides where a customer brief runs (start, wait, refuse); dispatch
   and the todo queue call it first. The registry, the worktree, the lane rules and the acceptance flow are reused.

## Considered options

- **Mark and continue** (today). Rejected: a mark cannot change a running session's tools; the conversation stays
  mixed.
- **Wait until the operator's session closes.** Rejected: an idle session stays open for up to a day, and the resume
  lookups would still hand the conversation over.
- **Refuse while an operator session is open.** Rejected: customer work would be lost at random.
- **Run code work in the main folder beside the operator's session.** Rejected: two writers in one working tree, and
  customer commits on the operator's branch. Kinds that never write project files may share the folder.
- **Rely on the lane rules for shell writes** (security review). Rejected: `lanes.ts` lets `ops`, `test` and `code`
  write any path outside the project folder, and `read-only` misses interpreter one-liners
  (`python3 -c "open(...,'w')"`). A command-string reader cannot see what a program does; the OS can.
- **A separate OS user for customer sessions.** Declined by the operator (decision 2) for all workers.
- **Swap the governor of the operator's session during the customer brief.** Rejected: the SDK fixes the governor
  when a query starts, and the conversation would still be shared.
- **A separate customer queue table.** Rejected: one table per thing; `created_by` takes the value `customer`.
- **A new ledger column (migration v21).** Rejected: `created_by` already says who made a todo.
- **Move the project hop to Gemini now (Phase 3b).** Not now: the operator deferred it.

## Consequences

- Customer work never sees the operator's conversation, memory, approvals or tools; the operator's sessions see
  customer-driven text only as notice lines.
- A customer code change reaches the operator's branch only after the operator accepts it.
- The default kind is `read-only`; the ingress run must ask for `code`. With Codex, customer work is read-only.
- Customer sessions have their own slot limit and never take the operator's side-lane slots.
- A rollback with waiting customer todos must cancel them first.
- **On a host without bubblewrap and socat, every customer session that runs tools is refused** (probe:
  `spike/customer-sandbox-probe.ts`; the CLI answers "Sandbox required but unavailable"). Install both to enable
  customer work. The positive confinement (a write outside the worktree fails) is proven only once a host has them.
- No ledger migration. Built after todo #1194 lands. Not live until the operator's reload (ADR-0054).
