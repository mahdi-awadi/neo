# Push Trivy committed-tree correctness (#1289)

Status: ready for a bounded local repair. Decision: ADR-0104. Scope: the push layer's Trivy input only.

## Problem and terms

The pre-push **scan layer** currently checks a mutable working folder for Trivy misconfiguration findings. Its publication subject is instead the complete committed tree at each pushed tip. Use CONTEXT.md's existing **Scan layer**, **Finding**, **Fingerprint**, **Security baseline** and **Missing part**. No new glossary term is needed.

The regression evidence is `.security/reports/push-20261108-124607.json`: nine high DS-0002 findings from ignored local research. The code defect is `tools/security/scan.sh:run_trivy_fs` mounting `$repo` for push. Fix the source identity, not the finding threshold.

## Interface and implementation seam

Add one internal helper under `tools/security/` with a small interface: given a repository, the existing revision arguments and a fresh owned temporary root, resolve distinct positive commit tips and produce complete isolated snapshots or an explicit error. Reuse existing `scan.sh` temporary-directory cleanup, Docker invocation, `specs` accumulation and `findings.ts` normalization. Do not build a new scanner framework.

Git is authoritative for ref resolution and tree/blob content. Parse tree entries with NUL-safe Git plumbing, not line splitting or shell interpolation. Materialize raw committed bytes (for example `ls-tree -z` plus `cat-file --batch`); do not honor `export-ignore`, `.gitignore` or clean/smudge filters. Snapshot filenames may contain spaces, tabs or newlines. Do not follow a repository symlink while writing a file.

Resolve the existing hook form `<tip>... --not --remotes` and manual default `HEAD --not --remotes`; keep positive tips even if exclusions make their historical commit range empty. Deduplicate resolved commit SHAs. A bad expression, non-commit tip or empty/ambiguous publication subject must fail explicitly. Deletion-only pushes remain governed by the existing hook, which does not invoke a tip scan for them.

Internal symlinks may be preserved only when their entire chain resolves inside the snapshot; escaping, absolute-outside, cyclic or otherwise unsafe links fail explicitly. Unsupported Git entries (including gitlinks whose target contents cannot be supplied from this repository) fail visibly rather than pretending a complete tree was scanned. Do not remove the original link or clone. Snapshot directories and partial outputs are removed by the existing scan lifetime cleanup.

Mount each snapshot read-only at the original repository path inside the Trivy container. Keep existing scanner flags/exclusions and pinned image. Run each tip separately, log its SHA, save a distinct result file and append every output to the existing report inputs. Finding file paths and fingerprints must not contain random snapshot directory names or tip prefixes. Repeated findings may be deduplicated only by the existing normalizer behavior; never overwrite an earlier tip's findings with a later result.

## Acceptance criteria

- AC1: A new high finding in an ordinary committed Dockerfile still blocks push. An untracked or ignored untracked local Dockerfile is absent from the push snapshot.
- AC2: A force-added tracked file matching `.gitignore` is included; a committed `export-ignore` file is included. No ignore rule is used as a new scanner exclusion.
- AC3: An unsafe committed Dockerfile remains scanned when the working copy is corrected, deleted or replaced; uncommitted files cannot change the publication scan result.
- AC4: With two pushed tips, a high finding present only on either tip blocks. Duplicate tips scan once; a tip already reachable from a remote still gets a tree scan. The historical Gitleaks range remains byte-for-byte equivalent to its existing invocation.
- AC5: Paths containing whitespace and safe internal symlinks materialize correctly. Link escapes, cycles, unsupported entries and corrupt/missing Git objects fail explicitly without reading/writing outside the snapshot or scanning the working tree as fallback.
- AC6: Revision/snapshot failures produce a nonzero push result and an actionable diagnostic; partial snapshot directories are cleaned. Such errors are not converted into a scanner outage or a successful empty scan.
- AC7: Trivy outputs from every tip are included in the normal report; paths/fingerprints remain repository-relative and stable across temporary roots. Existing new high/critical findings continue to block and existing baseline comparison is unchanged.
- AC8: Full/nightly and baseline inputs remain the entire working folder under their existing exclusions. Existing Docker/scanner-outage behavior and other scan layers are unchanged. No baseline, hook-disable flag, frozen check file, scanner threshold or installed host file is edited.

## Validation and execution

Extend the existing fake-Docker integration fixture in `tests/security-scan.test.ts` so it observes the mounted snapshot and emits a controlled high finding based on its committed contents. This proves behavior without using the unavailable Docker daemon. Add focused helper tests only where error/path cases are clearer at its interface. Each acceptance criterion first fails against the old behavior, then passes with the repair. Test full/baseline inputs without writing the real project baseline.

The supported executor requested in #944 must then run the real pinned Trivy/security scan and the installed pre-push gate against the intended commit. A source repair alone does not clear the old report or update the installed kit. Record how the supported route selects/applies the reviewed kit; preserve configured hooks and host-local state. The existing normal dev push authorization remains valid once all gates pass.

This is a small local correctness repair: one helper, one scanner call path and regression tests, with no migration, auth, money, production deployment, destructive operation or new product-policy choice. It may build autonomously under the current order. If implementation expands to additional scanners, changes baseline/outage policy, introduces an executor or alters production configuration, stop that expanded work for a separate design.
