# Solo pilot

## Run the ten-project fixture

Use the repository checkout with Bun, its frozen dependencies and Chromium for Playwright already installed. The test starts a short-lived loopback console with its own fake worker and ledger. It exercises two competing browser tabs in English and Arabic at desktop and phone sizes. No credentials or project access are necessary.

```bash
bun --no-env-file test --timeout 30000 ./tests/console-solo.e2e.test.ts
```

Set `NEO_SHOTS_DIR` to a private output directory to save four screenshots and one transition record per case. The four browser cases must actually run. A missing executable skips them. The demo provides simulated usage timestamps, fake project labels and decisions. It does not measure provider speed.

For a hands-on session, run the loopback demo on a trusted development machine and open the one-use URL it prints. Keep that URL private. Select **Projects**, answer P01, refresh and check that P02 still needs its own answer. Choose `ar` for Arabic. Stop with Ctrl+C.

```bash
bun --no-env-file tools/console-demo/serve.ts --solo en
```

## Prepare a private trial

The [solo profile](adr/0130-solo-subscription-launches.md) is off by default. After checking account eligibility and disabling paid extra usage, use the protected local configuration. Set only the providers actually checked. A placeholder or expired value keeps that route closed.

```json
{
  "solo": {
    "enabled": true,
    "overageDisabledUntil": {
      "subscription": "<UTC expiry for the checked Claude account>",
      "codex": "<UTC expiry for the checked ChatGPT account>"
    }
  },
  "claudeAuth": { "mode": "subscription" },
  "providers": { "ownWork": "subscription", "customerWork": "gemini" },
  "subscriptionInteractiveReservePct": 0.2
}
```

Use an ISO UTC timestamp ending in Z. A login or a recent token count alone cannot confirm these settings. Recheck on account changes. Configuration takes effect on daemon boot. No restart or change to a running installation is part of this demo. The existing `usage.plan.read` setting is optional and remains off by default. Without sufficient live measurements, background work stays paused. Accounting for direct Claude sessions requires the existing [direct meter](usage-meter.md). Direct Codex figures are unknown.

## Compare matched runs

Use anonymous codes. Store trial files outside Git. An approved scope must identify the exact dev repositories, provider accounts and expiry. Keep the alias map and evidence private. The review utility only checks records. It has no capability to grant consent, start workers or inspect a repository.

```bash
umask 077
bun --no-env-file tools/pilot/review.ts template 1 > "$HOME/neo-pilot-one.json"
bun --no-env-file tools/pilot/review.ts review "$HOME/neo-pilot-one.json"
```

Use separate files for cohorts of 1, 3 and 10 projects. Carry earlier pairs forward, ensuring their scope remains valid. Record three fresh tasks per project with alternating order. The per-pair provider must be `subscription` or `codex`. Each arm starts from an isolated copy of the same commit, uses the same model and is judged against the same preselected tests without sharing the other answer.

| Field | What to record |
| --- | --- |
| scope | environment dev, ownWork true, approvalRef, paidRoutesOff true, isolatedCopies true, reservePct as a fraction strictly between 0 and 1, allowed providers and validUntil UTC |
| task, evidence | Unique anonymous reference codes, one for the task and one for each arm |
| baseline, contract | Full starting Git commit and SHA-256 of the agreed acceptance checks |
| model, verified | Matching model identifier and the independent test result as a boolean |
| timingSource | One value per pair, chosen before either run. Use `human` when the operator times both arms, `assistant` for assistant-supervised runs, or `unknown` when uncertain. |
| activeMinutes, elapsedMinutes | Hands-on work including review and corrections, and end-to-end elapsed time including waiting |
| extraUsd, incidents | Incremental charge and safety incident count in each arm, including explicit zeros |

A review returns code 0 only for a sample ready for human review. Pending or held samples return 1. Malformed input returns 2. Retain failures. The ten-project threshold uses 30 or more complete pairs and at least 20 joint successes timed by a human. Median active minutes on those joint successes must fall at least 30% without a lower overall verification rate. Any extra spend or incident stops the trial. Check actual invoices across comparable billing periods before claiming cash savings. An empty template is deliberately pending.

The terminal reports include `projectComparisons` for each anonymous project. `jointPasses` counts pairs where both arms passed. `timedJointPasses` counts the subset timed by a human. `medianMinutesSaved` is the median of direct minus Neo active minutes across that subset. Negative values mean Neo took more hands-on time. A null value means there are no qualifying measurements. The overall 30% decision still compares the two cohort medians.

## Record a trial from the terminal

Use `tools/pilot/trial.ts` when you want Neo to time both arms and keep the evidence across sessions. The earlier `review.ts` accepts existing summaries. The recorder adds consent, a separate operator review, invoice and release checkpoints. Neither command runs the work. The recorder has no project reader, queue, provider client, login, deployment or payment capability.

Use an owned private directory outside the checkout. The journal contains private identifiers and measurement evidence. Share only the aggregate status after reviewing it. Start in a clean shell without API credentials. All timestamps use ISO UTC with a trailing Z. Use references to evidence kept separately, never passwords, tokens, raw invoices, private prompts or customer data.

