---
id: change-set
kind: mcp
status: candidate
owner: neo
when: "Use when one change must cross projects through an API (a provider and its consumers): it plans the legs and asks the operator once; the engine then orders, verifies and stages the legs."
scope: all
env: []
cost: "free (engine)"
limits: "company session on an operator surface only; needs catalog.enabled and changesets.enabled; plans and reports, it never pushes, merges or deploys; cancel works only before the operator approves"
dataLeavesHost: false
tags: [change-set, cross-project, api, contract, breaking, additive, consumer, provider, legs]
examples:
  - "rename a field in shop-api and update every project that uses it"
  - "add an optional field to the authkit API"
  - "show the open change-sets"
usage:
  tools: ["mcp__neo__change_set"]
---
## How to call

The tool is `change_set` in the `neo` MCP server (ADR-0103). Only the company session has it.

- `action`: `create`, `list`, `show` or `cancel`. `show` and `cancel` need `id`.
- `create` needs `title`, `kind`, `apis`, `envs` and `legs` (2 or more). `kind` is `additive` (nothing that works today stops
  working) or `breaking` (something consumers use changes or goes away).
- Each leg has `project`, `role` and `task` (a clear brief for that leg only). `role` is `provider` for an additive change.
  A breaking change has an `expand` leg, one `consumer` leg for each consumer and a `contract` leg.
- Optional on a leg: `size`, `workKind`, `touches` (paths the leg will change) and `acceptance`.
- Neo checks the plan against the accepted catalogue entries, orders the legs and shows the operator one card. Each leg
  starts only when the legs before it are live.

Never dispatch the legs yourself. Details: `docs/changesets.md`.

## When NOT to use

- The change touches one project only: use a normal order.
- The project has no accepted `neo.yaml` entry: the plan is refused.
- It does not push, merge or deploy. The operator makes each step live.
- Customer-driven sessions are refused.
- Promoting this card to `active` is the operator's decision.
