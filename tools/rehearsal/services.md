# Offline service evidence

Run the synthetic examples from the repository root. Omit the environment variable to skip writing proof files.

```sh
export NEO_REHEARSAL_DIR="$(mktemp -d)"
bun --no-env-file test ./tests/connector-evidence.test.ts
```

| File | What to check |
| --- | --- |
| `services.json` | Eight sample subjects with a pinned account, project, environment and revision. Each has one simulated read permission. |
| `service-refusals.json` | GitHub and Meta examples reject tampered signatures, mismatched subjects, stale revisions and out-of-window dates. |
| `service-rollout.json` | A Google Play release remains halted when an older staged event arrives late. |
| `service-incidents.json` | Eighty Sentry events form one incident. Only a fresh, open Linear issue for the same release and fingerprint is linked. |

Each replay accepts at most 128 records in 16 batches. A record must be smaller than or equal to 32 KiB and less than five minutes old. GitHub and Meta examples use a synthetic HMAC over the original JSON bytes. Other samples are local snapshots. No raw event text, signatures or credentials are saved.

Names, versions, scopes and payloads are illustrative. These examples cannot query providers, validate real app signatures, launch workflows, promote builds or post messages. Apple review and Meta renewal remain manual. The shared connection check refuses all batches when Solo isolation is selected.
