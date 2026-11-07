# Publication and deployment policy

Operator policy, updated 2026-11-03; [ADR-0081](adr/0081-fresh-approval-for-publication-and-ci.md)
and [ADR-0079](adr/0079-github-protection-is-optional-hardening.md).
Applies to Neo and all operator-owned projects, including private repositories.

## Fresh permission before publication or CI/CD

Effective immediately: "dont ci/cd or publish anything without my permission everywhere including
eticket-v3". Require fresh explicit operator approval for the specific action, target/ref/environment
and downstream effects before Git push or merge (including local merges and `git pull`), workflow launch/retry, image/artifact/store
publication, deployment or CI/CD execution. An approval may cover an explicitly described compound
action and its automatic workflow effects; do not infer those effects from an old blanket permission.

ALL prior standing publication/deploy authorizations in this conversation are superseded: Mirshad
**#1113**, WIP publication, branch consolidation/merge/push cleanup, production-launch permissions
and permission to publish earlier policy edits. Old plans, grant proposals, project trust, green
checks, installed workflows and automatic main-release automation are not fresh authority. Do not
push merely to trigger that automation. Do not mutate remote CI settings to implement this policy.

Local edits, tests, builds and commits remain allowed unless separately restricted. Under the urgent
#1142 hold, merges and pulls also wait for fresh permission; fetch alone is not a merge.
Preparing locally is not publishing. This policy task itself must remain local: no push, workflow
trigger/retry, image/artifact publication, deployment, daemon restart or remote CI configuration write.

Relay to live workers using supported tools; safely stop identifiable pending publication commands
where permitted. Never abruptly interrupt an in-flight database migration. Report already-running
workflows and ask the operator for the necessary next action rather than silently continuing.
Preserve local work, independent release safeguards and existing configured protections.

## GitHub writes are publication actions (ADR-0097)

A command that changes a PR, an issue, a label or a comment on GitHub (create, ready, reopen, close, comment, review,
edit) can start workflows, so it is a publication action and needs the same fresh operator approval. Neo reads PR
state, checks and review text for linked PRs and writes nothing back. A PR round may push only its own PR branch to
its own remote, without force, and that push asks the operator first.

## Enforcement and coordination limits

The existing Claude shell governor fences recognizable publication commands so project trust cannot
auto-approve them. This is defense in depth, not a network firewall: arbitrary scripts/clients and
Codex shell calls do not pass through that classifier. No configured Docker/local-test capability
is removed by this task, and no active process/pending approval is retroactively revoked by editing
source. Generated brief/governor changes require operator-authorized application to the running build.
Do not claim a daemon restart, global runtime stop or worker acknowledgement from a source commit.

Urgent revocation requests were delivered through project tools: company **#788**, eticket-v3 **#789**,
prod-ops **#790**, mirshad **#791**, waselni **#792**. Mirshad acknowledged in **#795** at 08:18 UTC,
reporting local-only work and no abrupt database interruption. Its later receipt names local commit
`ce65f18368341d1de7edb3b0b7ea41549c7a30a6` and two cancelled CI runs. Independent API checks confirm
`41600893539` cancelled. A subsequent snapshot showed `41601103213` attempt 2 queued, but the
urgent follow-up now independently confirms it **completed/cancelled**, updated 2026-11-03T08:52:33Z,
with all nine jobs completed and none active. The previous queued-run decision #e0072ab9 is obsolete;
do not reinterpret an answer to it as permission for a new retry. No workflow was cancelled by Neo.
The follow-up found zero in-progress/queued runs in Neo, eticket-v3, Mirshad and waselni at that
snapshot. Company controls are currently absent from this tool registry; broader state is unverified.
Old open publication requests #714/#717/#718 were withdrawn; #719/#720 were already fixed and
their historical permissions remain superseded. Delivery to other owners is not an execution
acknowledgement. This project's tool registry lacks company `sessions`, `project_message`
and `tool_control`; use the owning company context, never forge an admin session or edit live ledgers.

## Optional GitHub hardening

Native GitHub branch protection, repository rulesets and paid-plan protection features are optional
hardening, **never prerequisites to publication or deployment**. Their absence, an unavailable
feature/API, or a paid-upgrade requirement must not by itself block an otherwise authorized release.
Do not buy an upgrade, demand another approval, or invent a replacement approval gate solely for
this reason. Preserve and obey protections already configured; do not disable them or bypass hooks.

## Independent delivery safeguards

Use the project's existing checks and release workflow, independent of GitHub feature availability:

- Required CI, tests, typecheck and security gates still apply. A new high/critical security finding
  blocks; no hook bypass or baseline edits to make it disappear.
- Credentials remain least-privilege and scoped to the authorized project/environment; never expose
  secret values or replace scoped access with ambient credentials.
- Verify the published source commit and deployed image identity, including the existing pinned
  digest/provenance checks. Do not deploy an unidentified or substituted artifact.
- Preserve safe backups and migration checks, release concurrency controls, health/smoke checks
  and a usable rollback path.

This policy supplies no deployment authority. Existing task authorization, environment separation
and release ownership remain in force. It removes one invalid prerequisite, not unrelated controls.
Missing CI/security/backup/health evidence remains a real issue; missing native protection alone does not.

## Briefs, advice and historical decisions

`src/engine/standing-rules.ts` is the shared generated statement for quick, standard and big
dispatches, loops, planner instructions and consult advice. Its presence in source affects new
worker briefs only after the operator applies the running build; this task does not restart Neo.
The company workspace's local `agent/CLAUDE.md` mirrors the policy but is machine-local, not a
tracked source file. User-level rules outside this repository require their owning context to edit.

Historical research/vendor quotations recommending protection are evidence about those products,
not Neo release gates. In particular, the research notes `reliability_practices.md`,
`operator_experience.md`, `multi_project_orchestration.md` and
`multi_server_and_cross_project.md` under `docs/research/research_notes/Neo world class coding agent/`
must be read subject to this policy; paid feature availability there does not imply an upgrade gate.

Mirshad's former publication authorization **#1113 is superseded** by the 2026-11-03 revocation.
Missing native/paid GitHub protection remains an invalid readiness gate, but removing that gate
does not restore publication permission. Owning-project records must reflect both facts. Do not
abruptly interrupt a migration or dismiss unrelated release blockers.

## Cross-project application

Project-owned instructions and enforcement must be edited and committed locally by project-scoped
workers in prod-ops, mirshad, waselni and eticket-v3; no push without fresh operator approval.
A sent project note is not execution or verification. Report each owner's files and local commit;
mark inaccessible authoritative sources
and unavailable dispatch routes explicitly instead of claiming all projects have been updated.
