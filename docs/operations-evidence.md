# Incident recovery evidence

Neo projects a change packet for an approved development bug linked to a behavior incident. The report
reads the immutable wizard binding, completed todo, current accepted policy, current verification
and operator pass. The verifier must have run both the failing base test and the passing candidate
test, plus the required checks, independent review and tester. An isolated regression can prove a
defect. An independent experiment tied to the exact behavior contract establishes which defect it
reproduced. A worker's causal explanation remains suspected until the protected confirmation binds
that cause and its experiment to the same current verification and the ledger's support receipt.

The latest deploy proposal must match the incident, todo, target, previous revision, checked head and
policy. The packet names the source tree, manifest, complete service/image set, checks, store receipts
and migration compatibility. A ready packet is available for operator review through the existing
deploy approval flow. A freeze, rollback, superseding deploy, incomplete proof or break-glass action
prevents a ready result.

## Protected inputs

The operator report consumes evidence on the isolated side of the service-monitor filesystem
boundary. Configure it only where workers cannot access the operator identity, private mount,
credentials or receipt writers. The report requires the same worker UID list, ledger and work root
as the protected monitor. Use canonical paths, private mode 0700 directories and mode 0600 regular,
single-link files outside the worker projects. The operator owns the files. A separate protected
producer must collect and publish evidence independently of code-writing workers. The engine
validates those receipts and neither runs scanners nor creates an authoritative receipt for itself.

Run the integrated operator entry point with the protected policy file and the dev incident ID.

```sh
bun --no-env-file tools/ops/operations-evidence.ts /absolute/private/operator/operations.json 42
```

The version 1 policy names `ledger`, `monitor`, `directory`, `workRoot`, `workerUids` and `profile`.
Keep it beside the monitor manifest. The profile pins one project, folder, checkout, target
environment, host and behavior service. It also pins health-watch settings, maximum evidence,
scanner DB and restore ages, the baseline byte digest, scanner profiles, configured application
stores and migration globs. Each scanner profile gives the tool, executable digest and nonempty
coverage entries. An image scanner additionally names the service.

Publish a bounded `current.json` in the protected receipts directory. The schema is version 1 and
uses `confirmation`, `security`, `restore`, `migration` and `rollout` when available. Each target
receipt uses the same subject containing project, checkout, environment, host, SHA, Git tree,
manifest hash and complete service-to-image map. Atomically replace the current bundle after writing
its reports. The independent producers must publish current results, including subsequent failures.
The engine withholds reports if the active bundle or monitor configuration changes during the read.

- **Confirmation** names the incident and episode, verification ID, base and head, exact criterion
  hash, distinguishing experiment hash, classified reproduction evidence hash and check time.
  Include a cause ID only after independently testing that explanation against the exact assertion.
  A reverify needs its own confirmation.
- **Security** holds exact byte digests for a reviewed complete baseline and complete raw Semgrep,
  Gitleaks, OSV and per-service Trivy outputs. Pin the Semgrep rules/scope, secret scope, dependency
  inventory and each image scan in the protected coverage profile. Vulnerability receipts include
  scanner DB time. Findings retain tool, severity, fingerprint, baseline membership and exact
  subject. High and critical findings block this readiness even when already known. Existing
  policy, scanners and release checks retain their usual enforcement.
- **Restore** binds each configured application store to its independently captured newest
  snapshot and isolated restore result. Require the exact store source, snapshot byte digest,
  restored byte digest, schema and counts digest, capture and check times, and intact SQLite
  integrity. Include current failed snapshots and restore attempts. A Neo ledger backup qualifies
  only for a store explicitly configured as that ledger. A scheduler event or a nearby manifest
  cannot establish application restoration.
- **Migration** names the actual previous SHA, exact protected migration-glob inventory digest,
  observed changed migration files, checked time and one compatibility claim for each file.
  Review compares those files to the local Git diff. Unknown coverage blocks readiness.
  Backward-compatible or absent migrations can allow the existing image rollback path.
  Forward-only migrations require an explicit forward fix or approved isolated restore plan.
- **Rollout** names the exact approved deploy, verification and episode, approval reference digest,
  application time, check time and approved health sample digest. An observed recovery additionally
  requires matching live belief, running revision and every service digest, and a healthy watch.
  The current pinned behavior must pass on the expected digest after the rollout and last failure.
  A production report started from a dev repair additionally names the exact protected production
  episode and a `repair` link to the dev incident and episode. Only production behavior can
  substantiate that recovery.

The report has no deployment, migration, rollback, approval or incident-close authority. Synthetic
acceptance exercises use private fixtures and report simulated recovery. They leave protected
producer installation, deployed runtime state, production coverage and operator time unmeasured.

## Local delivery and recovery replay

Run the browser-backed rehearsal with the installed Chromium cache.

```sh
bun --no-env-file test ./tests/operations-delivery.test.ts
```

The test seeds one repository and ledger, measures a wrong answer with HTTP 200 twice, and feeds the captures through the pinned read client. It selects the monitored bug in the authenticated wizard and approves the versioned card. The same task and order carry the actual failing base regression, repaired app, detached verification and operator acceptance. The release fixture hashes the exact Git archive and probes those unpacked bytes after the simulated rollout. The report rejects an earlier probe, a revoked monitor grant, and development evidence for production. The operator CLI refuses to promote the marked fixture deployment even when the simulated receipts are copied into a structurally valid private report directory.

The helper `tests/fixtures/operations/delivery.ts` takes caller-allocated private paths. For independent validation, retain the same run's receipt IDs and capture digests. The replay starts no SDK workers and creates no running deployment.
