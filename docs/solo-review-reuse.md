# Reusing a clean review in Solo

An order can reach the same verification step twice, for example at a stop hook and again at settlement. Neo can skip the second independent model review when all the relevant inputs match. This applies to a feature order with a ready claim. Reuse is off by default.

Merge these settings into the operator configuration. Keep the project's existing verification mode and review requirements.

```json
{
  "solo": { "enabled": true },
  "verify": { "review": { "reuseInSolo": true } }
}
```

Solo reruns local checks, acceptance commands and applicable held-out tests for each verification. Projects need at least one successful, nonempty `envProbe` in their accepted checks policy for reuse. Choose commands that report the versions of the tools that actually build and test the project. Changing a policy still goes through operator approval.

For example, a project using Bun could include `"envProbe": [["bun", "--version"]]` in its checks policy. A failing, timed-out or truncated probe makes the review run afresh.

## What can be reused

The verifier remembers a fingerprint and the original ledger row ID for up to 200 orders in memory. It requires the same order, project, checkout, base and head commits, full diff, accepted policy, claim, acceptance items, toolchain output, provider settings and command results. It checks for a clean checkout and reruns enabled security scans. A failed check stops the review. Missing or incomplete security signals, policy drift, a dirty checkout or changed evidence prevent reuse.

Only a previous clean, recorded single review qualifies. A hit writes fresh verification evidence with `reusedFrom` pointing to the original verification. It adds no reviewer tokens and resolves no further findings. The model receives no private held-out results. Votes, sealed workspaces, captures, project rules loaded by the reviewer and explicit re-verification always bypass reuse.

To recover from an unexpected hit, set `verify.review.reuseInSolo` to `false` and explicitly re-verify the affected order. Restarting the daemon also clears the in-memory entries.

## Reproduce the comparison

```sh
bun --no-env-file test --timeout 30000 -t 'solo review reuse' ./tests/verify-hub.test.ts ./tests/verify-cfg.test.ts
```

The paired test uses temporary Git repositories, a real in-memory ledger and simulated commands and reviewer responses. Both arms verify the same five attempts in order. They cover an initial change, a duplicate, a private test failure, recovery and a new lockfile commit. Each runs all five private checks and ten public check and acceptance commands.

| Fixture result | Reuse off | Reuse on |
| --- | ---: | ---: |
| Verified attempts | 4/5 | 4/5 |
| Private failures caught | 1/1 | 1/1 |
| Reviewer calls | 4 | 3 |
| Calls per verified attempt | 1.00 | 0.75 |
| Input tokens | 480 | 360 |
| Output tokens | 100 | 75 |
| Cache reads in tokens | 160 | 120 |
| Cache writes in tokens | 32 | 24 |

Both runs produce the same SHA-256 for the ordered acceptance items, passing IDs and verdicts, `26c817f944c82ccd570fe617a9046d72df4b8c997de7f8d2bbde0726a78d277b`. The test compares the revision and policy hashes separately. Token counts are simulated. Savings in live work depend on how often an eligible review repeats.
