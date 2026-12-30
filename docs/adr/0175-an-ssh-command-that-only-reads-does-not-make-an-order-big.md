# ADR-0175: an ssh command that only reads does not make an order big

**Status:** accepted (2026-12-30). Amends ADR-0174 and ADR-0072 (decision 5, the upgrade guard).

## Context

Every `ssh` command matched the `prod` rule and moved an order to big, even to read a log. The operator chose
"Let read-only checks through" on a decision card (2026-12-30). The card named the risk: a mistake in the list
could let a change through.

## Decision

`src/engine/ssh-read.ts` decides whether one `ssh` call provably only reads. If it does, the guard gives it no
command head, so no command rule sees it. Any doubt keeps the old result.

- Only the allowed `ssh` options. No tunnel, proxy command, config file or local command. A remote command is
  required (none is an interactive shell). Nothing feeds its input.
- The remote text is read as the server gets it: quotes removed, then split at `;`, `|`, `&&`, `||` and new
  lines. **Every** part must be on the list. `$`, backticks, redirects (except `2>&1` and `/dev/null`), `&`,
  brackets and globs refuse the whole call.
- The list is a code constant. It holds file and system readers, `docker ps|logs|images|stats|top`,
  `docker compose ps|logs|images|top|ls`, `systemctl` status queries and `journalctl` without its changing
  flags. `sudo` or `sudo -n` may stand before a listed command.
- A word that names a secret file refuses the call (the `secrets` size rule, plus `.ssh`, `.aws`, `shadow`,
  `/proc` and similar).
- Text that the shell-line reader cannot read faithfully (nested `sh -c`, substitutions, non-ASCII) refuses the
  whole line.
- `scp`, `sftp` and `rsync` stay big. They copy data.

## Alternatives rejected

- **A list of dangerous commands.** It fails open: a command nobody listed passes.
- **A config knob for the list.** A wrong entry opens the production server without a plan or a review.
- **Read heredoc scripts (`ssh h bash -s <<EOF`).** It needs a full shell parser.
- **Remove `ssh` from the rule.** The operator did not choose it.

## Consequences

- **The gain is small.** A replay of past `ssh` calls shows that most are scripts, loops or `$` expansions. Those
  stay big. A check passes only when it is written as plain commands.
- **Accepted risk:** the list is the guarantee. The guard is defence in depth and does not stop a worker that
  hides a command on purpose.
- **Not covered:** the secret check reads names. A log or `docker logs` can still print a secret.
