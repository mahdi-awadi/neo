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
| scope | environment dev, ownWork true, approvalRef, paidRoutesOff true, isolatedCopies true, reservePct as a fraction, allowed providers and validUntil UTC |
| task, evidence | Unique anonymous reference codes, one for the task and one for each arm |
| baseline, contract | Full starting Git commit and SHA-256 of the agreed acceptance checks |
| model, verified | Matching model identifier and the independent test result as a boolean |
| activeMinutes, elapsedMinutes | Hands-on work including review and corrections, and end-to-end elapsed time including waiting |
| extraUsd, incidents | Incremental charge and safety incident count in each arm, including explicit zeros |

A review returns code 0 only for a sample ready for human review. Pending or held samples return 1. Malformed input returns 2. Retain failures. The ten-project threshold uses 30 or more complete pairs and at least 20 joint successes. Median active minutes on joint successes must fall at least 30% without a lower overall verification rate. Any extra spend or incident stops the trial. Check actual invoices across comparable billing periods before claiming cash savings. An empty template is deliberately pending.
