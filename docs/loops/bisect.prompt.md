# Bisect recipe (ADR-0086, AC 2.11.3)

Use this when something worked at a good commit and fails at a bad one, and you must name the first bad commit.

1. **Start with `what_changed`.** Ask for the window between the good and the bad commit (commits, dependencies,
   config, migrations, ledger events). A short list of suspects often ends the search.
2. **Write the oracle** under `.neo/scratch/`, for example `.neo/scratch/oracle.sh`. It exits 0 when the behaviour is
   good and 1 when it is bad. Keep it small; the engine caps its size (`bisect.oracleMaxBytes`).
3. **Run the oracle at the good commit and at the bad commit first.** It must pass at good and fail at bad. If it
   does not, fix the oracle before you bisect.
4. **Use a detached worktree**, never your own checkout: `git worktree add --detach <path> <bad>`.
5. **Bisect in that worktree:** `git bisect start <bad> <good>`, then `git bisect run sh .neo/scratch/<oracle>.sh`
   (use the path that exists in the worktree; copy the oracle there if needed).
6. **`exit 125` for an untestable commit** (does not build, setup fails). Git skips it. Do not use exit 1 for that.
7. **Record the first bad commit as an observation** in the `cause` tool (its sha, subject and the oracle you used).
   The engine marks the cause supported only after a reproduction passes; the observation is your evidence.
8. **Clean up:** `git bisect reset`, then `git worktree remove <path>`. Remove the worktree even when the bisect fails.
