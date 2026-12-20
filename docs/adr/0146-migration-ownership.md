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

This trades extra disk space and startup time for a checked rollback point. A crash can
leave private staging directories. They are never selected for recovery automatically.
See the [backup runbook](../backup.md).
