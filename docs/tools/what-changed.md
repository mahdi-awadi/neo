---
id: what-changed
kind: mcp
status: candidate
owner: neo
when: "Use first when something broke: it lists what changed in a project since a commit, a date or the last deploy (commits, dependencies, lockfiles, config, migrations) and Neo's own events in the same window."
scope: all
env: []
cost: "free (engine)"
limits: "read-only; every git call is bounded by a timeout and each list is capped (the output says how many entries it left out); .env.example shows key names only, never a value"
dataLeavesHost: false
tags: [changes, diff, deploy, regression, commits, dependencies, migrations, debug, incident]
examples:
  - "what changed since the last deploy"
  - "what changed in this project since yesterday"
  - "what changed between commit abc1234 and what is deployed"
usage:
  tools: ["mcp__neo__what_changed"]
---
## How to call

The tool is `what_changed` in the `neo` MCP server (ADR-0086).

- `since` is required: a commit sha (7 to 40 hex characters), an ISO date, `last-deploy` or `previous-deploy`.
- `until` is optional: a sha, an ISO date or `deployed`. The default is HEAD.
- `project` is optional: the default is this session's project.
- The answer lists the commits, dependency, lockfile, config and migration changes, the key names added or removed in `.env.example`, and Neo's own events in the window (deploys, updater runs, loop fires, approvals, dispatch ends, incidents). A failed git call becomes a note, and the rest is still reported.

Start a bug hunt here. Then write the reproduction and read the first bad commit.

## When NOT to use

- It does not show a file's content or a full diff: use `git show` for that.
- It does not change anything. It cannot revert, deploy or restart.
- A bad `since` or `until` returns an error, not an empty answer: fix the input.
- Promoting this card to `active` is the operator's decision.
