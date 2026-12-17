# Rehearse a project connection

Use the offline tests to review credentials, permissions and recorded responses.

```sh
bun --no-env-file test ./tests/connections.test.ts
```

The contracts in [connections.ts](../src/engine/connections.ts) run in memory.
They make no provider calls, read no environment variables, launch no MCP children
and register no daemon routes. Use synthetic values only. Running a rehearsal
leaves the existing relay, trigger and Solo policies unchanged.

## Try a read

From the repository root, run this local fixture with Bun.

```sh
bun --no-env-file -e '
import { createConnectionRehearsal } from "./src/engine/connections";
import { serviceExample } from "./tools/rehearsal/services";

const { connection } = serviceExample("github", Date.now());
const lab = createConnectionRehearsal({
  credential: ref => ref === connection.credentialRef
    ? { value: "synthetic", scopes: connection.scopes }
    : undefined,
});
const configured = lab.configure(connection);
if (!configured.ok) throw Error(configured.reason);
const worker = lab.worker(connection, "codex");
const { project, environment, name, actions } = connection;
const task = worker.enqueue({
  project, environment, name, action: actions[0].name, schemaHash: actions[0].schemaHash,
});
if (!task.ok) throw Error(task.reason);
const recording = { status: 200, elapsedMs: 5, body: JSON.stringify({ state: "ok" }) };
console.log(lab.run(task.ticket, [recording]));
lab.revoke(connection);
console.log(lab.activity());
'
```

The output includes one successful page and a redacted audit trail. Change
`"codex"` to `"claude"` for the same policy. These labels exercise the shared
decision code without starting either SDK. The trusted host keeps the lab and
chooses the worker's connection. Only the bound handle can be passed to a worker.
Passing `solo: true` to the lab denies requests before credential lookup.

## What is checked

| Boundary | Rule |
| --- | --- |
| Identity | Project, environment and connection name must match the bound handle. The allowed environments are dev, staging and production. An active credential reference belongs to one connection. |
| Settings | The host supplies provider, account, fixed version, credential reference, origin, scopes, allowed actions and limits. Additional fields are refused. Use reference names only. |
| Operations | Each action pins a name, scope, cost in microdollars and a schema SHA-256 from canonical JSON. API operations use a reviewed GET or POST with a static path. No arbitrary OpenAPI document is imported. |
| MCP | Register an explicit bare HTTPS origin or a local binary digest in the form `stdio:sha256:<64 lowercase hex digits>`. The action path is the exact tool name. Treat a tool as a write unless reviewed as read-only. |
| Renewal | At execution, recheck configuration, credential fingerprint, granted scopes and Solo mode. Replacing or revoking a connection invalidates queued tickets. A rotated fixture credential requires a new ticket. |
| Limits | Check the rolling minute and total rehearsal cost for each page. Zero cost allows only zero-cost actions. Reads back off for a minute after a timeout, server failure or HTTP 429. |
| Output | Accept a 200 response within 10 seconds, at most 32 KiB, with one of three states (`ok`, `pending`, `failed`). Only GET permits pagination, with up to eight pages, matching opaque cursors and no redirects. No raw response, cursor or credential enters the audit. |
| Writes | Supply an effect ID and obtain a separate host approval for that ticket. An ambiguous write enters quarantine. Its ID remains unavailable across both adapter labels. No automatic retry occurs. |
| Signed events | GitHub workflow completion recordings are verified over their raw UTF-8 body. The signed repository, run ID, attempt, conclusion and five-minute timestamp window are checked before accepting an event once. After 500 accepted attempts, the fixture stops accepting new ones. |

The existing worker scrubber accepts connection references through `alwaysStripped`.
Keep disabled references in that list while credentials still exist. Both worker
environment modes remove these keys, even when an inheritance list names them.

## Limits of the exercise

All consent, replay history, rate accounting and quarantine end with the process.
The caller supplies reviewed operation descriptors and schema hashes. No discovery,
DNS resolution, network isolation, OAuth exchange or binary verification occurs.
A live connector would need durable consent and replay storage, protected secret
resolution, process isolation, egress controls and reconciliation with the provider.
No real credential is rotated or revoked by this exercise.
