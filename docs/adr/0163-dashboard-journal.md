# ADR-0163. Read the console spend report away from the daemon thread

Accepted on 21 December 2026.

An authenticated state poll reads the spend journal to group starts by
carrier, aggregate usage windows and sources, and compute pace. A local
read on a cold ledger can take hundreds of milliseconds. Two alternative
SQL queries for carrier grouping improved some date ranges and slowed
others. Keep the existing calculation for every date range.

Use the isolated reader lifecycle from ADR-0161 for the web console.
After binding, start the reader and validate a read-only connection to
the current ledger. The connection cannot create or migrate a database.
Only the authenticated state handler asks for a report. It sends the
snapshot time and the measured limits. The reader receives only ledger
location, lock timeout and the display settings it needs at startup.

Each request gets a fresh read transaction covering every journal figure.
Serialize reads in request order. Keep the operator's commands, admission
checks, subscriptions and writes on their existing paths. A slow state
poll can still wait for the journal while another request sends a command.
The authenticated response remains uncached. A failed journal read omits
spend, preserves the rest of the dashboard and never substitutes zero or
retries the scan on the daemon thread.

Tests compare the isolated view with a direct calculation after an
intervening write and across concurrent requests for different windows.
They cover missing and outdated databases, a failed report, an
unauthenticated request, and sending `/help` during a pending report.
