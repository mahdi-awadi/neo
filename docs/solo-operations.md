# Local ledger recovery and monitoring

Use the same Neo revision, a private Linux account and absolute paths. Keep the local temporary directory on trusted encrypted storage. The example paths below are placeholders. Place the key under separate access control from the archives, outside any project or worker mount. The source is the full Neo ledger and may contain sensitive data from several projects. A scope such as `host01.dev` authenticates the archive identity. It does not filter the database or prove the source identity.

```sh
umask 077
mkdir -p "$HOME/neo-keys" "$HOME/neo-recovery" "$HOME/neo-archives" "$HOME/neo-tmp"
export TMPDIR="$HOME/neo-tmp"
k="$HOME/neo-keys/dev.key"
a="$HOME/neo-archives/dev-001.neo"
r="$HOME/neo-recovery/recovered-001.db"
bun --no-env-file tools/ops/vault.ts keygen "$k"
bun --no-env-file tools/ops/vault.ts seal host01.dev "$k" /absolute/path/to/ledger.db "$a"
bun --no-env-file tools/ops/vault.ts restore host01.dev "$k" "$a" "$r"
bun --no-env-file tools/ops/vault.ts health "$r" 10 900000
```

Generate the key once. Back it up separately and test recovery. Use fresh archive names. Rotate by encrypting a fresh snapshot under a new key and verifying it before retiring the old one. Without the matching key and scope an archive cannot be restored. Protect archive age and ordering separately to prevent accidental use of an older valid snapshot.

The seal command copies SQLite with `VACUUM INTO`, encrypts with AES-256-GCM using a random 96-bit nonce and authenticates the format, nonce and scope. It decrypts into a private temporary directory and checks the bytes against the snapshot. Restore checks the authentication tag, SQLite integrity, current Neo schema version and required tables. Publishing uses an exclusive hard link on the destination filesystem, refuses existing files and stale SQLite sidecars, and never replaces a running ledger. Use private 0700 destination directories and 0600 keys and archives. Paths through symlinks are refused. Keep local scratch space separate from the archive tree. Allow room for two plaintext copies locally. A crash can strand plaintext under `.neo-plaintext-*` in the trusted temporary directory or `.neo-vault-*` in a local restore directory. Inspect and secure those private directories after interruption before syncing or reusing storage.

Health is a read-only, one-shot operation. The limits above are examples. It counts queued and retry rows and checks age since creation, including delays. It returns aggregate data only. Exit 0 is within limits, 1 needs operator attention and 2 means the check could not complete. On truncation inspect the queue directly. No model, webhook or background process is started.

Before a real switchover, stop admission, fence the old writer and protect the original database and sidecars. Compare expected project and pending-work counts on the recovered copy, reconcile external effects since the snapshot and leave uncertain jobs held. Start a single writer only after independent verification. Observe queue age, duplicate receipts, disk use, application errors and provider spend. If a check fails, keep admission closed and reconcile before returning to the previous compatible database. Back up project files, configuration, bot secrets and connection grants separately under their own controls.

The operator owns recovery targets, backup cadence and evidence review. The included ten-item exercise demonstrates local restore only. Real recovery and data loss depend on disk durability, the interval between backups, external effects and host size.
