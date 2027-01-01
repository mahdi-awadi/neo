# Workspace and departments: phased plan

**Status: proposed on 2027-01-01. The operator has not accepted the order yet. Nothing here is started except phase 0.**

Sources, both in the untracked `agent/inbox/` folder: `neo-workspace-architecture-addendum.md` and
`neo-workspace-demo-v2.html`. This plan extends the Workspace that exists ([workspace.md](workspace.md)). It is not a
rebuild. Each phase gets its own short, detailed plan when it starts, and is tested before the next one begins.

## What was checked on 2027-01-01

- The plan-approval repairs (`cd7b99e9`, `072e705a`, `db54f3eb`, `6a0e0b49`), the scroll fix (#17) and the single wait
  (#19) are on local `dev`. They are not live: the running build is `3322575`.
- Workspace can store tasks with an owner, deadline, dependencies and acceptance criteria (ADR-0176). No project has a
  saved roadmap, so projects show as "Unplanned".
- 371 attention items are open in 24 projects. 155 plans are marked "executing" although no task is running, and 77 of
  them have not changed for 30 days. These records need sorting before a screen shows them as work.
- The ledger holds about 1 million messages and 3,914 threads. Threads have no "read" marker.
- The GitHub reader lists only open issues that are assigned to the operator or carry the Neo label, with a row limit.
- `src/engine/pipeline.ts` still prepares the Claude limit warning before it knows which provider is selected.
- The addendum contains two orders. This plan uses the later one ("Decisions from the second discussion"): control,
  then QA, then screens.

## Phases

| # | Phase | Result | Done when | Needs |
|---|---|---|---|---|
| 0 | Close open work | #18 and #20 finished, finished work live, ledger in the daily backup | Full tests pass and a test restore works | Operator approval to merge and reload |
| 1 | Control | The manager plans and delegates; project workers write code. Urgent corrections reach Codex safely. The limit warning follows the selected provider | Tested with Claude and Codex, including a restart | 0 |
| 2 | QA tool test | agent-browser, Playwright CLI and today's Playwright MCP compared on one synthetic app with planted bugs | One is chosen on bugs found, false passes, tokens, time and memory | 0, 1 |
| 3 | Product QA | A map of features, roles and journeys per project, with proof for each result and draft bug reports | Planted bugs are caught, and untested never counts as passed | 2 |
| 4 | Commitments | Each accepted request has an owner, next action and proof. All GitHub issues are visible. Blockers come with options | A project with more than 50 issues syncs correctly, and nothing starts by itself | 0, 1 |
| 5 | Workspace screens | Today, Workboard, Conversations and Briefings first; then Calendar and Reports | Works in Arabic and English, on phone and desktop, with real data | 3, 4 |
| 6 | Operations view | Health, backups, errors and releases in one read-only place | Old or missing data is clearly marked | 5 |

Later, not scheduled: design and video, several agents in one project (reuse ADR-0109), and the Graphify trial.

## Notes for each phase

**1 · Control.** A design exists and waits for approval: `superpowers/specs/2026-12-31-company-control.md` and its plan
(todo #2380). Check it against the current code first. Part of it is in a git stash with ledger migration 41; do not
apply or drop that stash without a review. The limit warning is a small separate fix.

**2 · QA tool test.** Use the same model, budget and browser conditions for each tool. Use synthetic projects only, and
no E-ticket pilot. Run it under the heavy-check lock of #20.

**3 · Product QA.** Extend `tester.ts` and the verification hub. The addendum lists these gaps, to confirm at the start:
the tester is off by default, Codex needs a tester pinned to Claude, sealed workspaces are excluded, and evidence is
checked for existence but not for its content. No real bookings, payments or messages.

**4 · Commitments.** Extend the existing portfolio task and link it to requests, runs and evidence. Do not add a second
tracker. Old plans become suggestions that the operator accepts or dismisses. A question does not become a commitment
by itself. GitHub stays read-only (ADR-0097) unless the operator approves a specific change. A failed read never
deletes local records.

**5 · Screens.** Extend `apps/web` and use the demo's layout. The demo is only in English, so Arabic, right-to-left
layout and left-to-right numbers are new work. Briefings opens with three parts: what changed, what needs you, and what
Neo recommends. History, counts and project breakdowns stay one tap away. Conversations needs a filter and a "read"
marker.

**6 · Operations.** Use the existing read-only diagnostics (ADR-0087) and deploy tools (ADR-0095). Show a wait for Mahd's
own approval page separately from a wait for a Neo approval. Neo never approves a Mahd production action.

## Rules for all phases

- Each merge, reload, push, publication or deployment needs fresh operator approval.
- Report work as "on dev, not live" until the running build contains it (ADR-0054).
- Claim no saving in time or tokens before it is measured.

## Open decision

Does the operator accept this order, with QA (phases 2 and 3) before the new screens (phase 5)?
