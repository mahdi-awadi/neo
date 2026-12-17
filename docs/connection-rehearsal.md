# Project connections

An operator can configure a read-only HTTPS API or MCP server locally and issue
an explicit read. There is no background polling. Run the CLI from Neo's
configuration directory. A missing `config.json` uses the usual Solo default of
off. Malformed configuration blocks reads. With `solo.enabled` set to `true`,
the client stops before DNS or credential access. Offline imports remain available.

## Configure a connection

Use a dedicated operator account and a private store outside all worker-accessible
mounts. The default is `~/.neo/connections`. Both local CLIs accept
`--store-dir /absolute/private/directory` before the command. Use the same
directory for configuration and reads. Paths must be canonical and have no
symlink components. The checks assume a Unix host with trusted parent directories.

1. For a supported service, run `bun --no-env-file tools/services/index.ts plan selection.json > connection.json`.
   Review the project, account, environment, target, path, scopes and credential reference.
   A custom API can use a manually reviewed descriptor like the example below.
2. Configure the reviewed descriptor and note the returned **revision**. Each configure
   or rotation invalidates the previous revision, including outstanding requests.
3. Supply a short-lived, read-only bearer token through protected stdin from a
   trusted secret manager. The JSON object has `value`, `scopes` and `expiresAt`
   fields. The expiry is an integer Unix timestamp in milliseconds. The declared
   scopes must exactly match the connection. Neo cannot independently inspect
   provider-side privileges. Keep credentials out of settings, arguments, shell
   history, worker environments and project files.
4. Read using the new revision. For service-specific response checks and evidence,
   use the services CLI with the original selection and current revision.

```sh
bun --no-env-file tools/connections/index.ts configure connection.json
bun --no-env-file tools/connections/index.ts list
# Example revisions for a new connection. Supply a protected FIFO or input file.
bun --no-env-file tools/connections/index.ts rotate shop staging builds 1 < /private/grant.json
bun --no-env-file tools/connections/index.ts read shop staging builds status 2
bun --no-env-file tools/services/index.ts read selection.json 2
bun --no-env-file tools/connections/index.ts audit
bun --no-env-file tools/connections/index.ts revoke shop staging builds
```

Each `read` above performs a separate request. Choose the appropriate command.
The generic client prints only a recognized status or an array length.
An unknown status means the response passed transport checks but has no
recognized state. The services CLI checks the target and validates the provider's
response format. Revocation disables the local grant, retires its protected file
and hides older evidence. Revoke the token at the provider separately.

### Custom status endpoint

This example uses a reserved domain and a demonstration schema digest. Replace
both after reviewing the operation. Use `bun --no-env-file tools/connections/index.ts hash schema.json`
to calculate the canonical SHA-256. The API digest identifies the reviewed
operation contract. Generic reads do not validate arbitrary JSON Schema files.

```json
{
  "project": "shop", "environment": "staging", "name": "builds",
  "provider": "ci", "account": "staging-account", "version": "v1",
  "endpoint": "https://builds.example.invalid", "credentialRef": "SHOP_CI_READ",
  "scopes": ["builds.read"], "maxCallsPerMinute": 10, "maxCostMicros": 0,
  "actions": [
    {
      "name": "status", "method": "GET", "path": "/v1/builds",
      "scope": "builds.read", "costMicros": 0,
      "schemaHash": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
    }
  ]
}
```

### MCP reads

Use the server's exact `serverInfo.name` as `provider` and the exact numeric
release as `version`. Set each action's `method` to `MCP`, `access` to `read`
and `path` to the tool name. Use the hash of the complete reviewed tool
descriptor from `tools/list`. The client refuses added, missing or changed tools.
It requires explicit `readOnlyHint: true`, no destructive hint and no required
arguments. Only use servers you trust to honor their annotations.

The supported transport is JSON streamable HTTP at the approved origin's
`/mcp` path, protocol `2025-06-18`. Each read uses four requests for initialization,
notification, listing and a single call with empty arguments. Allow at least four
requests per minute. A result must contain one text block encoding a JSON object
or array. Streaming events, subprocesses, ambient servers and remote writes stay
disabled.

## Storage and transport limits

- SQLite stores reviewed descriptors, revisions, credential references, audit
  events and rate history. Each grant is in a separate owner-only file. The
  directory uses mode 0700 and files use 0600. Grant files contain plaintext.
  Filesystem permissions do not isolate processes sharing the same account.
  Keep the store out of worker mounts, logs, shared volumes and exports.
- Only approved zero-cost actions are supported. These declarations cannot
  establish an external provider's pricing. Check the provider account before
  enabling a new operation.
- Reads require an HTTPS origin, static path, public DNS answers and an approved
  account. The transport pins one vetted address while retaining the original
  host for HTTP, SNI and certificate verification. It refuses redirects,
  ambient proxies, disabled TLS verification and verbose fetch logging.
- Each operation has ten seconds. Each JSON response is capped at 256 KiB.
  There are no automatic retries. HTTP 429, server errors and timeouts trigger
  a one-minute pause. The rolling call limit survives restarts. Audit output
  is limited to the most recent 100 redacted records.
- The live client does not import OpenAPI documents, exchange OAuth grants,
  initiate a deployment or register a daemon route. SDK workers have no CLI
  handle. Review the separate rehearsal below for simulated write policies.

## Offline rehearsal

Use the offline tests to review credentials, permissions and recorded responses.

```sh
bun --no-env-file test ./tests/connections*.test.ts
```

The contracts in [connections.ts](../src/engine/connections.ts) run in memory.
They make no provider calls, read no environment variables, launch no MCP children
and register no daemon routes. Use synthetic values only. Running a rehearsal
leaves the existing relay, trigger and Solo policies unchanged.

### Try a simulated read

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

### What the rehearsal checks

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

### Limits of the rehearsal

Rehearsal consent, replay history, rate accounting and quarantine end with
the process. The caller supplies simulated operations and credentials. A
rehearsal never contacts the live store or rotates a real credential. Signed
workflow recordings exercise the validation logic locally without registering
a webhook receiver.
