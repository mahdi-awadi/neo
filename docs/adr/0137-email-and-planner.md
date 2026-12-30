# 0137 · Customer email drafts and the operator planner

Accepted for local development on 2026-12-18. Both features default to off.

## Customer email

The gateway already authenticates to `POST /inbox`. Receiving and reading email must stay free of provider calls. Use the existing operator Draft card and review flow. The daemon setting `NEO_GEMINI_EMAIL_MODEL` selects a Gemini model for email drafting on both surfaces. A separate setting avoids accidentally switching on a paid transport when a gateway already uses Gemini.

Only the email adapter can invoke the new route with a customer order. Its only result is plain draft text. The route checks Solo mode, customer provider, key and model. The adapter sends one bounded request to [Gemini generateContent](https://ai.google.dev/api/generate-content) with no tools or SDK session. The trusted code stages the result in the customer inbox after checking that the item is still awaiting the same draft version. No order goes to the project ledger or worker history. A failure restores the earlier status without a provider fallback. An operator must still review and approve Send.

The existing optional operator-mediated company draft and the sandbox for gateway briefs retain their separate policies. An email draft gives neither path permission to execute a customer instruction.

## Operator planner

Workspace already supplies the project board and the console dashboard. One private, cross-project planner keeps outstanding amounts and reminders out of project, mobile, service, worker and pilot data. Use SQLite like the other operator stores. Its HTTPS-facing routes require the existing admin session and state changes require the console CSRF checks. No external financial service, push notification, payment operation or background model is involved.

Store exact positive integer cents for USD, EUR and GBP. Compute outstanding totals for each currency and direction separately. The 500 active records and maximum 99,999,999.99 per entry keep sums within JavaScript's safe integer range. The browser interprets calendar dates in its local time zone. Matching active submissions with one ID are idempotent. Completing an entry removes it from the outstanding list while retaining its private record and preventing replay.

The dashboard is a reminder surface while open. A server scheduler with outbound delivery would need separate channel, recipient and permission choices.
