# ADR 0146 · Reserve schema changes for engine startup

Accepted locally on 2026-12-20.

A scheduled command can read a checkout ahead of the running engine. An implicit upgrade
inside a time-limited check can outlive that check's deadline. SQLite can leave an incomplete
`VACUUM INTO` file and a journal after interruption. A path existence check then lets the next
attempt migrate without a usable recovery point.

Maintenance commands open existing stores at the expected version on the connection they
will use. They cannot create a missing store or switch its journal mode. Explicit scratch
stores and rehearsals remain available. On a check error the waiting and catalogue tools
send a dedicated unavailable signal with exit 75. The loop stops with an unmet goal before
spending a worker turn. Ordinary nonzero exits still request work.

For an existing populated store, startup writes a private snapshot beside the database,
checks integrity and schema version, syncs the file and links it into place without replacing
anything. A previous name or SQLite sidecar requires a new name. The directory is synced
before the first write. Each migration checks the expected version under an immediate
transaction. The engine refuses a newer schema. Failures require operator investigation.

History evaluations use the same schema check as other maintenance reads. Even a read
can rebuild shared memory. Check a damaged main header without touching the WAL first.
If the main file is empty or missing beside any SQLite recovery file, stop before file
creation or a mode change. Preserve the family together for restoration. An existing
database with a hot rollback journal still goes through SQLite's normal recovery.

This trades extra disk space and startup time for a checked rollback point. A crash can
leave private staging directories. They are never selected for recovery automatically.
See the [backup runbook](../backup.md).

## Recovery files

A failed writable SQLite open can unlink the write-ahead log when closed. A read-only
connection can still reinitialize shared memory. Before a writable open with those files
present, probe only for an invalid main header using SQLite's immutable URI mode. Discard
the returned version because newer transactions can still be in the WAL. Version checks
and recovery run on the ordinary connection.

On history corruption, allocate a fresh recovery name for the entire database family,
including the rollback journal. Make a link for every file before removing the old names.
An interrupted move may leave extra links. Keep them until recovery has been verified.
