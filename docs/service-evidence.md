# Read service evidence for a project

Neo projects one provider response into a dated status for the operator workspace. Run the commands from the Neo root. They share the operator's connection store at `$HOME/.neo/connections`. Both CLIs also accept `--store-dir /absolute/private/directory` before the command. Use the same directory for configuration, capture and the web server.

## Import an export without a credential

Create `selection.json` with the exact commit, account, environment and target. The following example uses a synthetic GitHub Actions workflow run. The credential reference is a name only. Choose the minimum read permission for the real account.

```json
{
  "project": "shop",
  "environment": "dev",
  "name": "ci",
  "account": "demo",
  "credentialRef": "SHOP_ACTIONS",
  "scope": "actions:read",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "target": { "service": "github", "repository": "demo/shop", "run": "24" }
}
```

Generate the descriptor, inspect its single GET destination and scope, then register the reviewed file.

```sh
bun --no-env-file tools/services/index.ts plan selection.json > connection.json
bun --no-env-file tools/connections/index.ts configure connection.json
```

Keep private exports outside source control. Save the provider's JSON response unchanged as `response.json`. In a separate `receipt.json`, record its capture time as UTC epoch milliseconds in `observedAt`. Replace the illustrative timestamp with the actual capture time.

```json
{
  "project": "shop",
  "environment": "dev",
  "name": "ci",
  "account": "demo",
  "url": "https://api.github.com/repos/demo/shop/actions/runs/24",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "observedAt": 1768046400000
}
```

Use the numeric settings revision returned by `configure` in place of `1`. This number changes on rotation and differs from the commit SHA. Reconfiguration invalidates the previous grant and summary.

```sh
bun --no-env-file tools/services/index.ts import selection.json 1 receipt.json response.json
bun --no-env-file tools/services/index.ts summary shop
```

Offline import works in Solo. A receipt is the operator's assertion of origin. It cannot authenticate the provider, account or artifact. A `reported` binding means the response contained the selected SHA. A `mapped` binding uses the operator's approved association between the target and commit.

## Supported selections

Replace `target` with one row's object. String IDs keep provider precision. The paths are fixed by Neo and cannot contain a query or a user-selected origin.

| Target object | What the status means |
| --- | --- |
| `{"service":"github","repository":"demo/shop","run":"24","pull":17}` | Workflow result. Repository, head repository and SHA must agree. An optional PR must be present with that head. |
| `{"service":"cloud","projectId":"checkout","region":"us-central1","serviceId":"api","revisionId":"api-00002"}` | Cloud Run v2 revision readiness. Requires a matching `commit-sha` label. |
| `{"service":"firebase","projectNumber":"123","app":"1:123:android:ab12","release":"r17","build":"42"}` | Firebase App Distribution release and build match. Testing remains manual. |
| `{"service":"play","package":"example.shop","edit":"6917","track":"production","versionCode":"42"}` | Play track status from one existing edit. Neo never creates or commits an edit. This may describe a draft. |
| `{"service":"apple","bundle":"example.shop","build":"299","buildNumber":"42"}` | App Store Connect build processing and expiration. The team and bundle mapping is operator supplied. |
| `{"service":"apple","bundle":"example.shop","build":"299","review":true}` | TestFlight beta review state for the selected build. |
| `{"service":"meta","app":"1472","graph":"v23.0","object":"page"}` | Active Graph subscription for a named object. The illustrative version must be supported by the app. App review and renewal stay manual. |
| `{"service":"sentry","projectSlug":"checkout","issueId":"74","shortId":"SHOP-7"}` | Sentry issue status and provider occurrence count. The last release version must equal the commit SHA. |

For a Sentry issue, optionally pin `link` inside its target as `{"service":"github","repository":"demo/shop","number":34}` or `{"service":"linear","workspace":"demo","identifier":"OPS-14"}`. Append a separate issue export filename to the import command. The reader requires a recent open GitHub issue from that repository or a Linear GraphQL response with `data.issue` containing `identifier`, `url`, `state.type` and `updatedAt`. Otherwise omit the extra file to see the native Sentry reference. Neo never opens or comments on an issue.

## Connected reads and removal

Outside Solo, `bun --no-env-file tools/services/index.ts read selection.json 2` explicitly requests one GET through the shared client. It requires the current settings revision and a matching unexpired grant installed through the [connection CLI](connection-rehearsal.md). There is no poller, redirect, automatic retry or provider write. A zero local budget cannot guarantee zero provider charges. Check provider terms first.

The workspace shows a maximum of 64 current facts per project and filters by environment. A repeated snapshot replaces the same slot. Older and conflicting observations are refused. Reports expire after 24 hours. Rotation or revocation hides them immediately. To revoke the example, run `bun --no-env-file tools/connections/index.ts revoke shop dev ci`.

Neo keeps normalized status, count, issue reference and provenance in private `services.sqlite` alongside the settings store. Each input file is limited to 256 KiB. The importer never sends provider bodies to a model. The automated tests use provider-shaped fixtures and a simulated transport. Live account access, permissions and API compatibility still need provider-specific verification.

To reproduce the offline checks and save a synthetic `service-evidence.json` showing duplicate imports and revocation, run the following from the Neo root.

```sh
export NEO_REHEARSAL_DIR="$(mktemp -d)"
bun --no-env-file test --timeout 30000 ./tests/service-evidence*.test.ts
```
