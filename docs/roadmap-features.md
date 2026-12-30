# Email drafts and Workspace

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

## Project lifecycle wizards

Enable `NEO_WORKSPACE=1` and open **Workspace → Project wizards** in Development. The entry is available before the first project exists. Choose New project, Import, Feature, Bug, API, Security, Migration or Release. Existing-project choices come from canonical repositories directly under the configured `workRoot`. Linked worktrees must use their primary checkout. New project names use lowercase letters, digits and hyphens.

1. Save and close to resume the draft later. Import uses scoped catalogue and registry labels, local file inventory, and recognized stack and runner markers. Rescan updates observations and preserves corrections. A Release draft takes its candidate from the checkout's observed Git HEAD. Commit a local candidate through the ordinary project workflow before reviewing a release.
2. Review exact paths and file contents. **Prepare** creates the listed files locally and registers an approval plan. Generated documents live under `docs/neo/<draft-id>/` and plans under `plans/neo-<draft-id>.md`. For New and Import, the review also includes catalogue and checks proposals. Existing files are kept and proposed changes appear beside the generated documents. The development Compose template needs a locally built image in `NEO_DEV_IMAGE`.
3. Use **Approve & build** separately. The existing card queues a main-lane order with the agreed work kind and required human criteria. Workspace uses the existing policy, verification and human acceptance evidence before marking a linked task verified.
4. If the review becomes stale, reopen the draft and rescan before preparation. After preparation, drop the stale plan and choose **Revise** to create a fresh draft. Dropping archives only the exact reviewed plan file when safe. Operator-edited files stay in place.

A prepared draft can be reopened after a lost response. If file publication was interrupted, retry the same review. Exact already-written files can be recovered in place. If the checkout or files diverged, the wizard stops and keeps both its recovery record and any written files. An interruption between directory creation or Git initialization and its identity checkpoint may need manual inspection of the directory before proceeding.

The resume list holds up to 128 current and recent drafts and archives the oldest closed entry when full. Archived drafts remain addressable by ID. If every entry is open, creation returns a capacity conflict. Plan approval authorizes scoped local implementation. Publishing, deployment, production credentials and spending still use their own authorization.

See [ADR 0177](adr/0177-workspace-lifecycle-wizards.md).

## Local verification

From the repository root with dependencies installed, including the web app, Playwright Chromium and axe-core, run

```sh
bun --no-env-file test --timeout 120000 ./tests/gemini-email.test.ts ./tests/provider-router.test.ts ./tests/inbox-actions.test.ts ./tests/card-actions-kinds.test.ts ./tests/history-firewall.test.ts
bun --no-env-file test --timeout 120000 ./tests/planner.test.ts ./tests/dashboard.test.ts ./tests/project-dashboard.test.ts ./tests/workspace.test.ts ./tests/workspace-operations.test.ts
bun --no-env-file test ./tests/console-hardening.e2e.test.ts
bun --no-env-file test ./tests/planner-browser.test.ts ./tests/workspace-browser.test.ts
```

Check for zero skips. Tests use disposable data and simulated Gemini responses. See [ADR 0137](adr/0137-email-and-planner.md).

## Portfolio delivery

In Workspace, edit a development roadmap task to select a delivery specialist and requested size. Automatic selection follows the work kind. Documentation defaults to quick, ordinary work to standard, and migrations to big. A higher requested size, forced provider size and sensitive-change guard still apply. The task editor keeps the accountable owner separate from worker routing. A delegated task's saved contract stays fixed through queue retries and handoffs.

Open a linked task to check local verification, PR feedback, the reported CI attempt, merge revision, release artifact and observed service health. These fields use exact, existing receipts. A new merge revision needs its own checks. The release view keeps observed task behavior unknown until there is evidence of the agreed behavior on that released revision. A CI workflow, deploy job or health response alone supplies no such evidence. This view has no publication, merge, deployment or approval controls.
