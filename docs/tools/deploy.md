---
id: deploy
kind: mcp
status: candidate
owner: neo
when: "Use to see what runs on a project's environments and to ask for a deploy. You can propose; only the operator approves, on the deploy card."
scope: all
env: []
cost: "free (engine)"
limits: "deploy_logs is refused for staging and prod unless redacted production telemetry is on; one host call per target per deploy.healthMinIntervalMs; no tool approves, starts, cancels or rolls back a deploy"
dataLeavesHost: false
tags: [deploy, release, prod, production, staging, host, rollback, health, status, logs]
examples:
  - "what version of shop runs on prod"
  - "is the prod host healthy"
  - "propose a deploy of this commit to prod"
usage:
  tools: ["mcp__neo__deploy_status", "mcp__neo__deploy_health", "mcp__neo__deploy_logs", "mcp__neo__deploy_propose"]
---
## How to call

The tools are in the `neo` MCP server. They exist only when the operator turned on `deploy.enabled` and the registry
has a target for your project.

- `deploy_status` `{ project?, env? }`: per environment, the owner, the host state, the live commit, the undeployed
  commits, the last deploys and the open proposal.
- `deploy_health` `{ project?, env }`: per service, the state, the health and the restarts. No log text.
- `deploy_logs` `{ project?, env, service, sinceMinutes?, lines? }`: development logs, bounded. Staging and prod are
  refused unless the operator allows redacted production telemetry.
- `deploy_propose` `{ project?, env, ref?, services?, kind?, reason, cause?, breakGlass? }`: asks for a deploy. Give a
  commit sha as `ref`. The answer says what was proposed. Nothing changes on the server until the operator taps
  Approve on the card.

You may name only your own project. Reach a server only through these tools: a direct `ssh`, `scp`, remote `docker` or
`kubectl` call to a staging or prod host is refused or escalated by the prod rules.

Reference: ADR-0095, ADR-0096, `docs/deploy.md`.

## When NOT to use

- Do not try to approve, start, cancel or roll back a deploy. No tool does this; only the operator's tap does.
- Do not use break-glass to save time. It needs a real reason and a cause, and the operator sees both.
- Do not use them for a project whose target is `owner: external`: its own pipeline deploys it.
