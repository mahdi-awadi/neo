# ADR 0159 · Read transcript totals outside the daemon event loop

Accepted locally on 2026-12-20.

The provider's rate limits arrive in SDK events. The pace calculation needs those
limits and the ledger's samples. It can run without reading transcript files.
The hourly, daily and weekly transcript totals do require a scan. The first
scan can span gigabytes and compete with the operator for access to the console.

The daemon starts one local reader thread on the first request for totals.
Dashboard polls share work with concurrent `/usage` commands. A poll returns live
limits and the last complete report while a scan runs. On a cold reader the
totals are null and the console shows that calculation is in progress. A command
waits asynchronously for its scan. The reader receives only paths and accounting
options. It returns counts and timestamps. It starts no SDK, has no ledger
connection and never controls admission, billing, budget or permissions.

Read new bytes in chunks. Keep complete usage records and their response IDs,
never message text. Across reads, a repeated ID keeps its first timestamp and
the largest observed value of each counter. An unterminated last record is
provisional. Reread it from the previous newline on append, including when a
multi-byte character spans the boundary.

Reject records with no usable counter or an invalid supplied count. A real
zero is valid. Remove counters outside the weekly window. Retain the expired
response ID with that file's cursor so a repeated line cannot return it to
the current week with a later timestamp. Replacement, detected truncation
or removal drops those IDs with the cursor.

Most transcript records contain no usage. Skip JSON parsing when a line
has neither the literal usage key nor a Unicode escape that could encode
it. Parse every candidate normally. Context measurements must still look
for the first timestamp in every record until they find it. A null record
cannot invalidate the entire file.

Check file identity, length and the previous end of file before reusing a cursor.
Replacement and detected truncation require a fresh read. Skip links and
non-regular files. A read failure cannot advance a cursor. The short end marker
detects common truncate-and-rewrite cases. It cannot detect every edit to the
middle of a growing file. The SDK transcript format is append-oriented.

The engine can write a fallback handoff after repeated failures. Read
backwards until three assistant messages are found, preserving record
boundaries and joining split UTF-8 before parsing. No earlier text needs
to be retained. Inspect the opened file and refuse redirected session
paths, links and special files. In particular a pipe must never block the
queue while the engine tries to read a transcript. The line-based offline
helpers and the resume cache now use the same checks.

## Context fallback on 21 December 2026

The context meter falls back to transcripts when a session has no journal
reading. Use the same file cursor for both consumers. Previously the context
meter allocated the whole new tail, assumed a single read would fill the
buffer, and treated a replacement as an append if the new file was long
enough. That could preserve old turns in the next context policy decision.

Each consumer keeps separate totals. Context windows, per-response maxima
and usage counters retain their existing rules. A replacement restarts the
fold, and a real append parses only bytes after the previous complete line.
The tests measure which bytes the shared reader passes to its consumer.
They also check a changed prefix, rotated files, links and partial UTF-8.