```bash
umask 077
pilot() { bun --no-env-file tools/pilot/trial.ts "$@"; }
trial_dir="$HOME/neo-private-trial"
pilot init "$trial_dir"
pilot draft "$trial_dir"
```

The last command prints the name of a private JSON draft. Edit the indicated file under the trial directory. Blanks and nulls require actual evidence unless otherwise noted. A draft grants nothing. The next two commands record the event and prepare the next draft.

```bash
pilot record "$trial_dir"
pilot draft "$trial_dir"
```

Repeat this pair as you work. `draft` preserves an existing draft and fills in only previously supplied facts, the expected arm and the next project slot. To inspect a field or an allowed value, use `pilot schema begin` with the event name you need. You can submit your own private file using `pilot record "$trial_dir" "$trial_dir/another-event.json"`. Use `pilot status "$trial_dir"` for the current aggregate.

### Consent

Start with P01 in a dev checkout you own. Obtain explicit approval **before** reading a repository, checking an account or running a task. Record the approval reference and operator code. Record SHA-256 identifiers of the exact approved repository and dev checkout in the private alias map. Use those two digests as `repo` and `checkout`. Use short unique reference codes containing letters, digits, hyphens, underscores or dots for evidence and accounts.

Include one route entry per approved provider. Use `subscription` for Claude and `codex` for ChatGPT. Record the operator's current provider terms check, account evidence, `entitlement` of `confirmed`, disabled paid routes and an expiry for that confirmation. For each unused provider supply a reason code in `skipped`. Use an empty skipped array when both providers are approved. Use a reserve fraction between 0 and 1. Unknown terms, unconfirmed billing, customer work and non-dev targets stay outside the trial. The tool checks what the operator supplied. It cannot attest to an account or authenticate an operator.

### Plan and time each pair

1. Before either arm starts, record a fresh task ID, provider and exact model, the starting Git revision and the SHA-256 of the fixed acceptance contract. Set `timingSource` on the plan. It applies to both arms and cannot be changed in a begin or end event. Classify the scenario as `normal`, `failed-build`, `question` or `handoff`. Select the same task and checks for both arms. Keep each arm's answer hidden from the other.
2. Prepare the `begin` draft for the expected arm, alternating the starting arm per project. Confirm the recorded identities and use a fresh disposable copy ID. Record actual available headroom as a fraction and its UTC check time within five minutes of starting. Missing headroom or an exhausted reserve means stop. A key variable in the recorder shell also blocks the timer. Independently check the actual worker shell.
3. Record `begin` immediately before starting the authorized work manually. The stopwatch is now running. Include hands-on review and correction time. Stop the active clock during waiting or breaks with `pilot pause "$trial_dir" waiting`. Other reasons are `interrupted` and `break`. Use `pilot resume "$trial_dir"` to resume. Pause and resume create new journal entries, so request the next draft again afterward.
4. Record `end` with the preselected checks' independent result and a distinct proof ID. Include actual incremental USD and safety incidents, including explicit zeros. Use a positive observed token count or null if unmeasured. For a question, enter the project that actually received the answer. A crossed answer stops the trial. A failed check belongs in the journal.
5. Complete the other arm using a fresh copy. Repeat for at least three unique tasks per project. Failures remain in the verification denominator. Timing medians compare only jointly verified pairs. A provider total is unknown if any included token measurement is missing.

Only jointly verified pairs with an explicit `human` timing source contribute to active medians and the active-time reduction. The report counts them as `timedJointPasses`. A missing source in an older journal counts as `unknown`. Keep the original journal intact. Assistant and unknown pairs still count towards verification, elapsed time, cost and incident checks. The worksheet labels the source and leaves active minutes blank for these pairs. If the ten-project evaluation reports `insufficient_human_timing`, collect additional approved, human-timed pairs before a final review. The one-project and three-project reviews still accept verification evidence without a human timing claim.

The journal timestamps each submission using the local clock. Its linked checksums detect accidental edits and reordering. They do not authenticate a hostile writer. A pending or invalid pair cannot approve expansion. To stop immediately, use `pilot stop "$trial_dir" operator`. Other stop reasons are `charge`, `incident`, `crossed-answer` and `unknown`. This closes the local trial. Stop any actual work separately. Preserve the journal and use a new directory for a fresh authorized trial.

### Review and expansion

Review failures, outliers and quota use privately. A `review` result makes the sample eligible for a human decision. Record `proceed` or `hold` with the signed review reference. For a new cohort, `nextScope` must match the next approval reference. Keep prior identities fixed when moving from 1 to 3 to 10 projects. At 3 projects cover a failed build, human question and direct handoff. At 10 projects reconcile actual billed extras for every used account before the final decision. The same numerical thresholds as the comparison above apply. Any incremental charge or safety incident stops the trial.

An explicit final decision opens only the evidence log. It cannot authorize release by itself. Keep release approval separate from subscription decisions.

