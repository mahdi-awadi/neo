# Done is assigned by the engine, for one revision, under a frozen policy

**Status:** accepted (2026-11-06; the operator approved the W1 spec, todo #1181). World-class plan W1. Built on `dev` at `7c8d393` (T1-T24; T25 docs on top), **not live**: it needs the engine restart, and every part is off by default (ADR-0054).
Spec: `docs/superpowers/specs/2026-11-06-wcca-w1-verified-done.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w1.md`.
Related: ADR-0007 (settled runs), ADR-0024 (security kit), ADR-0027 (todo retries), ADR-0036 (plan gate),
ADR-0037 (commit finish), ADR-0050 (consult runs), ADR-0057 (side lanes), ADR-0072 (order sizes), ADR-0083 (lead
and implementer), ADR-0084 (bounded commands; separate worker user declined).

## Context

Today a dispatch run that ends without an error makes its todo `done`. The worker's own report decides, and
nothing checks that the tests it names were run, pass, or still exist. A worker can also change the test
config or a `package.json` script and so change what "passing" means during the same run.

## Decision

1. **A claim, not prose.** A worker states how its run ended with one `report` tool call: one status (`ready`,
   `blocked`, `failed`, `dropped`, `no_change_needed`, `handback`) plus a capped summary, what it ran and changed,
   and its risks. The engine validates the call and never reads a status from text.
2. **The engine assigns the verdict.** A claim that is not a success is final: the engine never upgrades it. A
   success claim gets what the engine's own verification found. No claim is `unreported`. The table is one pure
   function (`assignVerdict`).
3. **One revision.** A verification runs the checks in a clean, detached git worktree at the run's final commit,
   through `runCommand` (ADR-0084), and binds its evidence to the head and base commits, the policy hash and the
   check environment's id. HEAD moving after the verification makes the verdict `stale`.
4. **A frozen, accepted policy.** `.neo/checks.json` is read at a commit, never from the working tree; script
   aliases become the commands they run; the contents of the test-runner config files are part of the policy. A
   policy takes effect only after the operator accepts it with a tap. Each order freezes the accepted policy at
   its start, and the verification writes the frozen config files into its worktree, so a change made during a
   run never changes that run's checks. The change is a lint finding and an attention item.
5. **Evidence by work kind.** A verification profile maps the work kind to the evidence it needs (checks, review,
   UI captures, migration and contract checks, a held-out suite, acceptance checks). It takes the union with the
   kinds the diff implies, so a wrong kind only adds evidence.
6. **Modes, default off.** `off` (today), `observe` (record claims, verify after the run, change nothing) and
   `enforce` (the verdict decides the todo), set globally and per project. A run reads its mode once, at the start.
7. **Follow-ups like the commit finish.** In enforce mode a run that settles without a claim gets one follow-up
   (the report finish), and a failing verification is sent back into the same session up to `checkRetries`
   times. An optional Claude `Stop` hook keeps the turn going while the verification fails; the settle
   verification is always the authority.
8. **A fresh-context reviewer.** For standard and big code changes, and for every `no_change_needed` claim, a
   read-only run on its own worker path (`review`, default the pinned model) reads the diff, the evidence, the
   lint findings and the security kit's findings, and answers only through a `review` tool call. It never sees
   the worker's transcript.
9. **Acceptance items on the todo.** `required-auto` items run in the verification; `required-human` items wait
   for the operator's tap in a new todo status, `awaiting-acceptance`; `info` never blocks. An acceptance check
   must use the accepted policy's programs and be a command the governor allows.
10. **Held-out suites, tool-level.** A suite lives outside the project, runs at base plus the change's non-test
    part, and is reported to the worker only as a count. The governor denies worker tools its folder. Workers run
    as the engine's user (ADR-0084 D3), so this is tool-level only: code that reads the folder directly is not
    caught. The suite measures generality and must hold no secret.
11. **Durable data.** Ledger v19: start facts on `orders`, end facts (claim, verdict, head, tokens) on `outcomes`,
    one row per verification in `verifications`, policies in `verify_policies`, work kind and acceptance on
    `project_todos`. `events` keep the small audit trail. Tokens per verified-solved task come from these rows.
12. **Firewall.** The verify hub is an operator-surface dependency. Ingress strips it, so customer-driven work
    gets no `report` tool, no verification and no acceptance items.

## The plan's wording, re-mapped to the code

- `dispatch_end` is an `events` row, and events are pruned, so the "dispatch_end columns" live on `orders`,
  `outcomes` and the new tables.
- `kind` is already the side-lane kind, so the new argument and term are **work kind** (`workKind`).
- `types.ts`, plan Execute, the context policy and the history firewall each have a `Verdict` type, so the code
  type is `OrderVerdict`.
- `checks.ts` is `verify-policy.ts` ("checks" also means CI checks).
- The preambles have 41–64 characters of headroom, so the `report` rules are a per-order section after the brief,
  only when verification is on. The ceiling tests do not change.
- The recovery note amends `retryBrief` (ADR-0027) instead of adding a second text.
- The reviewer uses a new `review` worker path, not the loop judge's profile (which may be set to a cheaper model).
- `awaiting-operator` is a session state, so the todo status is `awaiting-acceptance`.
- The held-out fence is a governor rule, because the separate worker user was declined.

## Rejected

- **Parse the worker's last paragraph** for a status. Prose is not a contract, and a confident wrong report reads
  like a right one.
- **Deny edits to test files.** Test-first work changes tests all the time. The diff lint flags deleted
  assertions, `.only`/`.skip` and policy changes instead, and never denies.
- **A second-vendor reviewer.** No measured gain over a fresh session on the same model; it would add a provider,
  keys and a customer-firewall surface.
- **Cost in dollars.** Neo runs on a subscription; the measure is tokens and window share (plan revision 2).
- **Verdicts in `events` only.** Events are pruned at 50,000 rows; a verdict must outlive them (W5 deploys read it).
- **Run the checks in the run's own folder.** Uncommitted files and a live worker make the result belong to no
  revision.
- **Freeze only a hash.** The worker's changed test config would still run in the verification; the frozen
  contents must be written back.
- **Accept the first policy automatically.** A worker could then write the policy that judges it.
- **A separate worker user or the SDK sandbox for the held-out suite.** Declined by the operator (ADR-0084 D3/D4).
- **A second table for acceptance.** Acceptance rides on `project_todos` (plan global constraint).
