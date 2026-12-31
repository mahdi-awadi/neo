# 0186 · Company manages work and project workers implement it

Proposed, awaiting **Approve & build** as of 2026-12-31. Extends
[ADR 0172](0172-codex-workers-without-sandbox.md).

## Context

Plain orders go to the company. Its prior full-access Codex launch could execute a
project change itself, occupying the session responsible for managing other work.
Neo's engineering folder has its own identity and queue.

## Decision

The company uses a governed Claude session with an allowlist of engine-owned
management tools. It has no native shell, writing or delegation tools, ambient
plugins or foreign tool servers. The tool governor enforces that limit even when
ordinary project trust would allow a call. Start, resume and automatic wake
carry the same company authority and use the effective provider.

If provider policy prohibits the governed Claude lane, as when Solo pins
Codex, hold the company request and report the policy reason. Keep the
configured billing policy and company tool restrictions intact.

Keep the existing dispatcher as the company's route to implementation. It
resolves the named project, preserves the originating order and applies normal
queue admission. Refuse the company's canonical folder as an engineering
target. The separate `neo` project uses the configured engineering provider
and keeps its normal resume and admission rules.

## Alternatives

A stronger prompt leaves tool authority intact. A text classifier needs to
guess project identity before the company can interpret the order. The
restricted Claude route reuses the established governor and dispatch machinery.
A scoped Codex profile would change the full-access rule from ADR 0172.