| Evidence event | Operator action |
| --- | --- |
| `authorize` | Obtain fresh approval for a specific canary, target, revision and downstream effect. Record the unique reference within five minutes, expiration, latency and backlog ceilings, monthly spending limit and complete cost estimate. |
| `health` | After a separately authorized rollout, check the actual running revision, errors, latency, backlog and available quota. Record a fresh observation and proof. A wrong revision, any errors, crossed limits or exhausted reserve calls for recovery. |
| `invoice` | For each used provider compare one complete calendar month before the canary with one complete calendar month after it. Use UTC periods in YYYY-MM, distinct private proof IDs (case-insensitive across health readings and invoices), actual total USD and counts of verified output on comparable work. All providers must use the same periods and workload. Enter invoice totals and the spending limit in USD with up to six decimal places. |
| `operating` | After the last provider invoice, enter actual operating expenses for both months once. The target, revision, workload and periods must match. Use separate proof references for the two months. |
| `authorize` | Reconfirm the canary and current health once billing evidence is available. An expansion requires an additional fresh `expand` approval for exactly the reviewed target and revision with unchanged limits. |
| `revert` | Record the current grant reference and operator. Separately pause expansion and follow the authorized recovery plan. |

Before the first canary, include an `estimate` in the authorization. Enter monthly USD for all providers together in `providersUsd`, hosting and cloud services in `cloudUsd`, Google Play in `playUsd`, Apple distribution in `appleUsd` and remaining expenses in `otherUsd`. Include a `proof` reference to the inventory. Keep the same estimate, proof and limits on later approvals. An unknown amount stays blank and blocks the event. Use zero only when you have established no cost for that category. The approved budget covers the sum.

For each of `operating.direct` and `operating.neo`, the draft carries the matching period. Enter the four non-provider categories and a proof. Provider totals come from the invoices. Count each charge once, in the month it was paid. Review annual fees separately if a monthly comparison would be misleading. For example, a $15 provider reduction alongside $16 more in hosting costs produces no savings.

Use `pilot schema authorize` and `pilot schema operating` for the exact fields. The new estimate is required for every release authorization. Journals that have not reached release authorization are unchanged. A sealed historical authorization without an estimate puts the journal on a read-only hold with reason `legacy_release_costs_missing`. The comparison worksheet remains available. Later historical release rows are checked for integrity and excluded from release decisions. Never edit a sealed journal.

Give each health reading, invoice and operating cost comparison a fresh proof reference. References from earlier trial arms and account reconciliations cannot be reused, even with different capitalization.

After the operating comparison, the next draft requests a new canary approval even if the previous one is still valid. Its approval time must be at or after the operating comparison entry. Expansion approval must follow the recording of the current health check. Record a health observation for that new reference before reviewing expansion. A gap of more than five minutes between a health observation and the next recorded check ends the expansion decision. Healthy readings can return the log to review, where the operator must decide again.

The private status shows `monthlySpendUsd` for direct use, Neo and the approved budget after all bills are recorded. The Operations snapshot omits those totals and requires a marker that operating costs were included for any positive savings figure. The release summary reports a cash reduction only when comparable verified output holds for every provider, paid totals fall and spending stays in bounds. A null value is no evidence of savings. Fresh health expires in five minutes. No journal operation can roll out code, recover a service or alter a subscription.

Exit code 0 means the command succeeded, even for a pending observation. Check the separate pilot and release decisions. A hold or revert returns 1. Invalid or refused input returns 2. Private directories require mode 0700 and files 0600. If the process crashes while writing, preserve the directory, verify that no writer remains and remove only the stale `writer.lock` before retrying.

See [local schema and correction reviews](solo-learning.md) for the separate, opt-in learning commands.

## Private comparison exports

After recording real observations, run either export under the same private directory policy as the recorder.

```sh
bun --no-env-file tools/pilot/trial.ts sheet "$trial_dir"
bun --no-env-file tools/pilot/trial.ts snapshot "$trial_dir"
```

The first command writes `pairs.csv`, a private spreadsheet with one row per completed pair. It includes provider, project alias, scenario, order, both active and elapsed times, verified outcomes, token observations if available, extra spend and incident counts. A blank token cell means unknown. Only completed pairs appear, including failed outcomes. The output does not contain account names, task text, repository paths, copy identifiers, individual evidence or access tokens. Keep the original journal for reconciliation.

The second command writes `summary.json` for the [Operations panel](workspace.md#operations). Set `NEO_TRIAL_SUMMARY` to its absolute path on the operator console only. The read model contains provider-level aggregate medians, paired counts, review status and observed savings if established. Operations shows the human-timed joint pass count for each provider with observations. It hides active medians when the count is zero or an older snapshot omits it. A stale, missing or unsafe file displays no figures. Recreate the snapshot and reopen Operations to refresh it. The display lasts at most five minutes. Review and expansion summaries expire earlier if the canary, health evidence or expansion approval expires, including while Operations remains open. Regenerate older review or expansion snapshots without a deadline.

Neither command starts a worker, reads a project, contacts billing, records consent or changes your account.
