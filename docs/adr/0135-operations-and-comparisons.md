# ADR 0135. Keep operations local and separate evidence from authority

## Decision

The authenticated workspace requests queue health, subscription safeguards, a recent pilot summary and the selected project's connections only when the operator opens **Operations**. A single SQL count and minimum creation time replace copying, sorting and decoding thousands of task bodies. The query includes every queued and retry row, even past the old sample size. Retry age includes previous waits. No new scheduler or background model call is required.

The pilot CLI keeps its private journal and account evidence off the wire. A deliberate snapshot command projects completed-pair statistics into a strict versioned record. The server accepts a private regular file owned by its account with no hard links or symlink components. Unknown properties, incomplete totals, future timestamps, expiry after five minutes and malformed files cause the summary to disappear. A snapshot is historical evidence. It cannot grant permission to use a subscription, approve a deployment or change a plan.

Connection settings require their own opt-in. The web surface can register a new dev-only definition with a single, zero-cost, read-only HTTPS action. It cannot replace another definition, register a binary, write credentials, grant worker access, or issue a provider request. Revocation requires the revision displayed to the operator. Both writes use the authenticated session, the console's CSRF policy and a bounded body. A new connection starts without credentials. The operator supplies credentials only through the separate CLI. Do not share that store with worker processes. The isolated SDK tool has a separate policy in [ADR 0136](0136-scoped-mcp-status.md).

## Evidence and limitations

- The backend tests cover cross-project requests, production writes, unexpected fields, paid operations, replay, token disclosure, invalid summaries and stale revisions. Real browser checks add and remove a definition in English and Arabic without any provider requests.
- The recovery drill compares equivalent queue observations on a warm, generated ledger. It then authenticates and restores a frozen snapshot and compares every queued row. Timings on temporary storage are useful for finding local regressions. They cannot establish provider speed, disk durability or the recovery time of a real host.
- Development receipts inventory the checked source revision, workspace files, Expo bytecode, dependency scan and software bill of materials. They are unsigned. They provide neither store readiness nor release authorization.
