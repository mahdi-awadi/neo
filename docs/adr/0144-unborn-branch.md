# ADR 0144 · Recognize a repository before its first commit

Accepted for local development on 2026-12-19.

An initialized checkout has a branch name before it has a commit. Resolving HEAD and reading
the log both fail at this point. Repeating those reads every hour produced 43 scan errors in
two days for a single checkout.

After an unsuccessful HEAD read, require Git's porcelain v2 initial object marker and a named
branch. The project view can show that name and dirty files while leaving the last commit and
push count absent. The scan defers branch checks only with a successful empty local ref listing
and no configured or remote default base. Keep existing attention items until the branches
can be assessed. Continue checking files and worktrees. A failed probe supplies no evidence.

The next scan reads the repository afresh. A first commit needs no configuration change.
