# ADR 0139 · Private daemon storage and backup result validation

Accepted for local development on 2026-12-18.

## Storage

A service account with umask 0022 can create readable SQLite files and sidecars. The daemon owns the dedicated `data` directory. Before it opens its stores, it creates that directory with mode 0700 or checks the existing directory through a no-follow file descriptor. It refuses a symlink, a non-directory or a different owner. It restricts an existing daemon-owned directory through the same descriptor. The change leaves the umask of worker processes alone and does not rewrite files.

Before activation, check the service identity and confirm that no other account relies on directory traversal. A separately managed database outside this tree needs its own protection. Directory permissions cannot revoke open descriptors or protect against processes sharing the daemon identity, alternate hard links, privileged users or direct file mounts.

## Backup results

A successful process exit by itself was enough to let an empty JSON object clear a failed backup. Require explicit success and validate the snapshot name, configured compression, integrity result, checksum format, counts, sizes and duration. For drills, require one checked snapshot per configured database. The child performs the file checks. The scheduler checks the returned evidence and records only aggregates. Invalid output keeps the failure active.

The schedule, minimum free space, retention policy and database selection stay unchanged. A manual drill on a disposable copy does not clear a failed scheduled job. The next valid scheduled result for that job clears it. See [the backup runbook](../backup.md).

## Follow-up · 2026-12-19

Use one version 1 manifest schema for snapshot receipts and restore drills. Validate the UTC time
to the precision of the filename while preserving milliseconds in the manifest. A valid checksum
can accompany metadata from another snapshot. Compare the selected file and database identity,
both lengths and the restored SQLite user version in addition to the existing digest, integrity
and count checks. The original source path remains informational so a backup can move between hosts.
