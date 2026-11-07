# An order that waits on completion means: complete the work, then act

**Status:** accepted (2026-11-07) · operator order 2026-11-07 · extends ADR-0063 (plan fully, finish non-stop) and
ADR-0072 (order sizes) · keeps ADR-0081 (fresh approval for every publication).

## Context

On 2026-11-07 the operator ordered, in effect, "check waselni; if it is complete, release it". The chief of staff
briefed the worker "if any plan is open: STOP and report", and the worker stopped with 65+ open items. The
operator called that a failure: an order that makes an action depend on the work being done wants the work
**completed** and then the action taken. It never ends as a status report just because work was open.

## Decision

1. Every dispatch preamble (quick, standard and big) carries one rule, `COMPLETE_THEN_ACT_RULE` in
   `src/engine/standing-rules.ts`: an order that makes an action wait on the work being done ("if complete,
   push/merge/publish") means finish the open work first (non-stop, ADR-0063), then do the action. Open work is
   never a reason to stop and report.
2. The action's own rule still applies: a push, merge, release or CI run still needs the operator's fresh
   approval for that action (ADR-0081), asked once the order's work is finished.
3. A worker still stops early only for a real operator decision or a hard blocker (`STOP_RULE`), and says what
   remains.
4. The chief of staff's rules (`agent/CLAUDE.md`) say the same for briefs: never "if not complete: STOP and
   report"; brief "complete everything, then <action>".
5. Loop briefs are unchanged: a loop never publishes (`LOOP_PUSH_RULE`).

## Rejected options

- **Leave it to the chief of staff's judgement.** It wrote the failing brief; a worker sent into another project
  never sees `agent/CLAUDE.md`, so the rule must reach the worker through the preamble.
- **A size bump for such orders.** The size says how much process, not what "done" means; a quick order can carry
  the same condition.
- **Detect the phrase in code and rewrite the brief.** Fragile wording matching; a standing rule is the standard
  way, and the engine already enforces the publication approval in code.

## Consequences

- Workers finish open work before a conditional release instead of reporting it.
- The preamble ceilings (6,500 characters with the codebase-memory line) still hold: existing wording was
  tightened to make room.
- Live only after the operator's `/reload` (ADR-0054).
