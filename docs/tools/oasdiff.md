---
id: oasdiff
kind: cli
status: candidate
owner: neo
when: "Use when a project's HTTP API contract must be checked for breaking changes: it compares two OpenAPI files and sets its exit code."
scope: all
env: []
cost: "free (open source, runs in Docker)"
limits: "OpenAPI only; gRPC uses buf breaking and GraphQL has its own tools; the project must keep an OpenAPI file; not installed on this host"
dataLeavesHost: false
tags: [openapi, contract, breaking, api, change-set, compat]
examples:
  - "check that the new OpenAPI file does not break the old one"
  - "add a contract check to .neo/checks.json"
---
## How to call

Run it in a digest-pinned image, as a contract command in the project's `.neo/checks.json`. Write the real digest in
place of `<pinned digest>`: an unpinned image is not allowed (ADR-0024).

```json
{ "run": ["docker", "run", "--rm", "-v", ".:/w:ro", "-w", "/w", "tufin/oasdiff@sha256:<pinned digest>",
          "breaking", "{base}", "{head}", "--fail-on", "ERR"] }
```

Neo reads only the exit code (ADR-0103): 0 is a pass, any other value is a failure. A check that cannot run is
`unavailable`, and `unavailable` never passes. See `docs/changesets.md`.

## When NOT to use

- The API is not HTTP or has no OpenAPI file: use the tool for that contract type (`buf breaking` for gRPC).
- You want to check that a consumer still fits a provider: use the consumer's own contract check.
