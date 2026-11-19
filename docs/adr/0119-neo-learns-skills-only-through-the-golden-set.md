# Neo learns skills only through the golden set

**Status:** accepted (2026-11-19; built on branch `track-l`, plan v2 track L, steps L.1–L.4 and L.6, decision D10).
Not live until the operator's reload (ADR-0054) and the switches below. Every default keeps today's behaviour.
Reuses the golden set and its compare (ADR-0114), the worker skill sets (ADR-0112), the corrections record and its
proposals (ADR-0100), the history firewall (ADR-0067) and the P0 pace signal (ADR-0113). Does not change ADR-0094:
the engine never writes `~/.claude` or a project's `CLAUDE.md`.

## Context

Hermes lets the agent write its own skills and load them at once. SkillsBench measured self-written, uncurated skills
at −1.3 points and curated skills at +16.2 (plan v1 research §7). A skill is context every later run pays for; a bad
one costs on every order. Neo already has the measuring stick: the golden set, graded by held-out tests in a sealed
clone, compared per harness. The question is not "can Neo write skills" but "who decides one is good".

## Decision

AI proposes, the golden set decides, code enforces.

1. **L.1 Drafts from real wins** (`learn.skills.propose`, off). A todo qualifies when its order is verified
   (`verify_mode` set, verdict `ready`), the todo is `done`, made by the operator or the company, every order passes the
   history firewall (no customer chat, ingress thread, replay or unknown chain) and its orders booked more than
   `learn.skills.minApiCalls` model API calls (`spend.api_calls`, the honest measure of "turns" the ledger has). A
   fresh drafter run (Sonnet, zero tools, no MCP; the order and result are in its brief as data) answers with a
   SKILL.md in the agentskills shape. The ENGINE checks it (front matter `name` and `description`; sections When to
   use, Steps, Traps; size cap; secret and stored-text scans; a safe slug) and writes it to
   `<project>/.neo/skills/proposed/<slug>/SKILL.md`, kept out of git by the local exclude. A refusal is recorded; each
   todo is handled once.
2. **L.2 The gate** (`learn.skills.gate`: off / observe / on). A draft is the candidate harness
   `skill:<project>:<slug>`: the live config, with the draft placed in each sealed clone's own `.claude/skills/<slug>/`
   (ADR-0112 adds a project's own skills to any configured list) and the draft's hash in the harness key. The project's
   golden entries run under the live harness (when not yet covered) and then the candidate, one batch per pass, under
   the golden pace and token caps; a draft gets at most `maxBatches` batches, `batchRetryHours` apart, then ends
   unproven. `goldenReport` + `compareHarnesses` decide: **won** = the same or a higher pass rate
   AND fewer tokens per verified order; **lost** = anything else that is measurable: the draft is deleted and the
   numbers are recorded (`skill_gate`); **no result** (no entries, partial coverage, no verified run, a hold) changes
   nothing. D10: a won skill with `scope: project` goes live in `<project>/.claude/skills/<slug>/` (not committed,
   locally excluded) with one housekeeping line (`skill_promoted`); a won skill with `scope: shared` raises one card
   (`skill_shared`) and the operator installs it by hand.
3. **L.3 Corrections become checks.** `corrections.minOrders` asks for evidence from separate orders.
   With `corrections.goldenCheck`, an applied rule is on probation: the golden runs of its project under the live
   harness before and after the apply are compared by the same report. Worse raises one `rule_golden_worse` item
   (naming the governor rule row, which the `proposal_applied` event now records); the engine never removes a rule,
   since that would loosen the governor with no tap. Kept and unproven (after `probationDays`) are recorded. A rule cannot be raced as a candidate: it is not harness config.
4. **L.4 The operator model** (`learn.operatorModel.file`, empty). Neo's own file under the engine folder: one line
   per stated preference with its source (`correction:<id>`, `decision:<id>`, `file:<path>`) and date; a line without
   both is not read. Built from typed corrections and dated `(operator, YYYY-MM-DD)` lines of the instruction files
   (read only); checked at most once in `checkEveryDays`: a line whose source is gone, rejected, dismissed or no longer
   in its file leaves. Loaded on a fresh start of own work only (the company session and the dispatch preamble), cut
   at `maxLines`/`maxBytes`; never customer work, a replay or a resumed session.
5. **L.6 Weekly trace review** (`learn.traceReview.enabled`, off). A script groups the week's failed, slow and costly
   own-work orders; one review run (Opus, zero tools) names at most three patterns; the engine checks every cited todo
   and files each as a `trace_pattern` item with a → todo tap. Nothing is dispatched by itself. Only on pace.
6. **L.5** needs no code: `history_degraded` already alerts after `history.degradedAlertMinutes` (60). Installing the
   embedder is the operator's step.

## Rejected options

- **Hermes-style self-written skills, live at once.** Measured worse than no skill (SkillsBench −1.3 vs +16.2
  curated). No proof, no removal, context paid forever.
- **A model judge for skills.** A second model saying "this skill looks good" is the same uncurated loop one level
  up. The golden set is held-out tests, not opinion.
- **Committing promoted skills into the project.** That is a tracked write and a publication question; the skill
  stays local until the operator commits it.
- **Writing shared skills to `~/.claude/skills`.** ADR-0094 forbids automatic writes there; a card asks instead.
- **A new harness section for trial skills.** Every section is in `harnessCfgHash`: a new one would change the live
  key and orphan every recorded golden run. The trial lives in the candidate path only.

## Known limits

- Golden entries are per project; a project with none can never promote a skill (the draft waits).
- A promoted one-project skill is not in the golden clones (they come from git), so later golden runs measure without
  it until the operator commits it.
- The rule probation compares periods under one harness key; a reload in between leaves it unproven.
- The operator model reads decisions only as a source the file may cite; the builder does not mine decision text.
