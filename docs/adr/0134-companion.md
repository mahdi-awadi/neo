# ADR 0134. Bind a phone to one project and one short session

The optional phone client needs enough context to check progress and answer a routine question. Reusing the console cookie or exposing an SDK credential would let a stolen phone invoke unrelated operations. The normal authenticated console remains the only place to create or revoke device grants.

## Decision

Keep both features off by default. Enable `NEO_WORKSPACE=1` and `NEO_COMPANION=1` together on a private TLS console. Add `NEO_COMPANION_READ_ONLY=1` to keep summaries and disconnect available while blocking challenges and answers. Changing process environment normally requires restarting that console. Its in-memory grants then vanish. Use **Revoke all phones** to invalidate every pending code and phone immediately without restarting.

An operator with a valid admin session and CSRF token can request a single-use random code. It lasts at most 90 seconds. Exchanging it creates a random bearer grant bounded by both the issuing session's expiration and 15 minutes from code creation. Only hashes of codes, device tokens and challenges are retained by the server. The grant binds the admin, project name and digest of its checkout path. The engine rejects missing and ambiguous names, changed folders and revoked admin privileges. Pair again after changing checkouts. Logout alone does not revoke a device. Grants are process-local, so use one console process.

Device requests cannot use console cookies or browser origins. Keep secrets out of URLs, logs, proxies and screenshots. Return only the scoped summary and eligible ordinary choices. Filter out tainted, customer, structured, engine, parked, loop and worker-resuming decisions. The server rechecks the pending option, question, project, revision, verification identity and summary immediately before using the existing card action. A challenge is single-use, expires within one minute and cannot outlive its device. An interrupted submission should be resolved by reading the current state before another attempt. Revoke the device on loss or suspicion.

The native client prompts for device authentication before answering. The server can establish possession of a grant and a fresh challenge. It has no independent hardware attestation. A stolen bearer can answer eligible choices during the short grant lifetime. Use read-only mode for monitoring. A phone cannot approve deployment, change worker permissions, sign code, publish a release or answer a normal structured worker question through this route.

See [mobile setup and limitations](../mobile.md), [workspace](../workspace.md) and `tests/companion.test.ts`.
