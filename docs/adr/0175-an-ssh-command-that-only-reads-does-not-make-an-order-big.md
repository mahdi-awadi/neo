# ADR-0175: an ssh command that only reads does not make an order big

**Status:** rejected (2026-12-30). The code has no exemption: every `ssh` command matches `prod`. The operator
first chose "Let read-only checks through" on a decision card. After the two failed builds, the operator chose
"Keep asking for approval" (card `388b791f`). That second answer replaces the first one.

## Context

Every `ssh` command matches the `prod` rule and moves an order to big, even to read a log. The card named the
risk of an exemption: a mistake in the list could let a change through.

## What was tried

Both builds let a command that only reads keep its size. Both failed an adversarial review: a command that
changes something passed with no `prod` hit.

1. **Read each command of the line** with the shell-line reader (commit `822e0f73`, reverted in `bdd3395b`). Six
   groups of holes. The main one: a second `ssh` that the reader missed left no head to catch it.
2. **Accept one shape of the whole line** (not committed; kept in `git stash`, "ssh read-only exemption v2").
   Four holes:
   - `ssh h echo ~+`: the local shell puts the current folder name into the remote command, which then runs.
   - `systemctl is-enabled --image=FILE x` mounts the image and writes to it.
   - `docker compose -f FILE ps` prints part of any file in its error.
   - `pgrep -F` and `journalctl -i` open any path.

The measured gain also went away. A replay of 991 past `ssh` calls let 3 skip the move (18 with the first
build). Most calls are scripts, loops, several calls on one line, or use `sudo` and `$`.

## Why it fails

The guard must know what a local shell, `ssh` and the server's shell will each do with one line, and what every
flag of every listed tool does. Each narrowing removed real uses, and a review still found holes.

## If it is wanted later

Do not extend a list of allowed command lines. Move the check to the server: a key with a forced command that
can only read, so the server enforces it. That changes the production server and needs its own decision.
