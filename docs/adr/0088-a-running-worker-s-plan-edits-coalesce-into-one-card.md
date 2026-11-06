# A running worker's plan edits coalesce into one card

**Status:** accepted (2026-11-06) · amends ADR-0036 (plan watch sends at write time) and ADR-0019 (one card per
content version). Bug fix, operator report 2026-11-06.

## Context

On 2026-11-06 eticket-v3 posted `2026-11-06-ticket-one-page-per-passenger.md` up to v36 and
`2026-11-06-partner-provider-billing-ledger.md` up to v8, one Telegram file (about 120 KB) per save. Each said
"small change — the worker is building it" and marked the one before "superseded by vN".

Cause: the plan watch (`plan-watch.ts`) calls `notePlanWritten` on every successful Write/Edit of a plan file,
and `notePlanWritten` posts whenever the content hash differs from the version sent. `reviewHash` ignores only
checkbox marks, so every progress-log line or wording fix while the worker builds is a "new version". The
ADR-0019 rule "each content version is sent once" was right at a run end (one version per run) and wrong at
write time (one version per save).

## Decision

While a worker runs, `midRunSend` (in `plans.ts`, pure) decides each write:

1. **Waits for approval** (gate `approval`, not yet approved) and the watch may hold or streams: the first
   version is sent at once (the operator must see what holds the worker). A revision is sent at most once per
   `plans.reviseMinIntervalMinutes` (config, default 5); a revision inside the window is deferred.
2. **Anything else** (an `info` plan, approved, executing): sent once, only when it was never sent and the order
   is big. Later edits post no file; a state change (done, approved, dropped) still redraws the card in place.
3. **Quick and standard orders do not stream plans:** no mid-run card unless the plan holds the worker (a
   standard order moved to big by its plan).
4. **Run end** still sends the newest unsent version once (existing `maxPerRun` cap), so a deferred revision
   reaches the operator once. An `executing` plan is never re-sent for content edits: the builder's progress
   lines are not a new design.
5. A deferred write keeps a held worker held when a card for the plan is already with the operator.

6. **Review fixes (2026-11-06):**
   - The run end also takes the run's own plan paths from the plan watch (`onRunEndPlans(..., { paths })`), so a
     plan git cannot see (not a repo, gitignored) still gets its deferred revision. These plans are sent first and
     do not count toward `maxPerRun`; the cap applies to the rest.
   - A review decision never leaks: a run-end conversion of an info plan to approval, and a deferred write that
     turns a held plan small, close the previous open decision.
   - An info plan revised into a big one is sent at once (it holds the worker); only a revision of a plan that
     already waited for approval is deferred by the interval.
   - A write while the plan's post is still uploading is deferred (one in-flight post per plan); a send after the
     interval does not first redraw the old card as a draft.

Approve & build stays safe: it is still refused while the file differs from the newest card (ADR-0036), and the
run end (the held worker ends its turn) delivers that card.

## Rejected options

- **Timer debounce (post N minutes after the last edit):** needs a per-plan timer in the daemon that survives a
  restart and races the run end; the run end is already the natural flush point. Rejected.
- **Hash only the task headings and steps (ignore prose):** a revised approval plan changes prose the operator
  must read; it would hide real changes. Rejected.
- **Edit the old message's document in place (`editMessageMedia`):** silently replaces a file the operator may
  be reading or has approved; versions would be lost from the chat. Rejected; a caption redraw is enough for
  progress.
- **Per-project hourly cap:** still spams inside the cap and drops real state changes. Rejected.

## Consequences

- At most two cards per plan per run in the common case (first write, run end); a long held revision loop gets
  one card per interval.
- `/plans` and the console still show every registered version from the ledger.
- On quick and standard runs a plan written and finished in the same run is recorded done (ADR-0035) and not shown.
- Live only after the operator's `/reload` (ADR-0054).
