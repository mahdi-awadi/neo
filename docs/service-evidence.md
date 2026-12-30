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
| `{"service":"github","repository":"demo/shop","run":"24","pull":17}` | Workflow result. Repository, head repository and SHA must agree. An optional PR must be present with that head. The workspace hides GitHub evidence if the latest recorded Neo revision changes or becomes unknown. |
| `{"service":"cloud","projectId":"checkout","region":"us-central1","serviceId":"api","revisionId":"api-00002"}` | Cloud Run v2 revision readiness. Requires a matching `commit-sha` label. |
| `{"service":"firebase","projectNumber":"123","app":"1:123:android:ab12","release":"r17","build":"42"}` | Firebase App Distribution release and build match. Testing remains manual. |
| `{"service":"play","package":"example.shop","edit":"6917","track":"production","versionCode":"42"}` | Play track status from one existing edit. Neo never creates or commits an edit. This may describe a draft. |
| `{"service":"apple","bundle":"example.shop","build":"299","buildNumber":"42"}` | App Store Connect build processing and expiration. The team and bundle mapping is operator supplied. |
| `{"service":"apple","bundle":"example.shop","build":"299","review":true}` | TestFlight beta review state for the selected build. |
| `{"service":"apple","bundle":"example.shop","build":"299","groups":true}` | Number of TestFlight groups on one complete page for the selected build. Names and public links stay private. |
| `{"service":"apple","bundle":"example.shop","versionId":"234","phased":true}` | App Store version phased release state and day. A paused release appears as halted. Team, version and bundle are operator-mapped. |
| `{"service":"meta","app":"1472","graph":"v23.0","object":"page"}` | Active Graph subscription for a named object. The illustrative version must be supported by the app. App review and renewal stay manual. |
| `{"service":"sentry","projectSlug":"checkout","issueId":"74","shortId":"SHOP-7"}` | Sentry issue status and provider occurrence count. The last release version must equal the commit SHA. |

For a Sentry issue, optionally pin `link` inside its target as `{"service":"github","repository":"demo/shop","number":34}` or `{"service":"linear","workspace":"demo","identifier":"OPS-14"}`. Append a separate issue export filename to the import command. The reader requires a recent open GitHub issue from that repository or a Linear GraphQL response with `data.issue` containing `identifier`, `url`, `state.type` and `updatedAt`. Otherwise omit the extra file to see the native Sentry reference. Neo never opens or comments on an issue.

## Add related evidence to one import

Append one optional file after the response file to join additional exports. Each file is limited to 256 KiB. Use one account and capture all inputs for the same selection and time. Neo stores counts and status. The supplemental file is an operator attestation, including completeness and origin. Do not give the service reader extra permissions to fetch supplemental data.

```sh
bun --no-env-file tools/services/index.ts import selection.json 1 receipt.json response.json supplement.json
```

| Service | Contents of `supplement.json` | What Neo checks |
| --- | --- | --- |
| GitHub | An object with `pull` from the PR endpoint, a `reviews` array, `reviewsComplete` set to true, and `checks` from the head commit check-runs endpoint. | Pin `pull` in the target. The open PR, workflow run and every check must agree on the repository and exact head. Collect at most 100 reviews and 100 checks. Include all pages before attesting completeness. Neo keeps the latest substantive review per reviewer. Old approvals are stale, dismissed approvals do not count and a failed check cannot be overridden by approval. These records confer no merge or release permission. |
| Firebase | Add `crashlyticsBundle` to the target, then attach the Crashlytics sample below. | Match the app, release, revision, platform, bundle and build. A fatal crash or app freeze marks the sample failed. |
| Cloud Run | A Cloud Logging `entries.list` result for one revision with up to 200 entries and no continuation token. | The monitored resource must match project, location, service and revision. Each record needs an insert ID, timestamp and severity. Neo deduplicates insert ID and timestamp pairs and marks errors or worse as failed. Export only the needed fields from an already authorized log view. Neo never queries logs or stores message bodies. |
| Play | Add `bundleSha256` to the target using the expected lowercase SHA-256 of the signed upload. Supply `url` and the `bundles` array from `.../applications/{package}/edits/{edit}/bundles`. | Exactly one bundle must match both the track's version code and the expected digest. This verifies correspondence with an export. It cannot authenticate the signing identity. The bundle pin requires local evidence. |
| Apple | Add an `identity` object and provide the related app export below. | Match the app ID, bundle, selected build or version URL, declared team and Git revision. |
| Sentry | Add the decimal string `projectId` to the target. Provide `events` and, optionally, the GitHub or Linear `issue` export above. | Up to 200 event records must have `eventID`, `projectID`, `groupID`, `dateCreated`, `release.version` and a `fingerprints` array. Neo checks the project, Sentry group, commit and age, collapses repeated IDs and counts fingerprint groups within this sample. The provider's total count stays separate. No event text, user, fingerprint or stack trace is saved. |

