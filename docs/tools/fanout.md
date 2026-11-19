---
id: fanout
kind: cli
status: candidate
owner: neo
when: "Use when one task splits into three or more parts that can be written apart (plans, reviews, research, docs): the lead writes one brief file and each part goes to a fresh helper. Never fork a large session."
scope: all
env: []
cost: "a fresh helper starts near zero context; a fork of a large session copies all of it (P0 research: the eticket-v3 forks of 12 Nov booked 795M tokens)"
limits: "needs the Agent tool with fresh helpers on Sonnet or Opus; the parts must not need the lead's full context; each helper writes its own file"
dataLeavesHost: false
tags: [fanout, helpers, subagent, brief, parallel, tokens]
examples:
  - "write the three parts of a plan, one helper each"
  - "review five modules in parallel, one helper per module"
  - "research four questions and return one summary each"
---
## How to call

1. The lead writes one brief file: the facts, the paths, the output format and where each writer writes its file.
2. Each writer is a fresh helper, never a fork, on Sonnet or Opus. Its prompt is the brief's path and its part.
3. Each helper returns its file path and a summary under 2,000 tokens.
4. The lead reads the summaries and opens a file only when it needs the detail.

The brief is short and exact, so a helper does not need the lead's conversation.

## When NOT to use

- One small task: do it inline.
- Work that needs the lead's full context: do it inline.
- A fork: a fork copies the whole conversation, and its cost grows with the session.
