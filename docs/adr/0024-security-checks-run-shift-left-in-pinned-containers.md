# Security checks run shift-left, in pinned scanner containers

**Status:** accepted (2026-10-08)

Every project gets the same security checks, at four layers, from one kit in `tools/security/`:
the write-time hook (each file a worker edits), pre-commit (staged files), pre-push (the commit
range, dependencies, Dockerfiles, security tests) and a nightly sweep (everything, git history,
images, an SBOM, DAST against dev URLs). Every scanner runs from a digest-pinned Docker image, so
nothing is installed on the host. Only **new** high or critical findings block. A project's
existing findings are recorded once as its **baseline**: they are tracked, never blocking. A
missing Docker or scanner only warns: a scanner outage must never stop editing or committing.

## The write-time scan must be fast

The hook runs after every edit, so its cost is paid many times a turn. The first build took
36.7 s for one file. Measured on `src/frontends/web.ts` (2026-10-08, load ≈ 7 on 8 cores):

| Cost | Seconds |
|---|---|
| `docker run` (container start) | ≈ 2.5 |
| semgrep's Python wrapper start | ≈ 3 |
| 12 registry packs, 1 096 rules, many duplicated or for other languages | ≈ 20 |

So the write-time layer now:

1. **Uses per-language merged rule files**, built when the packs are downloaded
   (`rules.ts build`). Each file holds only the rules for that language, with no duplicate ids.
   `generic.secrets` rules go in one `common` file. For a TS file, 1 096 rules become about 250.
2. **Runs osemgrep** (`semgrep --experimental`, the native CLI). It finds the same results on the
   rule fixtures and starts in 0.8 s, not 3.6 s.
3. **Executes in a warm container.** It is started once, with no network, a read-only root and no
   host mounts except the rules. The files to scan are streamed in with `tar` and removed afterwards.
4. **Runs gitleaks in parallel** in its own warm container.

The deep layers (push, nightly) use the same merged files plus `security-audit`.

## Considered options

- **Install semgrep and gitleaks on the host.** Rejected: the operator rule is that everything runs
  in Docker, and a host install drifts from the pinned version.
- **Mount `/` (or `/home`) into a long-lived container so it can see any repo.** Rejected: it gives a
  scanner image read access to every secret on the host. Streaming the few files to scan costs
  milliseconds.
- **Scan only the custom rules at write time.** Rejected: the OWASP and secrets packs catch what the
  custom rules do not. Merging keeps them and removes only the waste.
- **Semgrep's server mode / LSP.** Rejected: not in the OSS CLI as a stable interface.

## Consequences

- One container per scanner and kit copy stays up between scans. The image digest
  determines when to recreate it. The next scan starts any missing containers.
- As of 21 December 2026 both scanners use Docker's `--init` to collect exited
  children. The names `neo-sec-semgrep-<kit hash>-init` and
  `neo-sec-gitleaks-<kit hash>-init` prevent an upgrade from reusing or
  interrupting a legacy container. Retire the older pair once idle.
- Findings name repo-relative paths and rule ids without the config's directory prefix, so a
  baseline gives the same fingerprints in every checkout and worktree.


## Amendment 2026-11-12 — how much a push scans is the operator's host setting

Operator order: "it is not right to run the security check for every small change I code and publish; I decide to
run security or not." A push of two small eticket-v3 commits waited about 25 minutes: 10 on the host's single
Go-analysis lock (a second scan held it) and the rest in the whole-repo Go dependency analysis, which every push
ran even when no dependency changed.

- `pushScan` in the kit's `host.json` sets the push layer for the host: `deep` (unset, or any other value) is every
  layer as before; `quick` is gitleaks on the pushed commits and semgrep on their changed files; `off` scans nothing
  and the push goes on. The file is the host's own: the installer keeps it, and `--host-env` now keeps its other keys.
- The deep scan is on demand: `/security-scan` runs `scan.sh push` with `NEO_PUSH_SCAN=deep`, every layer whatever
  the host says. The environment can only raise the level; no variable lowers it, so a worker cannot switch a deep
  host off for one push.
- Unchanged: the write-time hook and the pre-commit scan (semgrep and gitleaks on every edited and committed file),
  the nightly sweep (every repo, dependencies included) and the baseline.

Consequence with `quick` or `off`: a dependency with a known vulnerability, a Dockerfile or misconfiguration finding,
a newly reachable Go vulnerability and a failing project security test are found by `/security-scan` or the nightly
sweep, not at `git push`. With `off`, a secret in a commit made without the pre-commit hook is not caught at push.

## Amendment 2026-11-26: the scan scales to what the change touches

Operator order: do what each task needs, not the whole scan after every small task. Unset `pushScan`
used to mean `deep`; a text or style change paid for osv, trivy and the security tests.

- New level `auto` (the default for a readable `host.json` with no `pushScan`): `tools/security/scope.ts`
  classifies the pushed commits' paths and added lines as `deep` or `quick` (rules in
  `docs/security-checks.md`). A missing or unreadable `host.json`, or any scope failure, is `deep`.
- `scan.sh scope <repo> [range]` prints the verdict and scans nothing. The worker rule runs it and
  calls `/security-scan` only on `deep`. `/security-scan` stays always-deep (operator rule).
- Unchanged: `deep`/`quick`/`off`, `NEO_PUSH_SCAN=deep`, write-time, pre-commit, nightly, baseline.
  A new high or critical finding blocks at every level.

Rejected: keep `deep` and ask workers to set `quick` (a prompt, not code; the environment may only
raise the level); default `quick` (misses dependency and Dockerfile changes); let an AI pick the
scope (a code check on paths and added lines is cheap, repeatable and fails closed).
Consequence: path and pattern rules can miss a risky change in a plain file; the nightly sweep and
`/security-scan` still cover it. The installed kit at `~/.claude/security` changes only after
`bun tools/security/install.ts` (ADR-0054: built on dev, not live).
