# The standing rules ride in the cached system prompt; the brief carries only the order

**Status:** accepted (2026-11-07). World-class plan W4.2, and plan decision 11 (the preamble ceiling). The operator
approved the W4 spec and plan. Built on `dev` in commits 2520961 to 737686a (W4 T1-T25), not live. It is behind a
switch that stays off (`briefs.carrier: "brief"`). The operator decides when to switch it, after a replay comparison
(operator decision D-W4-2 in the spec).
Spec: `docs/superpowers/specs/2026-11-06-wcca-w4-efficiency.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w4.md`.
Related: ADR-0005 (pinned models), ADR-0055 (stay alive), ADR-0063 (standing rules), ADR-0072 (order sizes), ADR-0081
(publication permission), ADR-0083 (lead and implementer), ADR-0090 (spend journal), ADR-0101 (complete, then act).

## Context

- **Every brief carries the rules.** A dispatch puts the rules in its first user message. Measured in the working
  tree on 2026-11-07:

  | Size | Brief | With the long codebase-memory line |
  |---|---|---|
  | quick | 4,011 | 4,527 |
  | standard | 5,606 | 6,122 |
  | big | 5,956 | 6,472 |

  The block from "engineering baseline" to "stay alive" is 3,825 characters, byte for byte the same for big and
  standard. Quick has a shorter version of 2,726 characters.
- **The rules are sent again and again.** Each brief carries them, so every dispatch that resumes a session adds
  another copy to the same conversation: a todo retry, a check retry, a continuation, or a project's next todo. Each
  loop iteration resumes its session and sends `loopBrief`'s rules again.
- **The ceilings fight.** Four test files hold ceilings: `dispatch.test.ts`, `standing-rules.test.ts`,
  `size-briefs.test.ts` and `tools-for.test.ts`. They use different numbers for the same text. Each new rule line must
  push out other text or get an ADR (plan decision 11).
- **The SDK can cache the system prompt.** In SDK 0.3.316, `Options.systemPrompt` accepts
  `{ type: "preset", preset: "claude_code", append?, excludeDynamicSections?, snapshot? }`.
  - `excludeDynamicSections: true` takes the working directory, the auto-memory path and git status out of the system
    prompt, "so it stays static and cacheable". It puts them in the first user message.
  - The SDK documents the system prompt as the part that is cached across sessions. `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`
    marks the same split for a custom prompt.
  - `snapshot` records the prompt once per conversation, where that feature is enabled for the account. "A different
    `append` passed on a later launch of the same session is ignored until compaction or a new session."
    `snapshot: false` builds the prompt fresh for each request.
- **Position alone gives no cache hit.** The prompt cache writes an entry only at a cache breakpoint. Where text sits
  inside the first user message does not by itself make a hit across sessions. Codex (OpenAI) caches any matching
  prompt prefix on its own.

## Decision

1. **One switch,** `briefs.carrier`. `brief` is today's way and the default. `system` is the new way.
2. **In `system` mode** a Claude worker on the dispatch and loop paths gets
   `systemPrompt: { type: "preset", preset: "claude_code", append: <rules block>, excludeDynamicSections: true, snapshot: false }`.
   - A dispatch gets today's shared block as one text for every size: engineering baseline, security, delivery
     policy, publication permission, project fence, challenge and stay alive.
   - A loop gets the loop rules block: `loopBrief`'s rules without the prompt.
   - Neither block holds a folder, a project, a date, an id or a size.
3. **The brief carries only the order.** One pure function, `assembleBrief`, puts the parts in one order:
   1. the size's workflow paragraphs (today's text, unchanged);
   2. the codebase-memory line;
   3. the order: the lane or team text, then the task;
   4. the operator's own words;
   5. the handoff note;
   6. the notes block;
   7. the tools hint;
   8. the memory snapshot;
   9. the verification section.

   In `brief` mode `assembleBrief` gives today's bytes exactly.
4. **Codex in `system` mode:** the same block comes first in the input, then the body. Prefix caching then covers
   the block.
5. **`snapshot: false`,** so a resumed session always runs on the current rules. Otherwise a session started in
   `brief` mode, by the operator, or before this change would keep a recorded prompt without the rules.
6. **Ceilings in one file,** `tests/brief-ceilings.test.ts`, with one assertion per quantity.
   - `system` mode: block below 8,000 characters; bodies below 2,800 (big), 2,400 (standard) and 1,900 (quick);
     700 more each with the long codebase-memory line.
   - `brief` mode keeps today's numbers (the strictest current value for each quantity) and gets no new room.
   - A ceiling rises only when this ADR is amended. The amendment needs the fresh-start cache share from the spend
     journal and a replay comparison. This settles plan decision 11 for `system` mode.
7. **Measured before the default changes.** The first call of each fresh query is stored on its first spend entry
   (ADR-0090), and `/usage` shows the fresh-start cache share. The replay cohort runs the same todos in both modes.

## Consequences

- In `system` mode a quick order sees the full shared block in its cached system prompt. Its brief keeps the quick
  workflow, so ADR-0072's short set now applies to the brief only.
- Helper agents keep their own prompts.
- When a resumed session changes size, only the body changes.
- **How the ceiling fights end.**
  - In `system` mode a new rule line costs a cache read, not a full copy in every brief.
  - Resumed sessions stop collecting copies.
  - The block has about 4,000 characters of room.
  - `brief` mode, and with it the old ceilings, is removed in a later change once `system` mode has proven itself in
    a replay and one week of use. That removal is its own todo.

## Rejected

- **Only reorder the brief** (the plan's 4.2 wording). No breakpoint sits inside the first user message, so position
  alone gives Claude no cache hit across sessions. The rules would also still be sent into every resumed session.
- **A custom system prompt** (`string[]` with `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`). It drops Claude Code's own prompt,
  which the workers depend on. CLAUDE.md names the preset.
- **One append per size.** That means three cache entries, and a recorded prompt would keep a stale size.
- **`snapshot: true`.** A resumed session that started without the rules would silently miss them.
- **Keep the dynamic sections in the system prompt.** The working directory and git status make the prompt differ
  per folder and per commit, so it never matches across dispatches.
- **Raise the `brief`-mode ceilings now.** `brief` mode still pays full price for every line.
- **Cheaper models on code-writing paths, or a model router in the engine.** Economy mode stays limited by the
  2026-07-23 spec §8 and ADR-0005. The world-class plan rejects both for W4.
- **Check the rules' length at runtime.** A design guard belongs in the tests.

## Amendment (2026-11-19, plan P2 2.1 with ADR-0055): one waiting line per SDK

The rules block stays one text for both SDKs. With `briefs.waitRule: "per-provider"` (default `"poll"`, off), the
block holds no waiting sentence (`ALIVE_NEUTRAL_PARAGRAPH`), and the order body carries the run's SDK line
(`waitLine("claude" | "codex")`), after the block on the `brief` carrier and in the body on the `system` carrier. So
the Claude and Codex blocks stay byte-equal, and `rulesHash` stays one value per switch setting (it hashes the block
that is sent). With the switch off, every text is byte for byte today's.
