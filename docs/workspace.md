# Operator workspace

The workspace adds a project view to the existing Neo console. It is off by default. From an installed checkout, install its locked dependencies once.

```sh
(cd apps/web && bun install --frozen-lockfile --ignore-scripts)
```

Set `NEO_WORKSPACE=1` on the console process and restart it with operator approval. Sign in as the operator and open **Workspace** or **مساحة العمل** at `/workspace`. The language button shares the console preference.

## Find the work

The overview opens on **Active**, then **Needs you**, **Queued** or **Recent projects** as work changes. Each counter counts projects. A project can be active while another task waits for a slot or an answer.

When nothing is running and only one or two projects need attention or have queued work, the overview can also show recently completed work in other projects. Tap a counter to focus on that group. Tap the same counter again to return to the automatic overview.

- **Active** shows current worker sessions, background tasks and runs recorded in the queue. An open session between turns is idle. **Quiet** means the worker is in a turn with no recent visible output. The last activity time includes internal worker signals. **Consulting** means an agent is waiting for another agent's answer.
- **Needs you** includes decisions, approvals, acceptance, failed checks and project alerts. Answer a supported decision here or open the project in Console for the original controls.
- **Review in Console** takes you to the project's current **Needs you** section for a decision with a separate form. Workspace shows the age of the decision. The question and choices stay in Console and opening the link submits nothing.
- **Queued** lists projects with pending work. Select one to see task numbers, categories and available wait reasons. A task waiting for a worker slot starts through the usual queue. Paused work stays paused. The preview includes at most five tasks and keeps a place for each outstanding status.
- Use **Projects** on a phone or the sidebar on a desktop to search by project or product. Press Enter on a unique result. Select a client to see its own revision and checks.

**New task** opens Console's existing form for a project in its repository list. Type while the picker checks the project. Sending stays disabled until it finishes. If the destination cannot be confirmed, choose a repository yourself. An existing draft keeps its destination. **Console** opens that project's dashboard. **History** fills in the project filter. Enter search terms to find results in that project. Returning to Workspace refreshes its activity.

**Recent runs** shows up to three recorded outcomes from the latest eight orders in that checkout. A finished run means the worker ended. Look at the verification beside the revision for its result. **Test results** lists any public checks tied to that revision.

The authenticated `GET /api/workspace?environment=dev` returns version 1. The default is `dev`. The environment selector scopes compatibility, deployment and service reports. Project checks, the queue and decisions remain project-wide. An invalid environment returns 400. The page, scripts, styles and read endpoint require an admin session and prohibit caching.

While visible, Workspace refreshes every 15 seconds. An open dialog, a pending action or a visible pairing code suspends automatic reads. A network failure during automatic refresh marks the snapshot as stale and disables actions. Losing authorization, receiving the wrong environment or failing a manual refresh clears the view. Refresh retries the requested environment. Manual refresh and environment changes disable actions while pending. Ordinary option answers use the existing CSRF-protected `/api/card-action`. A competing answer refreshes the view and displays a stale notice. See [the activity design](adr/0165-workspace-activity.md).

Phone pairing is separate. Set `NEO_COMPANION=1` to expose **Pair phone** for the selected project. Set `NEO_COMPANION_READ_ONLY=1` to prevent phone answers. Select the one-time code and copy it privately. It disappears on expiry, project change or hiding the tab. A code requested before hiding the tab stays hidden even if it arrives after you return. **Revoke all phones** invalidates outstanding grants and codes. Revoke before disabling the feature.

## Manage the portfolio

**Portfolio** ranks the accessible checkouts and shows the next action, its owner role and any deadline at risk. Open a project to see its lifecycle, milestones, release targets, epics, tasks and dependencies. A checkout can appear as **Unplanned** before it runs work. Coverage is marked partial when Workspace has to omit projects. Service health comes from the existing project view.

Use Development to edit a roadmap or review a ready task for delegation. Dates are UTC calendar days. A task inherits its milestone's deadline when that date is earlier, and work becomes overdue after the end of that day. Dependencies are within one project. Use the existing compatibility and client views for cross-project impacts.

Every task has an accountable owner, code work profile and one or more acceptance criteria. Delegation puts an operator-authorized background task in the project's ordinary main queue. Its criteria become required human checks. Queue holds, budgets and plan or tool approvals use Console. A linked task's contract is frozen. If another tab changes the roadmap, refresh before submitting the intended edit again. After any uncertain submission, refresh to check for the linked todo before acting.

