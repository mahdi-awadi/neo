# A deploy is a migration-aware state machine that only an operator tap advances

**Status:** accepted (2026-11-08: the operator approved the W5 spec and plan). Built on dev, not live (commits bd4576b
to ca05ae7; todo #1181). Going live is the operator's reload (ADR-0054).
Spec: `docs/superpowers/specs/2026-11-06-wcca-w5-hosts.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w5.md`.
Related: ADR-0018 (polling), ADR-0034/0036/0071 (cards; an approval is released only by its card), ADR-0054 (done means
live), ADR-0079 (GitHub protection optional), ADR-0081 (fresh approval per publication action), ADR-0084 (bounded
commands), ADR-0085 (verification), ADR-0086 (incidents), ADR-0095 (how hosts are reached).

## Context

A server changes today through each project's own pipeline or by hand over SSH. Nothing ties a running image to a
verified revision, migrations run inside project scripts, rollback is improvised, and an approval is a chat line.
ADR-0081 requires fresh operator approval for each publication action and its downstream effects. ADR-0054 needs a
deploy fact the engine can trust before a fix counts as live.

## Decision

1. **One row per attempt, one state machine:** `checking → proposed → approved → deploying → verifying → live`, or
   `rolled_back`, `failed`, `rollback_failed`, `needs_operator`; or `rejected`, `expired`, `superseded`, `cancelled`.
   Each move is one compare-and-set in the ledger and one event. Only `owner: neo` targets have deploys.
2. **Only the operator's tap approves:** the admin, on the current manifest hash, while the row is `proposed`. No tool,
   typed reply or command approves. The card states the action and its automatic effects (services restarted,
   migrations run, the backup, the health windows, the rollback rule), so one tap is the fresh approval ADR-0081 asks
   for. A deploy must start within 30 minutes of the tap (configurable) or it expires.
3. **Evidence at the exact commit:** a passing verification under the accepted policy, from an order or from a revision
   check the engine runs (W1's verification with no claim and no reviewer), because release commits are often merge
   commits no order verified.
4. **Identity before the card:** each service's tag is resolved to a digest from the registry (read-only) and its
   revision label is checked against the commit; the manifest pins `repo@digest`; the host pulls by digest and confirms
   it. A mismatched label never deploys, break-glass included.
5. **Migration-aware:** the migration files between the live commit and the new one; compatibility `none`, `backward`,
   `forward_only` or `unknown`, from the verified claims of the orders that touched them; `unknown` counts as
   forward-only. Any migration needs a backup that names its restore point first. The engine never restores a database
   and never interrupts a migration.
6. **Steps as host jobs** (preflight, pull, backup, migrate, up), each op id written before its call.
7. **Two health windows** (5 minutes, a sample every 30 seconds): a severe breach (down, failing checks in a row, a
   restart, a wrong image, no samples) acts at once; a soft breach (an error rate above twice the baseline with enough
   requests) acts only when both windows show it.
8. **Rollback:** the previous digests, automatically only for `none`/`backward`. `forward_only`/`unknown` →
   `needs_operator`, which holds the target until the operator acts (roll back the app as break-glass, keep, or handled).
   `rollback_failed` is an alert.
9. **Release concurrency:** one active deploy per project and environment (a partial unique index), one open proposal
   per target (a newer one supersedes it), one host job per project per host (a lock), the start-by deadline.
10. **Crash safety:** write-ahead op ids; the host keeps job records by op id; boot reconcile reads the host before it
    acts; nothing runs twice.
11. **Break-glass** may skip missing evidence, the branch rule, the host-drift refusal and the forward-only rule for a
    manual rollback; never identity, the backup before a migration, concurrency, the start-by deadline or the two-step
    tap. It is recorded as an alert.
12. **Deploy freeze:** the operator's stop; running host jobs finish.
13. **Facts:** `live` writes the live belief and one `deploy_seen` with its environment; W2's incidents and
    `what_changed` read the environment; this is ADR-0054's "live" for a deploy.
14. **Scope:** building and pushing images stays with each project's CI (its push needs the operator's fresh OK);
    `owner: external` targets are only observed.

## Rejected

- **Auto-deploy on a green build:** ADR-0081 forbids it; the plan rejects agent-enabled auto-deploy.
- **GitHub Environments approvals:** a paid plan for private repositories; ADR-0079.
- **Watchtower-style auto-pull:** no gate and no identity.
- **Deploy by tag:** a tag can move between the card and the pull.
- **Roll back by rebuilding:** slow and not identical.
- **Restore the database on a breach:** it loses every write since the backup.
- **One health window, or acting on one soft window:** noisy.
- **Several approved deploys queued per target:** the order becomes ambiguous.
- **Only an order's `ready` verdict as evidence:** merge commits have none.
- **One worker's migration word for a whole range:** each file needs a verified claim or counts as unknown.
- **Webhooks for health or rollout status:** Neo polls (ADR-0018).
- **A separate queue table:** the `deploys` table and its partial index are the queue.

## Consequences

- Every deploy is a card the operator reads and taps. The first `owner: neo` target needs a host config, a backup
  command when it has migrations, and images labelled with their commit.
- Backward-compatible claims are not sourced yet: `claimsFor` is empty, so any deploy with a migration file is `unknown`
  (forward-only, no automatic rollback of the database). This fails closed; a later step maps W1 claims to files.
- Projects keep their own pipelines until the operator moves a target to `owner: neo`.
- The `deploys` table gives the change failure rate, the time to live and the time to restore.
