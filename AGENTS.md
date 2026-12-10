# Agent instructions

Read **[CLAUDE.md](./CLAUDE.md)** first: it holds this project's working instructions. The phased
build plan is in **[MVP-PLAN.md](./MVP-PLAN.md)**.

TL;DR: Neo is an engine that fires project work to a coding-agent SDK (Claude Agent SDK by default,
OpenAI Codex SDK optionally). AI decides, the engine enforces. Build phase by phase with TDD; keep
`bunx tsc --noEmit` and `bun test` green.
