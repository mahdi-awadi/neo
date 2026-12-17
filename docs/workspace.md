# Operator workspace

The workspace adds a project view to the existing Neo console. It is off by default. From an installed checkout, install its locked dependencies once.

```sh
(cd apps/web && bun install --frozen-lockfile --ignore-scripts)
```

Set `NEO_WORKSPACE=1` on the console process, restart it, sign in as the operator and open **Workspace** or **مساحة العمل** at `/workspace`. The language button shares the console preference. Select a project or use the search box to filter by project or product. On narrow screens, open **Projects** first. Select a client to see its own revision and checks. Refresh after external work finishes. **Console** returns to the existing dashboard.

The authenticated `GET /api/workspace?environment=dev` returns version 1. The default is `dev`. The environment selector scopes compatibility, deployment and service reports. Project checks, the queue and decisions remain project-wide. An invalid environment returns 400. The page, scripts, styles and read endpoint require an admin session and prohibit caching. Ordinary option answers use the existing CSRF-protected `/api/card-action`. A competing answer refreshes the view and displays a stale notice. Other actions stay in the console.

Phone pairing is separate. Set `NEO_COMPANION=1` to expose **Pair phone** for the selected project. Set `NEO_COMPANION_READ_ONLY=1` to prevent phone answers. Select the one-time code and copy it privately. It disappears on expiry, project change or hiding the tab. **Revoke all phones** invalidates outstanding grants and codes. Revoke before disabling the feature.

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

The budget counts tasks per UTC day, from 1 through 20. In-flight submissions reserve capacity. Accepted runs and unconfirmed reservations retain replay protection for 24 hours. Repeated queue rejection raises a high-priority operator alert. The outcome is supplied as a trusted instruction for the ordinary worker. This layer does no idle polling, autonomous expert routing or independent outcome grading. Existing admission and verification rules still apply.

To stop a goal, keep its entry with `suspended` set to true and restart. Removing the entry restores the underlying trigger's ordinary behavior. To remove the view, unset `NEO_WORKSPACE` and restart. These switches are independent.

## Local verification

```sh
(cd apps/web && bun run typecheck)
bun --no-env-file test ./tests/workspace.test.ts ./tests/workspace-goals.test.ts ./tests/product-rehearsal.test.ts ./tests/promotion-rehearsal.test.ts ./tests/service-evidence-workspace.test.ts
NEO_SHOTS_DIR=/tmp/neo-workspace-proof bun --no-env-file test ./tests/workspace-browser.test.ts
```

The browser checks require installed Playwright Chromium and the nested development dependencies. Point `PLAYWRIGHT_BROWSERS_PATH` at the browser cache if needed. They use an isolated ten-project fixture, exercise English and Arabic desktop and mobile layouts, check selected WCAG rules, replay competing answers and record local navigation times and bundle sizes. These timings measure browser automation, with different landing views and warm-up costs. They cannot establish human time savings or production latency.