Verified work uses an accepted project policy with checks, verification in enforce mode, passing evidence tied to the linked order and revision, and recorded acceptance passes. An older unchecked run, a no-change outcome without recorded acceptance, or an approved plan without matching task criteria stays unverified. Plans brought in by an engine workflow keep their Console cards. A changed plan version needs the existing operator review before its link can be updated. Release targets are scheduling metadata.

Workspace shows daily and weekly previews over dated task evidence and current blockers. The existing `attention.digestAt` heartbeat saves local report cuts, with the weekly cut on `brief.weeklyDay` in server time. Local follow-up tracks actionable state changes once per attempt and resolves them on recovery. Set `NEO_WORKSPACE_PORTFOLIO_DIGEST=1` on the console process only to include the sections in the existing attention digest. The opt-in is off by default. A failed post or missing sink leaves the saved local reports available. See [the portfolio ADR](adr/0176-workspace-portfolio.md).

## Read the evidence

- The project list has the existing console limit. Ambiguous folder names are omitted so checkouts cannot share grants, decisions or service evidence.
- Checks require the exact project, folder, latest unique Neo order and revision. The page displays up to 40 public checks, failures first. A missing result stays unknown. Command lines, private checks, excerpts and customer orders are excluded.
- The accepted catalogue supplies products and API consumers. Compatibility requires both recorded revisions in the selected environment. A changeset shows up to five recent legs per project, each with its own verification reference when matched.
- A deployment requires a matching manifest hash and target. Image pinning and the passing verification under its recorded policy are separate facts. Historical status does not confirm current host health. The workspace cannot deploy, approve a promotion or roll back a release.
- Service reports are locally stored observations filtered by operator installation, project and environment. Check the displayed revision and observation time. A mapped revision was associated by the operator. The page makes no provider request.

## Optional operator policy

`NEO_WORKSPACE_CONFIG` accepts an absolute path to a trusted JSON file outside worker control. Use a private directory and mode 0600. The regular file must belong to the process user, be at most 128 KiB, have no group or other write access and have no final symlink. The policy loads at startup independently of the UI flag. An invalid explicit policy stops initialization. Restart after edits.

### Reviewed products

In the policy, `products` is an array of objects containing `product` and an optional `reviewed` digest. Each product names its accepted system and lists every repository in it. Each repository declares its project, an API-to-version dependencies map, descriptive test command arguments, exclusively owned resources and separate identity and data names for each of `dev`, `staging` and `prod`. See [the four-repository example](../tests/helpers/shop-rehearsal.ts) and [the policy schema](../src/engine/workspace-goals.ts). The workspace never executes these commands.

Review the catalogue, registry targets, host identities and policy together. The [product helpers](../src/engine/workspace-product.ts) expose `mapped(registry, product)` for validation and `productReview(registry, product)` to compute the SHA-256 digest from the engine registry. Record the reviewed digest only after checking those inputs. Staging and production client links and deployments require a valid matching digest. A mapping change invalidates review. No digest grants access to a host.

### Recurring CI goals

One goal narrows an existing signed GitHub trigger. It accepts only failed CI runs from an allowed repository with an authenticated, fresh payload, and can submit one background task to the trigger's configured project. The existing trigger must enable `ci_failed`, use the `todo` action and set a positive `maxAgeMs` no greater than 86400000. A goal never provisions a trigger or credentials. Use an expiry in Unix milliseconds. This example starts suspended.

```json
{
  "goals": [{
    "trigger": "ci",
    "project": "shop-api",
    "name": "Keep checkout compatible",
    "owner": "operator",
    "outcome": "Checkout tests pass for both current and legacy clients",
    "maxTasksPerDay": 2,
    "expiresAt": 1893456000000,
    "suspended": true
  }]
}
```

The budget counts tasks per UTC day, from 1 through 20. In-flight submissions reserve capacity. Accepted runs and unconfirmed reservations retain replay protection for 24 hours. Repeated queue rejection raises a high-priority operator alert. By default the outcome is a trusted instruction for the ordinary worker. To grade the result independently, attach a specialist as described below. Neither mode polls a model while idle. The queue continues to enforce normal provider selection, billing, interactive reserves and approval rules.

#### Optional verified specialist

Set the following field inside the goal after reviewing the repository, workflow and accepted verification policy. This illustrative digest will fail closed. Use the full hash of the accepted policy on the intended checkout. Work kinds are `bug`, `contract` or `ui`. Each selects the engine's existing work profile and its verification requirements. A specialist runs as one ordinary background task. It has no extra tools, billing mode, approval bypass or independent publication rights. The daily task budget counts accepted tasks, not tokens, retries or follow-ups. The specialist does not enable goal-mode continuation.

