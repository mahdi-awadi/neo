# Private support intake

Support intake extends the existing customer inbox. The private SQLite store journals each authenticated email or WhatsApp handoff before the caller acknowledges it. Email uses the gateway's inbound envelope. WhatsApp uses the gateway's conversation handoff summary, and coverage depends on when that handoff fires. The gateway forwards the signed inbound Twilio message ID, when present, for each WhatsApp handoff. This deduplicates identical support receipts. Gateway execution and customer replies follow their existing paths. A handoff without a message ID is an independent receipt. The Go gateway forwards text and metadata today. A sender using the authenticated intake format can include bounded media, and an operator can attach locally obtained screenshots and videos after assigning the case.

All gateway deliveries enter the unassigned queue. The operator assigns the case to a current project and checkout with an opaque customer ID. Confirmed priority and age determine the queue order. Suggestions use short English and Arabic cues for bugs, feature requests, operational incidents and questions. Ambiguous messages remain pending for operator triage. The private report records source references, owner, impact, expected and observed behavior, reproduction steps, a synthetic fixture reference and the next action. Staff proposals remain pending for operator confirmation. Tests and reproduction run through the existing engineering workflow with independent fixture data.

A stable delivery key covers the trusted route, channel, sender, recipient and upstream ID. The content digest also covers ordered attachment digests and MIME types. An exact replay returns its existing receipt. A changed payload under the same key is retained in a separate unassigned conflict case and invalidates acceptance and approvals on the original. The operator can group reports for the same confirmed intent, customer, project and checkout. Each request retains its own source and response obligation. A shared engineering reference can serve cases for different customers while their source data stays separate.

The operator can adopt an untouched historical inbox row. Generic Inbox get, list, draft, edit, delete and send paths exclude managed rows, including after feature disablement and restart. Legacy action claims prevent adoption while a send is pending. A legacy send interrupted before recording its outcome stays held for operator reconciliation. Legacy ingest refuses a known managed upstream ID after disablement. A handoff without an upstream ID has no stable linkage across a change in intake mode.

## Media

An authenticated intake JSON attachment has the shape `{"name":"capture.png","mime":"image/png","base64":"..."}`. Limits are four attachments, 2 MiB per image, 8 MiB per video and 12 MiB of decoded data per request. The same cumulative limit applies to operator attachments. The streamed JSON cap includes base64 and bounded envelope overhead.

The extension, declared MIME and file signature must agree. Metadata and bytes are stored in the inbox database, keyed to a request and exposed to authorized downloads by opaque ID. Downloads use attachment disposition, octet-stream, no-store and nosniff. Signature validation identifies supported types. The system keeps each attachment opaque throughout intake and retrieval. Backups and restores of the inbox database include the media. Treat the database and its SQLite sidecars as private operator data.

## GitHub issue intake

An operator can import one settled, fresh development issue fact from a protected Phase 4 monitor manifest.

```bash
bun --no-env-file tools/support/intake.ts import-issue \
  /protected/operator/monitor.json issue-alias /protected/operator/inbox.db
```

Use a private existing inbox database outside the configured worker tree and connection directory. The monitor CLI and inbox database must live within an operator-controlled filesystem boundary. Shared-UID or host-equivalent workers require actual host or mount isolation before handling customer data. Filesystem modes and application authorization alone do not provide isolation against those workers.

The command checks the manifest, checkout and local HEAD, enabled and current grant, Solo state, settled checkpoint and exact stored GitHub issue fact. The protected command checks grant readiness locally. It issues no requests to GitHub and writes only to the private inbox. The record contains the scoped repository and issue number, observed time, pinned checkout revision and evidence digest. A refresh deduplicates by project, checkout, account, repository and issue number. The stored reference is historical. A closed issue leaves case acceptance pending.

Support contents stay outside dispatch, worker prompts, project files, notifications and history. The managed intake path uses no model. Outbound communication requires a separate authorized workflow. Test fixtures cover synthetic inbox channels, opaque PNG/WebM bytes and a simulated monitored GitHub response.

Adoption preserves the delivery identity when the legacy row contains an upstream ID. A retry of the same content returns the adopted receipt. Changed content under the same identity reopens the original case and creates an unassigned conflict. Earlier unique adoption records acquire the canonical digest on their next matching delivery. If historical records already contain competing receipts for the same identity, Neo holds the delivery for operator reconciliation and retains the records.
