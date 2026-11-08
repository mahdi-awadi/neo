---
id: telemetry
kind: mcp
status: candidate
owner: neo
when: "Use when a bug may show in logs or traces: count the matching log lines of this project, read them, or read one trace by id. Counts first, one hypothesis per query. Production answers hold structured fields only."
scope: all
env: []
cost: "free (engine)"
limits: "read-only; needs observability.enabled and a project profile; counts before logs; line, span, window and body caps from config; a production project answers error type, route, status, counts and stack frames only"
dataLeavesHost: false
tags: [logs, traces, telemetry, loki, tempo, observability, debug, incident, production]
examples:
  - "how many errors did the shop log in the last hour"
  - "read the error logs of this project between 10:00 and 11:00"
  - "show trace 4bf92f3577b34da6a3ce929d0e0e4736"
usage:
  tools: ["mcp__neo__telemetry_count", "mcp__neo__telemetry_logs", "mcp__neo__telemetry_trace"]
---
## How to call

The tools are `telemetry_count`, `telemetry_logs` and `telemetry_trace` in the `neo` MCP server (ADR-0087).

- `since` and `until` are required ISO date-times. The window has a maximum length.
- `labels` may use only the label names the engine allows. The engine adds the project's fixed matchers itself.
- `level` is one of debug, info, warn, error, fatal. `contains` is plain text for a dev project only.
- Run `telemetry_count` first. `telemetry_logs` with the same arguments works only when the count is fresh and small enough.
- `telemetry_trace` takes a trace id of 16 to 32 hex characters.
- Test ONE hypothesis per query and name it in your notes.
- A production project answers structured fields only: level, error type, route, status, counts and stack frames (file, function, line). Message text is never returned.

## When NOT to use

- It cannot run a raw LogQL or TraceQL query, and it cannot change anything.
- It shows no message text from a production project. Use a reproduction or the incident row for that.
- It does not exist for a project without a profile in `observability.projects`, or while `observability.enabled` is false.
- "observability unavailable: …" means the backend did not answer. It is not an empty result: do not conclude there are no errors.
- Promoting this card to `active` is the operator's decision.