```json
{
  "specialist": {
    "repo": "example/shop",
    "workflowId": 1234,
    "workKind": "contract",
    "policyHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "checks": ["checkout", "legacy"]
  }
}
```

Use named top-level checks from the accepted policy and set verification to `enforce` for the project. The workflow ID, repository, signed run SHA and checkout must match. The webhook cannot supply commands or select a work kind. Pending work holds further specialist submissions. Repeated deliveries or new run IDs against the same workflow and revision do not consume a second slot during the 24-hour replay window. Dispatch rechecks the goal, expiry, trigger, project, verification mode, accepted policy and Git HEAD. A queued specialist whose authorization went stale is cancelled and recorded as `workspace_goal_stale`. Existing manual work is unaffected. Suspension is checked on launch. It does not interrupt work already in flight.

The workspace displays up to two recent tasks under the current specialist configuration, with the CI run, work kind, task number and checked revision when available. A passing grade requires a completed operator-owned task, matching order and verification under the selected policy, the reported failure as the base revision, a successful verdict, and exactly one successful public engine check for every selected name. A matching failed verification shows failure. Missing evidence, a worker's own claims or a policy change cannot produce a pass. The result describes the local verification at that revision. It does not prove remote CI has rerun.

Two consecutive failed or unverified outcomes hold new attempts. The workspace asks for review, and the next eligible delivery records one operator alert for that pair. Review the affected tasks and their verification records. Reverify under the approved policy where appropriate. Accepted checks and stale launches are auditable through the ledger's `workspace_goal` and `workspace_goal_stale` events, without raw webhook or check output.

To stop a goal, keep its entry with `suspended` set to true and restart. Removing the entry restores the underlying trigger's ordinary behavior. To remove the view, unset `NEO_WORKSPACE` and restart. These switches are independent.

## Local verification

```sh
(cd apps/web && bun run typecheck)
bun --no-env-file test ./tests/workspace.test.ts ./tests/workspace-goals.test.ts ./tests/workspace-specialist.test.ts ./tests/product-rehearsal.test.ts ./tests/promotion-rehearsal.test.ts ./tests/service-evidence-workspace.test.ts
NEO_SHOTS_DIR=/tmp/neo-workspace-proof bun --no-env-file test ./tests/workspace-browser.test.ts
```

The browser checks require installed Playwright Chromium and the nested development dependencies. Point `PLAYWRIGHT_BROWSERS_PATH` at the browser cache if needed. They use an isolated ten-project fixture, exercise English and Arabic desktop and mobile layouts, check selected WCAG rules, replay competing answers and record local navigation times and bundle sizes. These timings measure browser automation, with different landing views and warm-up costs. They cannot establish human time savings or production latency.

## Operations

Open **Operations** in the project toolbar. The queue and subscription safeguards apply across Neo. The connection list follows the selected project and environment. Opening the panel runs a local query and makes no provider request. It reports queue depth, the age of the oldest queued or retry item, and flags more than ten items or a wait over fifteen minutes. These display thresholds do not schedule work. The [recovery CLI](solo-operations.md) accepts your own limits.

To configure a connection, explicitly enable `NEO_WORKSPACE_CONNECTIONS=1` on a console with `NEO_WORKSPACE=1`. Choose Development, open Operations, and choose **Add connection**. Enter an account alias, an uppercase reference name, an HTTPS origin without a path, a reviewed scope, a version, a lowercase SHA-256 schema digest, and the exact GET path or MCP tool name. A definition permits one declared free read with a rate limit from 1 to 60 requests per minute. Creation never calls the endpoint. The CLI handles credential installation and explicit reads. See [connection settings](connection-rehearsal.md) for instructions and access boundaries.

Use the operator's default connection store from both commands and the web process. A deployed store must be inaccessible to workers. Keep credential-bearing stores separate from the optional SDK broker. The browser shows a minimal inventory and a two-step revocation action. If another session rotates the credential, the old revision cannot revoke the new grant. Use the CLI for other environments. The loopback demo keeps its own disposable settings and ignores the private trial file.

The **Direct use vs Neo** section can display a [private trial snapshot](solo-pilot.md#private-comparison-exports). It never reads the journal. An open panel removes expired figures after five minutes or sooner when the rollout evidence expires. Monthly savings include provider, cloud, store and other operating costs. The console's subscription safeguard reflects operator-entered expiration dates, not an independent check of a provider account.
