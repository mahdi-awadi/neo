# Email drafts and the Workspace planner

These are opt-in features of the development build. Neither is required by Neo Solo. The following settings apply to the daemon after an authorized restart.

## Customer email

Keep the existing gateway configured for the authenticated inbox. To choose Gemini for email drafts, set `NEO_GEMINI_EMAIL_MODEL` to an available Gemini text model ID beginning with `gemini-`, set `GEMINI_API_KEY` in the daemon's private environment and use `providers.customerWork` set to `gemini`. Solo blocks the API. Do not place keys in a project or browser.

1. Open Inbox in the console or use `/inbox` in Telegram. Receipt and viewing do not call a model.
2. Check the Gemini notice before selecting Draft. The request includes the sender, subject, plain email, drafting instructions, business signature and meeting link if configured, and the previous draft for revisions. API charges may apply.
3. Review the saved draft and edit it as needed. Sending still requires the separate approval flow. A failed request never switches providers or sends a reply.

While the inbox stays open, refreshing an unchanged message preserves unsent edits. If another surface changes the draft, the new version is editable and your earlier text appears separately for copying. Review the current version before sending. The earlier text is held only in this page. Reloading the browser or signing out clears it. A replacement draft in progress blocks sending an earlier version, even if an approval arrives during drafting.

Without the model setting, the existing operator-mediated draft flow remains in effect. The Gemini option does not change WhatsApp or voice handling.

## Finance and reminders

Enable `NEO_WORKSPACE=1` and `NEO_WORKSPACE_PLANNER=1`. Sign in as the operator and open **Workspace → Planner** using the calendar icon. The planner is shared across the operator's projects. Project and environment selection do not filter it.

- Choose **Reminder**, **To pay** or **To receive**, enter a description and due date, then add the entry. Amounts support USD, EUR and GBP with up to two decimals.
- The badge counts due and overdue entries in the browser's local calendar. The visible Workspace refreshes the badge every minute with the dialog closed. Open the dialog for dates and totals. No messages are sent while the browser is closed.
- **Mark done** closes the entry locally. No payment is made, and no transaction is verified. For a correction, close the incorrect entry and add the replacement. After an uncertain response refresh the list before entering the item again.
- The limit is 500 open records. Completed records remain in `data/planner.db`. Keep that file and its SQLite sidecars private and outside worker mounts. Include the planner explicitly in an authorized [SQLite backup](backup.md). The default history backup does not cover it.

## Local verification

From the repository root with dependencies installed, including the web app, Playwright Chromium and axe-core, run

```sh
bun --no-env-file test --timeout 120000 ./tests/gemini-email.test.ts ./tests/provider-router.test.ts ./tests/inbox-actions.test.ts ./tests/card-actions-kinds.test.ts ./tests/history-firewall.test.ts
bun --no-env-file test --timeout 120000 ./tests/planner.test.ts ./tests/dashboard.test.ts ./tests/project-dashboard.test.ts ./tests/workspace.test.ts ./tests/workspace-operations.test.ts
bun --no-env-file test ./tests/console-hardening.e2e.test.ts
bun --no-env-file test ./tests/planner-browser.test.ts ./tests/workspace-browser.test.ts
```

Check for zero skips. Tests use disposable data and simulated Gemini responses. See [ADR 0137](adr/0137-email-and-planner.md).
