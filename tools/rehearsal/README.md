# Local shop rehearsal

Run these fixtures from the repository root with Bun and Git. The optional output directory holds only synthetic data. Use a fresh directory, since a new run replaces any proof files with the same names.

```sh
export NEO_REHEARSAL_DIR="$(mktemp -d)"
bun --no-env-file test --timeout 30000 ./tests/product-rehearsal.test.ts ./tests/promotion-rehearsal.test.ts ./tests/operations-rehearsal.test.ts
NEO_CHANGESET_HARNESS=1 bun --no-env-file test --timeout 30000 ./tests/changeset-harness.e2e.test.ts -t N25
```

| File | What to inspect |
| --- | --- |
| `product.json` | The accepted API consumers, old versions, resources, test names and environment permissions. The default is dev. |
| `compatibility.json` | The real Git revisions, verification IDs and compatibility results before and after the Android retry. Web can proceed. The old iOS client fails the removal checks. |
| `promotion.json` | One pinned image, separate verification records and approvals for dev, staging and prod, and both health windows. |
| `promotion-refusals.json` | Each invalid input and the check that stopped progression. |
| `promotion-recovery.json` | A changed digest, a failed migration followed by forward repair, and a separate rollback to the previous image. |
| `operations.json` | Snapshot and restore time, checked tables, task counts, a scheduler restart in the same minute and redacted alerts. |
| `release-channels.json` | Mock staging, Play internal and TestFlight choices. An unhealthy sample streak stops the rollout, disables the new field and leads to forward fixes. Each simulated fix needs its own tested revision, digest and channel approval. Reusing the prior approval or test results, skipping staging or removing the simulated signature blocks it. |

The mobile clients are contract fixtures. Neo cannot observe adoption in the app stores. The runner records those cells as unchecked even after simulated release confirmations. The verification hub checks explicit revisions separately. The rehearsal selects **keep both** and leaves the expanded API as the simulated live revision. The removal commit remains isolated in the temporary fixture.

The promotion test uses the deployment state machine, health judge, in-memory ledger and SQLite. The host jobs, probes, scan reports, SBOM, provenance and operator decisions are simulated. A hash detects changes to approved inputs. It provides no authentication. These helpers have no daemon integration, credentials or ability to deploy.

The restore drill freezes three synthetic tasks before taking a compressed ledger snapshot. It wraps the snapshot in AES-GCM with an ephemeral key, checks tamper rejection and restores into a fresh directory. Recovery timing runs from decryption through reopening and reading the queue. The local test budget is 30 seconds with zero lost tasks. Production objectives, key management, host cost and store fees remain open. The normal backup configuration is unchanged. The mobile fixtures simulate build identity and compatibility without compiling, signing or distributing apps.
