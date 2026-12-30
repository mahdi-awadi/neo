# Support cases

Neo's Inbox has an opt-in case queue for project-linked email, WhatsApp handoffs, screenshots, videos and issues imported from the protected GitHub service monitor. It reuses the ordinary Workspace task, wizard, verification and operator acceptance process for engineering. [Private intake and issue import](support-intake.md) covers receipt handling, duplicate delivery, media bounds and the import command.

## Configure

Set `NEO_SUPPORT=1` in the daemon's private `.env`, or set `support.enabled` to `true` in the operator's `config.json`. Both default to off. Configure the existing Inbox bearer through `INBOX_INGEST_SECRET` (or its existing `AGENT_INGRESS_SECRET` fallback) and set the trusted gateway's corresponding secret. The accepted email and WhatsApp gateway handoffs go to the private case queue. Voice handoffs and untouched legacy messages remain available in the existing Inbox. Previously managed messages stay fenced from legacy actions when the case queue is disabled.

Keep `data/inbox.db` and, when staff access is enabled, `data/support-access.db` and their sidecars in the daemon's private persistent data volume. Give workers separate filesystem authority from that operator data when enabling the queue for real customer data. A file mode cannot separate a worker that shares the daemon's UID or has root or Docker-equivalent access. Use only synthetic data in that deployment arrangement. Support case records and media require the same protected backup and retention treatment as other customer data.

For optional access grants, also set `NEO_SUPPORT_STAFF=1` or `support.staff` to `true`. The operator issues a bearer capability for an opaque employee UUID, one role and one case. It lasts 1–60 minutes. Deliver the capability privately through an approved channel and retain its grant ID for revocation. The API accepts it only on the dedicated staff route. Its hash, scope binding and expiry persist across restart.

Operational recovery evidence requires a separate project policy. For each eligible project, set `support.recoveryPolicies.<project>` to the absolute path of its protected [operations evidence policy](operations-evidence.md). This requires the isolated operator read boundary from that policy, a policy targeting the running engine's own ledger, and protective filesystem isolation from all workers. The check uses the monitor's stored observations in read-only mode. Leave this setting absent in a shared-UID or shared-authority installation. The case can display development proof while operational recovery remains pending. The recovery status names the observed environment, deployment receipt and observation time.

## Work a case

1. Open **Inbox → Support**. The queue ranks by confirmed priority and age. Choose an unassigned case and supply a canonical project and opaque customer UUID. Operator-approved issue imports already have a project binding. Check delivery conflicts and group duplicate reports only after confirming the same customer, checkout and defect or intent. Every request remains separately attributable.
2. Confirm classification, owner, priority and the private report. Use synthetic inputs for any reproduction. For engineering, independently write the objective and criteria in Workspace, then link that task ID before verification. Owner and priority must match the report. A bug or incident links a bug task. Select the affected development or production environment before linking an incident. The link freezes this target until an operator reopens and clears it. A feature request links a feature task.
3. Review the current proof in the case. Development verification requires the matching task's changed ready revision and exact accepted checks. Bugs also require the actual regression assertion failure at base, matching passing head checks, and independent review and tester receipts. An incident additionally requires observed recovery in its frozen environment. Simulated evidence or evidence from a different environment leaves recovery pending. For a question, write and accept a reviewed answer in the case.
4. Stage a manual reply for each applicable request. Review the exact version and recipient, then approve that version separately. Approval is a private review record for manual handling. Editing the reply, changing evidence or reopening the case requires another review. The case queue has no outbound transport.
5. The audit shows counts, open age, conflicts, recorded approval obligations and actions by opaque actor ID. The case view rechecks engineering and recovery evidence on demand. Counts reflect the stored review state and may include records whose proof has since expired. Review the current case before relying on an approval.

Staff viewers see the assigned project's case classification, source IDs, channels, receipt times and media counts. A triager may propose triage and draft text through the scoped API. The operator reads each proposal and explicitly confirms or stages it. Contact details, request text, downloads, engineering evidence and the operator console require the operator session.

## HTTP surfaces

The normal console cookie and `X-Neo-CSRF` header authorize POST requests under `/api/support`. Use same-origin JSON. Every case mutation requires the exact displayed integer `revision`. A stale revision returns `409` and leaves the draft or form values in the browser until the operator reloads.

| Method and path | Request or result |
| --- | --- |
| `POST /inbox` | Trusted gateway bearer and the existing email/WhatsApp JSON shape. The receipt returns `id`, `caseId`, and `status` of `new`, `replay` or `conflict`. Conflicts return `409` and are stored for review. |
| `GET /api/support/cases` | Ranked queue with bounded `limit` and an opaque `cursor`. |
| `GET /api/support/cases/{caseId}` | Private case, exact outcome and paged source requests. |
| `POST /api/support/adopt` | `{inboxId}` for an untouched existing email or WhatsApp row. |
| `POST /api/support/cases/{caseId}` | `assign` with `project, customerId`, `triage` with `triage`, `group` with `duplicateId, duplicateRevision`, or `link` with `taskId`. |
| Same case POST | `accept` with `answer` or the displayed `evidenceDigest`, `stage` with `requestId, body`, or `approve` with `requestId, version, digest, acceptanceDigest`. |
| Same case POST | `reopen` clears review and approvals. Optional `unlink: true` also clears the task reference so a subsequent repair can be linked. |
| `POST /api/support/cases/{caseId}/media` | `attach` with `revision, requestId, media`. Every media entry contains `name, mime, base64`. |
| `GET /api/support/cases/{caseId}/media/{mediaId}` | Scoped attachment-only download with no caching. |
| `GET /api/support/audit` | Aggregate case and grant counts without request or draft text. |
| Case POST `grant` | `revision, subject, role, ttlMinutes`. Returns the token once and an opaque grant ID. |
| `POST /api/support/grants/revoke` | `{id}` of the grant. |
| `GET /support/staff/{caseId}` | Bearer only. Assigned case summary and paged source references. |
| `POST /support/staff/{caseId}` | Triager bearer only. `propose-triage` with `revision, triage` or `propose-draft` with `revision, requestId, body`. |

Local tests use disposable source checkout and Inbox data, a scripted app fixture and local Chromium. Existing production routing, external messages, staff time savings and actual recovery require separate evidence.
