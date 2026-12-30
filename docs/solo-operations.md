# Local ledger recovery and monitoring

Use the same Neo revision, a private Linux account and absolute paths. Keep the local temporary directory on trusted encrypted storage. The example paths below are placeholders. Place the key under separate access control from the archives, outside any project or worker mount. The source is the full Neo ledger and may contain sensitive data from several projects. A scope such as `host01.dev` authenticates the archive identity. It does not filter the database or prove the source identity.

```sh
umask 077
set -C  # refuse to overwrite a saved receipt
mkdir -p "$HOME/neo-keys" "$HOME/neo-recovery" "$HOME/neo-archives" "$HOME/neo-tmp"
export TMPDIR="$HOME/neo-tmp"
k="$HOME/neo-keys/dev.key"
a="$HOME/neo-archives/dev-001.neo"
r="$HOME/neo-recovery/recovered-001.db"
bun --no-env-file tools/ops/vault.ts keygen "$k"
bun --no-env-file tools/ops/vault.ts seal host01.dev "$k" /absolute/path/to/ledger.db "$a" > "$HOME/neo-keys/dev-001.receipt.json"
digest="$(bun --no-env-file -e 'console.log((await Bun.file(process.argv[1]).json()).archiveSha256)' "$HOME/neo-keys/dev-001.receipt.json")"
bun --no-env-file tools/ops/vault.ts verify host01.dev "$k" "$a" "$digest"
bun --no-env-file tools/ops/vault.ts restore host01.dev "$k" "$a" "$r" "$digest"
bun --no-env-file tools/ops/vault.ts health "$r" 10 900000
bun --no-env-file tools/ops/vault.ts activity "$r"
bun --no-env-file tools/ops/vault.ts timing "$r"
```

Save the seal receipt independently of the archive and protect its ordering. Use a new receipt path for each backup. The `archiveSha256` value covers the header, ciphertext and authentication tag. Select the receipt for the snapshot you intend to recover. Recomputing a digest from an untrusted archive cannot establish that it is the intended snapshot.

The `verify` command requires that digest. It decrypts a private temporary copy under `TMPDIR`, checks it, and removes it without publishing a database. Keep that directory outside the archive tree. Restore rechecks the digest independently. For older workflows restore still accepts the original form without a digest, which authenticates the scope and contents but cannot distinguish two valid archives of the same scope.

Generate the key once. Back it up separately and test recovery. Use fresh archive names. Rotate by encrypting a fresh snapshot under a new key and verifying it before retiring the old one. Without the matching key and scope an archive cannot be restored. Protect archive age and ordering separately to prevent accidental use of an older valid snapshot.

The seal command copies SQLite with `VACUUM INTO`, encrypts with AES-256-GCM using a random 96-bit nonce and authenticates the format, nonce and scope. It decrypts into a private temporary directory and checks the bytes against the snapshot. Restore checks the authentication tag, SQLite integrity, current Neo schema version and the required tables, column names, declared types and primary key positions from an in-memory reference ledger. No migration runs on the recovered file. Publishing uses an exclusive hard link on the destination filesystem, refuses existing files and stale SQLite sidecars, and never replaces a running ledger. Use private 0700 destination directories and 0600 keys and archives. Paths through symlinks are refused. Keep local scratch space separate from the archive tree. Allow room for two plaintext copies locally. A crash can strand plaintext under `.neo-plaintext-*` in the trusted temporary directory or `.neo-vault-*` in a local restore directory. Inspect and secure those private directories after interruption before syncing or reusing storage.

Health is a read-only, one-shot operation. The limits above are examples. It counts queued and retry rows and checks age since creation, including delays. It returns aggregate data only. Exit 0 is within limits, 1 needs operator attention and 2 means the check could not complete. No model, webhook or background process is started.

To check the ledger filesystem in the same report, append the minimum free space in MiB. For example, `bun --no-env-file tools/ops/vault.ts health "$r" 10 900000 16384` adds a 16 GiB threshold. The report includes `freeMiB` and adds `disk` to the alerts when available space is below the limit. This check covers the ledger mount only. Size backup and temporary storage separately. Omitting the last argument preserves the queue-only report.

Use `activity` to distinguish an empty queue from an idle daemon. It reads a single ledger snapshot. `queued` includes retries. The other counts cover running tasks, dependencies, acceptance, open decisions and paused folders. `manualPauses` counts explicit requests, and `pausedWithBacklog` counts paused folders with queued or retry work. A folder may appear in both counts.

The ages in milliseconds are the longest running duration, longest interval since a running order's last retained event and oldest open decision. They are null when there are no matching rows. If no event is available, the interval starts at task start, falling back to creation. An event gap alone cannot establish that the worker stopped. Check live worker state separately before considering a restart. This command never resumes a queue or answers a decision.

The read-only `timing` command reads one SQLite snapshot of retained tasks. It returns counts and milliseconds, excluding task text, project names, paths and IDs. Add `total` (usable checkpoints), `missing` and `invalid` to get the retained task count. Missing checkpoints can predate instrumentation or reflect disabled timing. Exit 1 flags invalid checkpoints, which are excluded from the calculations. Exit 2 means the command could not read the ledger.

