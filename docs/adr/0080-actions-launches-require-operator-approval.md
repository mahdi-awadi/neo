# Explicit Actions launches share the push approval boundary

Status: accepted, built locally; requires the running build to be updated.

## Evidence

On 2026-11-03, the operator reported 1,868 of 2,000 included Actions minutes used.
The latest 100 eTicket-v3 runs span 2026-11-02 08:57 through 2026-11-03 06:19 UTC:
32 CI Pipeline, 33 Migration Tests, 21 deployment, 7 quality reports, 6 diagnostics and
1 Claude Code run. Events: 49 push, 23 pull_request, 16 workflow_run, 11 manual and
1 issue_comment. These are run counts, not billed minutes or proof all were unnecessary.

The migration workflow runs on every main/dev push and PR without path filtering or
concurrency cancellation. For example, run 41575080048 took about eight minutes for CD
script tests and two minutes for Postgres checks on GitHub-hosted Ubuntu runners.
CI run 41575080040 on that push also allocated three short hosted jobs. A push therefore
has a real cost even when expensive image builds are skipped. Waselni's checked-in
workflows use self-hosted runners; Neo's own repository is public. Those distinctions
matter when attributing the private-repository hosted-runner allowance.

Exact billing attribution was unavailable: the authenticated token lacks the billing
API's user scope. No new scopes were requested. GitNexus query/context tools were not
available in this session; source and GitHub API evidence were inspected directly.

## Decision

Extend ADR-0069's operator-only boundary to explicit `gh workflow run`, `gh run rerun`,
and mutating `gh api` calls to repository dispatch, workflow dispatch and job/run rerun
endpoints. Use the existing shell reader and fenced escalation: trusted projects cannot
auto-approve it; autonomous runs deny it. Listing, watching, reading logs and cancelling
runs remain allowed. Explicit GET/HEAD/OPTIONS requests remain reads; gh's implicit POST
when fields/input are supplied is recognized.

The shared delivery guidance tells all worker sizes, loops, planners and consults to
verify locally before the final push, inspect existing results for the same commit,
reuse successful checks and rerun failed jobs only after addressing the cause. This
keeps the existing single-push rule and independent CI/security/release requirements.
The brief size budgets increase by 300 characters for this guidance; the outdated
project-fence ceiling is aligned with the current shared brief budget.

## Follow-up in owning projects

The largest evidenced opportunity is eTicket: add dependency-complete change detection
for migration/CD tests, cancel superseded test runs, and avoid duplicate push/PR tests
where their required coverage and merge-ref semantics permit it. Do not skip migration
checks solely because no SQL file changed: service SQL, status contracts, proto,
release scripts and their dependencies are also inputs. Keep a successful aggregate
required check and independent main/release gates. Use trusted self-hosted capacity only
with the project's isolation policy; do not run untrusted PR code on a privileged host.
These project workflow edits were not made as part of the Neo engine change.

## Limits

This is defense in depth for Claude Bash calls, not a network firewall. Script wrappers,
other HTTP clients, git aliases, remote API mutations and foreign MCP tools are outside
this specific parser. Codex shell calls do not pass through the Claude governor; its
sandbox/approval policy remains its enforcement boundary, with the shared guidance in
its briefs. This change cannot guarantee a monthly Actions budget or attribute usage.