The stock Google Cloud and Play reads cover only the scoped resources listed above. Store signing checks still require separate evidence. The operator verifies App Store team membership before live use. Firebase distribution fixtures require no tester enrollment.

### Import a Firebase Crashlytics sample

For the Android Firebase example above, add `"crashlyticsBundle": "example.shop"` to the target before generating and configuring the connection. This changes its pin. The selection requires a local import with a supplement. Keep the original App Distribution response in `response.json`.

Use an authorized [Crashlytics BigQuery export](https://firebase.google.com/docs/crashlytics/bigquery-dataset-schema). Copy only the event fields shown below. Supply the Firebase app ID, release ID and Git revision from your release record. Neo checks these values against your selection but cannot independently prove this mapping. Use the actual receipt time and event timestamps. The example uses synthetic data.

```json
{
  "app": "1:123:android:ab12",
  "release": "r17",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "events": [{
    "event_id": "event-001",
    "issue_id": "issue-003",
    "event_timestamp": "2026-12-18T10:00:00Z",
    "error_type": "FATAL",
    "platform": "ANDROID",
    "bundle_identifier": "example.shop",
    "application": { "build_version": "42" }
  }]
}
```

Include 1–200 events from the 24 hours ending at the observed time. Use UTC timestamps and `ANDROID` or `IOS`. Neo counts each distinct event once and refuses conflicting copies of an event ID. The panel shows unique issues and counts for `FATAL`, `NON_FATAL` and `ANR`. Non-fatal events alone leave the result manual. A sample cannot establish a crash rate, tester acceptance or release readiness. Neo stores aggregate counts only. Keep the source files private.

### Compare a Play upload with the export

Use the original Android App Bundle and an independently recorded SHA-256 from the build. Configure the Play selection with that digest in `bundleSha256`. To check the local bytes as part of the import, run the following command with the actual configuration revision and absolute upload path.

```sh
bun --no-env-file tools/services/index.ts import-bundle selection.json 1 receipt.json response.json supplement.json /private/shop-release.aab
```

The command reads a nonempty regular `.aab` file up to 4 GiB in chunks. It rejects a symlink at the final path, a changed file during hashing, or a mismatch between the local digest, selection and exported bundle for that version. A failed check leaves earlier evidence intact.

Only this command's output includes `localBundleMatched`. The stored `bundleMatched` flag still describes the configured digest and provider export. A halted rollout stays halted. The check neither parses the archive nor authenticates its signature. Verify signing independently and keep signing keys out of Neo.

### Add daily Android vitals to a verified bundle

Use an existing authorized Play Developer Reporting export. On the Play supplement above, optionally add a `vitals` array with one or both rows below. This example shows the local import format. Copy the complete daily fractions for a single version code from the user-perceived crash and ANR reports. Preserve the actual end of the reporting day as a UTC instant. Supply rates as fractions between zero and one, with up to eight decimal places. Omit a missing metric. Zero means an observed zero.

```json
[
  {"resource":"apps/example.shop/crashRateMetricSet","versionCode":"42","periodEnd":"2026-01-12T08:00:00Z","metric":"userPerceivedCrashRate","fraction":"0.0123","complete":true},
  {"resource":"apps/example.shop/anrRateMetricSet","versionCode":"42","periodEnd":"2026-01-12T08:00:00Z","metric":"userPerceivedAnrRate","fraction":"0","complete":true}
]
```

Replace the sample date. The reporting period must have ended less than seven days before capture. Both metrics must cover the same day. The operator attests that the export covers the whole version across tracks and includes every page. The reader checks the metric set, app, version, bundle digest, date and rate bounds. It rejects duplicate or partial records. The daily figures cannot change the track's rollout state. Neo never initiates a reporting query.

### Match an Apple release to an app

Add `"identity":{"appId":"1234567","teamId":"AB12345678"}` to an Apple target before configuring the connection. This changes the pin and requires a local import. Existing targets without this field retain their operator mapping and show no match indicator.

For build processing, beta review or groups, export [the app for the selected build](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-builds-_id_-app). Put the returned JSON under `response` in the supplement. Use the actual capture time in milliseconds, at or before the primary receipt and less than 24 hours earlier.

```json
{
  "teamId": "AB12345678",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "observedAt": 1768046400000,
  "url": "https://api.appstoreconnect.apple.com/v1/builds/299/app",
  "response": {
    "data": { "type": "apps", "id": "1234567", "attributes": { "bundleId": "example.shop" } }
  }
}
```

For phased releases, use [the selected App Store version](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-appstoreversions-_id_) at `https://api.appstoreconnect.apple.com/v1/appStoreVersions/234?include=app` instead. Its app relationship must point to the sole included app. Replace the example version ID with the configured one.

The operator attests the account, team, export origin and Git revision. Confirm team membership and signing separately. The Workspace match indicator only covers the app ID and bundle in the export. A rejected review remains rejected.

### Check a Meta subscription and its review date

The subscription response supplies the active or inactive flag. A signed delivery alone cannot establish the current subscription status. To track a review date, set `renewAt` on the Meta target to a UTC timestamp and update the connection pin. Workspace marks the review due when its server snapshot reaches that timestamp. Refresh the page to update the comparison. The date comes from the operator and does not establish a provider deadline or renew a subscription.

## Verify a captured GitHub or Meta delivery

This is an offline verifier for an existing receiver's export. It opens no listener and performs no action on an external service. Use a distinct webhook secret for each installation or app. Protect the operator's selection, settings directory and secret separately from workers and the project. Keep the secret outside version control. Pass a JSON object containing the single `value` field through protected standard input. Use a high-entropy secret of 32 to 256 ASCII letters, digits or the characters `._~+/-`.

```sh
bun --no-env-file tools/services/index.ts webhook-key < /private/secret.json
```

Copy the resulting `keySha256` into the target's `webhook` object. This pins the secret fingerprint in the reviewed configuration. Configure the selection with `plan` and `configure` as above, using a dedicated connection name. Never replace the secret with its fingerprint on the issuing service. A webhook selection is separate from a subscription status or API read. The services CLI refuses unsigned imports and connected reads for that selection.

- For GitHub, add `webhook` with `installationId` as a decimal string and `keySha256` to the existing run target. Pin an installation on the selected repository and use read-only Actions access. A PR export also needs read access to pull requests and checks. A captured delivery must have `body` and `signature`. Neo requires a completed workflow run for the pinned installation, repository, run ID, revision and optional PR. Redelivery is idempotent. Older attempts and conflicting results for the same attempt are refused.
- For Meta, add `webhook` with `entryId`, `field` and `keySha256` to the existing subscription target. Use the ID of the subscribed object, such as the page ID, for `entryId`. Include `app` as a decimal string alongside `body` and `signature` in the captured delivery. The app label comes from the receiver, so use the correct app's dedicated secret. If the signed payload also declares `app_id` it must match. Only change notifications for the selected object, entry and field are accepted. For a known retirement date, set the target's `renewAt` to a reviewed UTC instant, for example `2027-01-31T00:00:00Z`. One manual review date appears for that selection while its evidence is current. No deprecation date is inferred from a Graph version. Check product permissions and app review in the developer console.

In both cases `body` must round-trip to the exact original UTF-8 bytes of the delivery. Keep the original whitespace, escaping and line endings. Copy the `X-Hub-Signature-256` header into `signature`. Neo validates the HMAC before parsing the inner JSON. Deliveries may be at most 32 KiB and five minutes old. Metadata from unsigned headers cannot refresh an old observation.

```sh
bun --no-env-file tools/services/index.ts event selection.json 1 /private/delivery.json < /private/secret.json
bun --no-env-file tools/services/index.ts summary shop
```

On rotation, revoke the old connection and configure a new pin. Archive or remove the local inputs according to the operator's retention policy.

## Connected reads and removal

Outside Solo, `bun --no-env-file tools/services/index.ts read selection.json 2` explicitly requests one GET through the shared client. It requires the current settings revision and a matching unexpired grant installed through the [connection CLI](connection-rehearsal.md). The one-shot command performs one request with redirects disabled. The optional scoped monitor below uses the same read path. A zero local budget cannot guarantee zero provider charges. Check provider terms first.

The workspace shows up to 64 current facts per project in the selected environment. Neo filters out invalid, revoked and stale records before applying the limit. GitHub evidence must match the current revision. Connections for the same account, environment, revision, workflow run and selected pull request share one row. Include the provider's `run_attempt` when available. A higher numbered attempt takes precedence over delayed reports of an earlier attempt. Once a connection has recorded a numbered attempt, an unnumbered report cannot replace it. A new attempt starts without the earlier attempt's review evidence. Among separate connections on the same attempt, a plain workflow success cannot clear failed pull request checks. Simultaneous conflicting results favor the blocking state.

For Meta, the same Graph review deadline appears once per account, app, Graph version and environment. Each subscription result stays visible. Distinct dates remain visible so the operator can reconcile conflicting schedules.

Multiple connections to the same Sentry issue in one account, environment and revision show the newest observation once. If timestamps match, open takes precedence over manual and resolved.

The release panel displays numeric Firebase and Apple build numbers. Other build labels stay private. Apple build processing, expiry and TestFlight review have separate labels. Play shows the selected version code and its reported rollout percentage. Missing coverage stays blank, while a reported zero appears as zero.

A repeated snapshot replaces the same slot. Older and conflicting observations are refused. Reports expire after 24 hours. Rotation or revocation hides them immediately. To revoke the example, run `bun --no-env-file tools/connections/index.ts revoke shop dev ci`.

Neo keeps normalized status, count, issue reference and provenance in private `services.sqlite` alongside the settings store. Each input file is limited to 256 KiB. The importer never sends provider bodies to a model. The automated tests use provider-shaped fixtures and a simulated transport. Live account access, permissions and API compatibility still need provider-specific verification.

Run the following from the Neo root to save synthetic reports for duplicate imports, revocation, PR review, signed delivery replay and incident grouping.

```sh
export NEO_REHEARSAL_DIR="$(mktemp -d)"
bun --no-env-file test --timeout 30000 ./tests/service-evidence*.test.ts
```

## Scoped monitor replay and status

See [scoped incident monitoring](incident-monitor.md) for the optional operational vectors and the reviewed development bug intake.

The monitor adds an optional one-pass command and a signed GitHub receiver handoff to the same connection and evidence stores. Use the existing manual commands when the operator and workers share an account. [Connection rehearsal](connection-rehearsal.md) describes the one-shot tools. [Priority services](service-priority.md) lists the read targets and the expected metrics and logs gateway shapes.

The monitor starts disabled. Before considering activation, verify separation of the operator and every worker at the account, filesystem and mount boundaries. An account with a host-equivalent Docker socket, host mounts or root access requires host separation. Keep the Bun executable, source, operator config, manifest, current-schema ledger, connection store and signing-key files under operator control. Standard shared-UID Neo deployments do not qualify. Only the operator can review and grant the exact connection descriptor. The monitor checks the reviewed worker UIDs against its effective UID, but runtime mount and host separation must be independently verified.

Use an absolute manifest path in a private operator-owned directory (mode 0700, with a 0600 regular file and one link). The manifest contains references, never bearer tokens or signing keys. The declared operator config root supplies the Solo check. Its parent paths, the named ledger and the connection store are checked before use. They sit outside the declared project work root. Keep the normal project configuration and Solo controls in effect.

Replace the illustrative paths and identities with the exact reviewed values. The checkout stamp is the stamp returned by `portfolioScope(project, root)` for that canonical registered Git folder. Set the numeric `grantRevision` to the current revision returned by the connection CLI. For a live read configure and rotate the matching descriptor using the existing operator path. Each group has one explicit environment and one 40-character revision.

```json
{
  "version": 1,
  "enabled": false,
  "workerUids": [1201],
  "workRoot": "/srv/neo-projects",
  "operatorRoot": "/var/lib/neo-monitor",
  "directory": "/var/lib/neo-monitor/connections",
  "ledger": "/var/lib/neo-monitor/ledger.sqlite",
  "maxPerPass": 5,
  "groups": [{
    "root": "/srv/neo-projects/canary",
    "project": "canary",
    "checkout": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "environment": "dev",
    "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "freshMs": 90000,
    "windowMs": 60000,
    "correlate": false,
    "pins": [{
      "task": "issue",
      "grantRevision": 2,
      "intervalMs": 60000,
      "selection": {
        "project": "canary",
        "environment": "dev",
        "name": "issue",
        "account": "issue-fixture",
        "credentialRef": "ISSUE_READ",
        "scope": "issues:read",
        "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target": { "service": "githubIssue", "repository": "demo/canary", "number": 42 }
      }
    }]
  }]
}
```

The manifest permits up to 32 uniquely named pins over at most eight groups. Use `status` to read current checkpoints, freshness, hold and circuit state without looking up credentials or creating a ledger or evidence database. SQLite may initialize the existing ledger's own WAL and shared-memory sidecars during a read-only open. `tick` makes at most the configured number of due attempts, with a minimum interval of one minute per pin and a 45-second pass deadline. It uses the connection store's independent request budget and backoff. Two consecutive failures open the circuit until the next due time. Only one attempt can hold a per-pin lease. A checked-in [loop recipe](loops/service-monitor.example.json) is disabled and requires separate operator approval to adapt and install. The quiet gate emits no output to a worker or outbound channel. Run the gate and manual commands from the protected operator install directory outside worker control. Use the recipe only where the existing loop folder fence admits that directory.

```sh
cd /opt/neo-monitor/neo
bun --no-env-file /opt/neo-monitor/neo/tools/services/monitor.ts status /var/lib/neo-monitor/monitor.json
bun --no-env-file /opt/neo-monitor/neo/tools/services/monitor.ts tick /var/lib/neo-monitor/monitor.json
```

For the receiver handoff, configure one dedicated signed GitHub Actions selection as described above, with task `ci` and an exact settings revision. Use `secretFile` instead of `intervalMs`. The secret file name is `webhook-<label>.key` inside the private connection directory, mode 0600, with one link. Its content is the signing key with an optional trailing newline. A trusted receiver may pipe one `{"body":"…","signature":"sha256=…"}` envelope into `bun --no-env-file /opt/neo-monitor/neo/tools/services/monitor.ts event /var/lib/neo-monitor/monitor.json <connection-name>`. Preserve the exact signed UTF-8 body bytes. The command verifies the pinned installation, repository, workflow run and revision, records a normalized observation, and reports a sanitized outcome. It deduplicates replay without advancing the signed time. The existing captured delivery command still supports GitHub and Meta.

For correlation, set `correlate` to true and select one workflow, API, database, deployment and issue role in the same group. Use the five-member selections in [priority services](service-priority.md). Status links the Loki HTTP 5xx run, issue and revision labels to the selected overdue Temporal activity, currently open GitHub issue and finished Coolify job. Database connection count and threshold are separately measured. The graph requires current pinned reads within the configured observation window. It shows matching identifiers, sources and measured states. Serving revision and causation require independent evidence. Workspace rows show current normalized captures and expire on the configured horizon or a checkout replacement.

Local verification with disposable Git checkouts, private SQLite files, synthetic grants and injected DNS and transport:

```sh
bun --no-env-file test ./tests/service-monitor.test.ts ./tests/service-priority.test.ts ./tests/service-priority-capabilities.test.ts
```

Activation, real provider credentials, a protected HTTPS gateway, source telemetry, an installed signed receiver, cost measurement and deployed verification require separately approved operator work.

Workspace reads current monitored summaries only when their stamped receipts match a settled successful checkpoint in the same journal. A pending refresh, abandoned lease or failed refresh withholds the previous summary. If the checkpoint is unavailable, the monitored summary is unavailable as well. The Workspace reader uses the journal and normalized receipt, and does not open a credential file.
