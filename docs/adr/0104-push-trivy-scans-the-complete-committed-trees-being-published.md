# ADR-0104: Push Trivy scans the complete committed trees being published

Status: accepted for the local repair of #1289 (2026-11-08). Applying the installed host kit still requires the supported executor. No publication, deployment or restart authority is added.

## Context

`tools/security/scan.sh` takes pushed revisions for its pre-push layer, but `run_trivy_fs` mounts the working folder. The 2026-11-08 push report therefore includes nine high DS-0002 findings in an ignored third-party research clone. Conversely, a locally corrected or deleted file could hide unsafe content that remains in a pushed commit. Neither behavior binds the publication scan to its subject.

## Decision

For **push only**, Trivy misconfiguration scanning reads an isolated snapshot of the entire committed tree of each distinct positive revision in the hook's existing revision expression. Snapshot identity is the resolved commit SHA. Exclusion revisions such as `--not --remotes` continue to control historical scans, but do not remove a pushed tip from Trivy coverage merely because it is already reachable from another remote ref.

Use Git object plumbing and the existing Bun tooling, behind one small snapshot helper. Materialize committed bytes without applying ignore rules, archive export rules or checkout filters. Snapshot paths must remain inside a fresh owned temporary directory. Preserve safe internal symlinks; reject an escaping, cyclic or unsupported tree entry explicitly rather than silently dropping it. The scanner container receives the snapshot read-only at the existing repository path so repository-relative finding identities stay stable. Each tip gets its own output file; all outputs feed the existing findings normalizer and high/critical blocking decision.

Resolving or materializing the requested publication subject is a correctness prerequisite: failure blocks this push with the affected revision/path and a reason. Scanner/Docker outages retain their existing policy. Full/nightly and baseline scans retain their existing working-folder input and behavior. Semgrep, dependency scans, Hadolint, Go scanning, security tests and Gitleaks historical range are unchanged.

## Rejected alternatives

- Ignore the specific research directory or accept its fingerprints: that hides the symptom and does not prevent dirty working files from hiding committed defects.
- Scan changed paths only: unchanged configuration is part of the published tree too; relationships among files matter.
- Scan only HEAD: another branch or several refs can be pushed.
- `git archive`: committed `.gitattributes` can mark a vulnerable file `export-ignore` and omit it.
- Copy the working tree or use checkout filters: local changes or transformations would still determine the bytes scanned.
- Replace the entire scan pipeline or scanner engine: unnecessary for the proven Trivy scope defect and risks unrelated coverage.

## Consequences

Publication findings concern the source being published; ignored local research remains covered by the unchanged full/nightly scan. A malformed or unsupported publication tree is a visible blocker. No baseline migration, suppression, new dependency or check-policy change is required. The checked-in implementation does not change the installed hook until the supported executor applies and verifies it.
