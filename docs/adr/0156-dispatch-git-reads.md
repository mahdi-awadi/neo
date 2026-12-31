# ADR 0156 · Read each Git fact once per observation

Accepted locally on 2026-12-20.

The canonical run baseline used five synchronous Git processes before opening a
worker. One bounded `rev-parse` now reads the worktree flag, root, prefix and
optional HEAD together. The size guard can use this HEAD when created immediately
from the baseline. The baseline uses the same root as the status check. Keep a separate
`check-ignore` even at the root, since an empty index and a wildcard rule can
make Git report that the folder is ignored. A failed check remains unreadable.

Read status with NUL delimiters. Preserve literal spaces and non-ASCII names,
and count the destination of a rename or copy once. Reject ambiguous line
boundaries in the worktree metadata. Baseline fingerprints and size accounting
must agree on the exact directory prefix.

Commit attribution and memory lookup only need the main worktree. A commit
hold only needs the common directory. Read each independently and keep the
combined lookup for callers that need both. Never reuse an earlier HEAD across
an admission decision or a run. Private workspaces retain their own Git
authority for all observations.

At commit and completion, a visible checkout requires exit 1 from
`check-ignore -q .`. Exit 0 means the directory is ignored. A failed
command, signal or timeout also makes the size measurement unavailable.
Never count a partial read. Confined workspaces pass their own inventory,
diff and file reader directly to the same counting code under their lease.

Only paths already dirty at launch need a second fingerprint. Each newly
dirty path belongs to the run by the existing ownership rule. Avoid an
extra filesystem lookup per such path while retaining checks on previous
changes.

## Created paths and clean baselines · 21 December 2026

Git quotes names in its human-readable creation summary even when line
counts use NUL separators. A new Arabic filename or a literal tab could
count toward changed lines and still escape the new-file rule. Include
`--raw` with `--numstat -z --relative` in the same diff. Raw additions
and line counts now use the same literal names. Consume both paths of a
rename or copy. The sealed executor obtains these facts within its existing
lease. Line totals still use only numstat records.

When the initial canonical status was clean, the ownership check accepts
every path. Omit the prefix lookup in that case. Keep it when any file was
dirty or the baseline came from another reader. Continue checking visibility
with Git and fail if either the diff or untracked inventory is unavailable.

## Responsive launch checks · 21 December 2026

The canonical checkout reader can run `rev-parse` and `check-ignore`
concurrently without blocking the command handler. Only a visible
worktree needs a subsequent `status -z`. The two readers share the same
parsing and ownership rules. Each launch reads a fresh inventory. Timeouts,
truncation, incomplete records and output beyond the original 1 MiB per
stream cannot establish a clean tree.

Pass through `GIT_CONFIG_NOSYSTEM`, `GIT_CEILING_DIRECTORIES` and
`GIT_ALLOW_PROTOCOL` unchanged, including an empty protocol list. These
restrictions also apply in the isolated portfolio benchmark. Keep prompts
and optional locks off. Use the existing reader when other Git variables
may select a different checkout, configuration or index. Private executors keep their
own inventory. The measure of benefit is response time for other commands
while Git runs. An individual status check can take longer.

## Shared launch observation · 30 December 2026

When dispatch records run commits, the initial order HEAD and the repository's
main worktree can come from one bounded `git worktree list --porcelain -z` at
the order's launch boundary. A linked checkout uses the HEAD from its own exact
entry and attributes commits to the first worktree. This observation follows
launch rechecks and is separate from the earlier size baseline and the end HEAD.

A nested checkout, prunable match or unborn HEAD needs an independent HEAD
read. Explicit Git routing and ambiguous worktree listings use the separate
reads. A private executor keeps authority over its own provenance.

An inherited `GIT_PAGER` affects display only, so the launch can still use the
shared observation. Pass `--no-pager` on the worktree query to keep the porcelain
output independent of that setting. Git routing overrides still use the separate
reads.
