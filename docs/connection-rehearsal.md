# Project connections

An operator can configure a read-only HTTPS API or an HTTPS or isolated stdio MCP server and issue
an explicit read. The separate [scoped monitor](service-evidence.md#scoped-monitor-replay-and-status)
is disabled and requires operator isolation before any activation. Run the one-shot CLI from Neo's
configuration directory. A missing `config.json` uses the usual Solo default of
off. Malformed configuration blocks reads. With `solo.enabled` set to `true`,
the client stops before DNS, container launch or credential access. Offline imports remain available.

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

The HTTPS transport uses JSON streamable HTTP at the approved origin's
`/mcp` path, protocol `2025-06-18`. Each read uses four requests for initialization,
notification, listing and a single call with empty arguments. Allow at least four
requests per minute. A result must contain one text block encoding a JSON object
or array. Streaming events, arbitrary host commands and writes stay disabled.

### Pin a local stdio MCP image

The Linux host can start one MCP server per read on its local Docker engine.
The broker runs an existing image by its full Docker **image ID**. Build or
obtain the reviewed image separately. Check the entrypoint, tool behavior,
provenance and absence of secrets before approving the exact image.
`docker image inspect --format '{{.Id}}' <reviewed-local-image>` prints the
required `sha256:…` value. Tags, registry references and host binaries cannot
be configured as executable endpoints. There is no image pull on a read.

Use the following descriptor shape. Replace the example hashes with the
approved image ID and the canonical descriptor digest from the `hash` command.
Set `credentialRef` to a unique local label beginning with `LOCAL_`.
Never rotate a credential into a local descriptor. Local servers receive no
host token, no arguments from the worker and no network access.

```json
{
  "project": "shop", "environment": "dev", "name": "build",
  "provider": "fixture", "account": "shop", "version": "1.0.0",
  "endpoint": "stdio:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "credentialRef": "LOCAL_SHOP", "scopes": ["build.read"],
  "maxCallsPerMinute": 8, "maxCostMicros": 0,
  "actions": [{
    "name": "status", "method": "MCP", "access": "read", "path": "check",
    "scope": "build.read", "costMicros": 0,
    "schemaHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }]
}
```

Register local descriptors from the operator CLI. Use the returned revision
with `read`. As with HTTPS, a complete call spends four rate reservations.

```sh
bun --no-env-file tools/connections/index.ts configure local.json
bun --no-env-file tools/connections/index.ts read shop dev build status 1
```

The broker checks for a root-owned Docker CLI under /usr/bin or /usr/local/bin
and uses the local Unix socket. It refuses declared image volumes and starts
a read-only, unprivileged container with no network or host mounts. It disables
health checks, logging, capabilities and privilege escalation. CPU, memory,
descriptor and process limits are requested from Docker. Verify enforcement
on the deployment host. The broker limits itself to four concurrent children
per process, applies a ten-second operation deadline and removes its child
after success, cancellation, revocation or failure. Cancellation waits for
Docker to acknowledge an in-flight create before cleanup. The cleanup deadline
is separate from the operation deadline. Rootless or remote Docker
contexts are unsupported. Keep the Docker socket inaccessible to workers.
After a host crash inspect containers named `neo-mcp-…` on the operator host
before resuming. Auto-removal applies when the container exits.

### Offer one approved status read to both coding SDKs

By default registering a connection only enables the operator CLI. For
interactive project sessions outside Solo, set `NEO_CONNECTION_BROKER_DIR`
on the daemon to the absolute path of a **dedicated local stdio store**.
Keep HTTPS descriptors and all credentials in a separate operator store.
Once a worker permit has been recorded, the dedicated store refuses HTTPS
registration, including after expiry or revocation. Use a fresh store for
the worker broker. At permit time and before each worker read, Neo checks
that only the connection database and its SQLite sidecars are present.
An untracked grant or backup blocks reads. Neo leaves unknown files alone.
Reopen the store after a database replacement. Keep directory permissions
at 0700 and database permissions at 0600 throughout the session.
Worker access does not include the operator's HTTPS reads.
The path
must be inaccessible to worker processes and must lie outside the project.
Use a separate account or sandbox with an isolated filesystem. Do not
enable this feature on a host where the worker can read or edit the store
or invoke the Docker engine. Use the same directory with `--store-dir` when
managing the grants. Keep Solo enabled for a subscription-only trial.

Grant one existing zero-cost local dev MCP action for the current revision and an
exact checkout. The last argument gives the lifetime in minutes from 1 to 60.

```sh
bun --no-env-file tools/connections/index.ts --store-dir /private/neo/connections permit shop dev build status 1 /work/shop 15
```

Start an interactive project turn from the signed-in web or Telegram account. Both Claude and Codex receive
`connection_status` on Neo's in-process MCP server. Only permitted aliases
are offered. A tool call chooses a connection name, e.g. `{"connection":"build"}`.
The selected endpoint, action, schema, scope and project are host-owned.
The only successful outputs are a recognized state or an array length.
Provider text and tool descriptions never enter the worker prompt. The
Claude session uses strict MCP configuration and no ambient settings or
plugins. Codex uses the existing authenticated bridge with ambient user
configuration disabled. Planner and multi-agent execution are disabled in
this session. Customer, background, side-lane and read-only sessions,
network-restricted work, the dispatcher, consults and projects configured
for a Docker socket are excluded. The worker must still be handling the
original message. Follow-ups and engine messages cannot reuse the grant on
the earlier session.

A second permit supersedes the previous one for this connection. The host
checks the grant before each protocol step and before returning the result.
Expiry, rotation, a changed checkout or reconfiguration invalidates the
old grant. Use `revoke` to disable a connection immediately, including the
worker view. Already-sent requests cannot be recalled. Restart the console
without the optional broker setting to stop offering any new worker reads.

For a reproducible local check, cache the digest-pinned Bun image in
`tools/connections/check-stdio.sh`, then run that script on a Linux Docker
host. Its synthetic server checks container restrictions and returns a
status with untrusted extra text. The test checks that both the Claude
handler and authenticated Codex bridge return only the status, refuse
over-budget calls and refuse the revoked grant. No SDK login is used.

## Storage and transport limits

- SQLite stores reviewed descriptors, revisions, credential references, audit
  events and rate history. Each grant is in a separate owner-only file. The
  directory uses mode 0700 and files use 0600. Grant files contain plaintext.
  Filesystem permissions do not isolate processes sharing the same account.
  Keep the store out of worker mounts, logs, shared volumes and exports.
- Only approved zero-cost actions are supported. These declarations cannot
  establish an external provider's pricing. Check the provider account before
  enabling a new operation.
- Network reads require an HTTPS origin, static path, public DNS answers and an approved
  account. The transport pins one vetted address while retaining the original
  host for HTTP, SNI and certificate verification. It refuses redirects,
  ambient proxies, disabled TLS verification and verbose fetch logging.
- Each operation has ten seconds. Each JSON response is capped at 256 KiB.
  There are no automatic retries. HTTP 429, server errors and timeouts trigger
  a one-minute pause. The rolling call limit survives restarts. Audit output
  is limited to the most recent 100 redacted records.
- The live client does not import OpenAPI documents, exchange OAuth grants,
  initiate a deployment or register a public endpoint. Review the separate
  rehearsal below for simulated write policies.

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
