---
id: acceptance
kind: mcp
status: candidate
owner: neo
when: "Use as your first call on a todo order, before any code edit, to state what done means: the acceptance items Neo verifies at the end. Attached only when verify.acceptance.workerItems is on for the project."
scope: all
env: []
cost: "free (engine)"
limits: "at most 10 items; text 1-300 chars; after your first code edit only additions, marked late; required-human only with acceptance.workerHuman; required-tester only for the tester kinds (see CONFIG.md, verify.acceptance and verify.tester)"
dataLeavesHost: false
tags: [acceptance, done, contract, verify, tester, items, criteria]
examples:
  - "state the done contract before the first edit"
  - "add a required-tester item for the Arabic phone field"
  - "register a big plan's acceptance criteria"
usage:
  tools: ["mcp__neo__acceptance"]
---
## How to call

The tool is `acceptance` in the `neo` MCP server, beside `report`. Send your whole list of `items` each time; resend an
existing item with its `id`.

- `kind`: `required-auto` (Neo runs `check`, an argv), `required-tester` (Neo's tester checks it in the running app;
  `surface` is `ui` or `api`; `visible: true` for user text, so every locale is checked), `required-human` (the
  operator confirms) or `info` (never blocks).
- Before your first code edit your own set is replaced; after it, only new items are added and they are marked `late`.
  The operator's and the company's items always stay.
- The reply lists every item as `<id> <kind> <phase>`.

Reference: ADR-0115, `docs/superpowers/specs/2026-11-12-p1-done-contract-tester-review-design.md` §6 1.7.

## When NOT to use

- Do not call it on an order with no todo: the tool is not attached there.
- Do not restate the brief as items; each item is one fact Neo can check.
- Never put a secret value in an item or a `check` argv.
