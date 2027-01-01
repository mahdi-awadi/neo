# 0191 · One wait per batch

2027-01-01 · GitHub issue #19 · extends ADRs 0055, 0162 and 0166

Worker #2387 waited for one verification job with batches of equal commands. One message held ten `sleep 89; …`
polls, nine of them the same text. Another held eight `until [ -f verify.status ] || …` loops. The spin watch
reads results, so it speaks after the work is done. The wait-loop guard stops one endless loop, not a repeat.

The CLI runs some batches together and some one call after another. In a serial batch the earlier wait has
already ended when the next one starts, so a check for a wait that is *running now* misses it. The worker is then
deaf until the whole batch ends, also when the job ended long before.

## Decision

A wait is a duplicate when it was **asked for before the result of an equal wait arrived**. The governor hook
refuses it before launch and names the call whose result to read (`src/engine/duplicate-wait.ts`).

- A command is a wait only when each part reads, prints or sleeps. Any write, substitution, heredoc, background
  part or unknown command runs unchanged. A counter loop (`for i in $(seq …)`) therefore also runs unchanged.
- Two `until`/`while` loops are equal when their setup (`cd`, variables), condition and sleep are equal. What they
  print afterwards does not matter. Two `sleep` polls are equal only when the whole text is equal.
- The scope is one query, one agent and one folder. A helper cannot read the main thread's result, so each agent
  keeps its own wait. A restart starts an empty watch. The end of a turn clears it.
- A wait that was killed, refused or interrupted does not stand for the others. The next one runs.
- The refusal says that a time limit means "pending", never "done".
- Each refusal is a ledger event, `wait_deduplicated`, with the two call ids and no command text.

## Limits

- **Codex has no hook before a command starts.** Neo cannot refuse a repeat there. There is no provider parity.
- This removes repeats inside a batch. It does not remove polling across turns: the standing rule still says "POLL
  in FOREGROUND steps under 90 s". The wake on completion exists (`briefs.waitRule: "per-provider"`, ADR-0055)
  and stays off until its live probes and the golden-set comparison. Until then, a worker that stacked serial waits
  can need more turns for the same job. Token use is not measured.

## Rejected

- **Hold the duplicate in the hook until the first wait ends.** The SDK fails open when a hook times out.
- **Share one wait between agents.** One agent's result would have to be copied into another agent's call.
- **Count only waits that are running now.** It misses each serial batch.
