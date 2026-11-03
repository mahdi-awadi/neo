# Fresh publication approval — specification

## Authority and scope

The operator's 2026-11-03 policy immediately revokes all prior standing publication/CI-CD/deploy
permissions in this conversation, everywhere, explicitly including eticket-v3. Implement locally;
local edits/tests/commits are allowed. Do not push this change, trigger/retry workflows, publish
images/artifacts, deploy, restart Neo or mutate remote CI configuration.

## Interface

Reuse the standing-rules module: one `PUBLICATION_REVOCATION_RULE` in every quick/standard/big
dispatch, loop, planner and consult brief. The existing optional-protection rule remains intact.
Extend `github-actions-policy.ts` with `publicationAction(command, folder)`, returning an action
kind or undefined, reusing the shared shell reader and existing Actions classifier. `decide`
returns a fenced escalation for recognized publication, never a trust-auto-approved escalation.
No approval registry, new dependency, secret, UI or runtime migration.

## Acceptance criteria

- Fresh explicit operator approval is needed for a specific publication/CI-CD action and its
  downstream effects: Git push (including tags/subtree), Git merge/pull (including local merges),
  remote PR merge, workflow launch/retry,
  release/package/image/artifact publication, deployment and remote CI/release configuration writes.
- Old blanket approvals, #1113, WIP/branch-cleanup/policy-publication permissions and automatic
  main-release workflows are not authority. A push must not be used to trigger CI without approval.
- Local commits, fetch, local tests/builds and read-only status/log checks are preserved.
  Shell quoting/nesting/env/absolute binaries do not defeat recognized-action fencing.
- Optional GitHub protection and required independent security/release safeguards are unchanged.
- Update tracked authoritative instructions, local ignored company instructions and reusable release
  recipes; explicitly supersede stale authorizations, preserve historical evidence.
- Immediately relay revocation via supported project tools, distinguish delivery from acknowledgement,
  ask owners/company to notify other live workers and safely stop pending publication. Do not
  abruptly interrupt a database migration. Query workflow status read-only where accessible.
- Report exact known running state, acknowledgement/owner-edit evidence and inaccessible sources;
  do not claim a runtime/global stop from source edits or delivered notes alone.

## Limits and edge cases

The shell reader is not a network firewall and cannot classify arbitrary scripts/clients. Codex
does not use Claude's governor; this task does not silently revoke its configured Docker access or
claim command-level enforcement there. Source changes are not live without operator-authorized
application. Existing pending approvals cannot be revoked by editing source. If a running workflow
is found, request the necessary next action rather than quietly allowing or killing a migration.