The elapsed p50, p95 and p99 and the five `verifiedMs` totals cover completed tasks with a worker start and a verified checkpoint. With no such sample, percentiles are absent and `verifiedMs` is null. The phase totals include elapsed time across attempts. Engine time includes queue waits and preparation, provider time covers the running phase, operator time covers holds, and retry and verification time are separate. A hold can include unattended time. Use the private pilot stopwatch to measure actual hands-on work. Compare the same workload and check coverage before drawing conclusions about the runtime.

Before a real switchover, stop admission, fence the old writer and protect the original database and sidecars. Compare expected project and pending-work counts on the recovered copy, reconcile external effects since the snapshot and leave uncertain jobs held. Start a single writer only after independent verification. Observe queue age, duplicate receipts, disk use, application errors and provider spend. If a check fails, keep admission closed and reconcile before returning to the previous compatible database. Back up project files, configuration, bot secrets and connection grants separately under their own controls.

The operator owns recovery targets, backup cadence and evidence review. The exercises use generated data and demonstrate local recovery only. Real recovery and data loss depend on disk durability, the interval between backups, external effects and host size.

## Reproduce a local recovery

Run `tools/ops/check-container.sh` with Bun, a local Docker engine and the pinned Bun image already present. Both checks here require a local Unix socket and refuse a custom Docker context or an implicit image download. It bundles the development drill, runs without network or host data and uses a read-only container with private temporary storage. It generates 1,000 pending tasks across ten projects, times 31 alternating queue queries after three warmups, and requires an exact frozen-queue restore in 30 seconds or less. After timing the queries, the drill moves one pending task to retry and adds six records covering running, waiting, awaiting acceptance, done, failed and cancelled. It verifies the archive digest, adds one more task to the source and checks that this later write is absent from the restore. The timer covers restore, opening the recovered ledger, checking the pending decision and comparing all 1,006 task rows. The test requires zero lost tasks. The container exits without enabling a scheduler. These are fixture limits. Real recovery targets need a separate agreement and the host's actual storage.

Run `bun --no-env-file tools/ops/portfolio-recovery.ts` from the repository root with Bun and Git to rehearse interrupted intake at 1, 3 and 10 projects. The drill creates disposable local repositories and a synthetic SQLite ledger. It interrupts the intake process with scripted workers still running, seals the resulting ledger, verifies the archive digest, restores to an isolated path and starts a fresh process. It checks task and attempt ownership, a pending decision, a manual pause, ordinary retries and queued background work. At 3 and 10 projects it also verifies that an approved action with an unknown outcome is held for review without replay.

The JSON output contains aggregate task counts, peak workers and local restore, recovery and drain times. Those observations cover a backup taken after the intake process stops, with its SQLite files still available. They provide no measurement of backup freshness after disk loss, hosted workers, deployed Neo, provider costs or operator time. The drill uses fresh keys and removes its temporary files when it exits.

## Inventory a development revision

Use a clean checkout with frozen root, web and mobile dependencies. Use the pinned Trivy image in `tools/security/images.env` and a current Trivy vulnerability database in a private cache. The offline check refuses expired data, a missing lockfile report or a high or critical finding.

```sh
tools/ops/check-build.sh "$HOME/neo-local-receipts-001" "$HOME/neo-trivy-cache"
```

The first argument must be a new absolute path outside the checkout. The command builds the workspace, exports iOS and Android bytecode, generates a CycloneDX bill of materials and records file SHA-256 digests alongside the clean Git revision and tree. The result in `development.json` labels all channels blocked. The HTML is a console template and requires the authenticated server. Hermes bytecode needs a compatible native runtime. For a release, separately verify the native artifacts, channel identity, signing, provider costs, recovery options, fresh authorization and current health. Never treat a local report as proof of a deployed build.

### Verify development builds without a vulnerability database

Use a fresh destination outside the checkout. The artifact inventory checks the clean Git revision and tree, compares eight copied dependency files with Git before and after the build, and records the web files, mobile metadata, Hermes bundles and assets. Recheck the saved inventory with the original commit and tree.

```sh
out="$HOME/neo-artifacts-$(git rev-parse --short=8 HEAD)"
revision=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
tools/ops/check-build.sh --artifacts-only "$out"
bun --no-env-file tools/ops/build-evidence.ts --verify-artifacts "$out" "$revision" "$tree"
```

This mode writes `artifacts.json` with `dependencies.status` set to `unscanned` and deployment blocked. It produces no vulnerability count, SBOM or `development.json`. Run the full command above in a new directory when a current database is available. The full command always requires the scan.

Version 2 receipts cover the copied manifests and raw mobile metadata. To verify a historical version 1 receipt, use the verifier from its recorded revision. These local comparisons can detect changed files against a saved receipt. They cannot authenticate the writer of that receipt.
