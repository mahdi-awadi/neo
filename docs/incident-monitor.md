# Scoped incident monitoring and development intake

The existing [service monitor](service-evidence.md) can turn current, scoped observations into an incident episode. The existing Workspace bug wizard and versioned plan card handle authorization. The monitor has no task submission, deployment, notification, backup write, or scanner execution capability.

## Configuration

Keep the existing off-by-default service-monitor recipe. In a private, independently reviewed manifest, add the following optional top-level object.

```json
{
  "incidents": {
    "confirmations": 2,
    "maxTasksPerDay": 3,
    "topN": 3,
    "prodTelemetry": "never",
    "severity": { "behavior": "high", "criticalVulnerabilities": "critical" }
  }
}
```

With this block absent, the monitor retains its existing read and status behavior. Set `confirmations` from 2 to 8. This conservative policy requires distinct measurements for every signal, including critical findings. A daily limit of 0 holds development intake. The pass limits and per-pin reservation, retry, and grant checks still apply. Staging remains diagnostic-only. For opted-in production pins, `never` holds reads. A reviewed `redacted` manifest permits only normalized diagnostics and incident proposals for operator inspection. Development work remains a separate authorization.

The protocol uses the operator-controlled metrics proxy. A selection has the existing project, checkout, environment, grant, account and revision pins. Use task and service `operations`, scope `metrics:read`, and the target's fixed signal name, reviewed HTTPS host and resource identifier. This selects exactly one GET at `/neo/v1/operations/<signal>/<resource>`. It sends no caller-provided queries.

| Signal | One recent value | Breach |
| --- | --- | --- |
| `containerHealth` | Actual health check result as 0 or 1 | 0 |
| `latencyMs` | Milliseconds | Above configured limit |
| `queueDepth` | Pending items, integer | Above configured limit |
| `diskFreeBytes` | Free bytes, integer | Below configured limit |
| `cpuPercent` | Percent from 0 to 100 | Above configured limit |
| `scheduledSuccessAge` | Unix seconds of last successful scheduled execution | Age greater than configured cadence in seconds |
| `certificateExpiry` | Unix seconds of certificate expiration | Remaining seconds below configured limit, including expired |
| `backupAge` | Unix seconds of last successful backup | Age greater than configured limit in seconds |
| `highVulnerabilities` | High findings reported by the proxy, integer | Positive |
| `criticalVulnerabilities` | Critical findings reported by the proxy, integer | Positive |
| `behavior` | Result of an independently measured assertion, 0 or 1 | 0 |

The response contains one Prometheus instant-vector entry with its original Unix-seconds sample time. Labels are exactly `__name__` (`neo_<signal>`), `neo_project`, `neo_env`, `neo_account`, `neo_resource`, and `neo_revision`. For behavior, additionally pin the lowercase SHA-256 of the UTF-8 acceptance sentence as target `contract`; require exact `neo_contract` and a 64-hex digest in `neo_capture` from the measured capture. If the manifest pins target `imageDigest`, require the same `neo_image` reported by the proxy. The proxy must measure the actual subject, use a protected producer, preserve source measurement time, and retain the capture independently. Absence, conflicting labels, future or stale measurements, unavailable reads, a replaced checkout, or a suspended grant leave the evidence unavailable. A release or deployment's real runtime identity needs independent proof.

Existing Docker last-seen, database, Temporal and Loki pins retain their original semantics. The five-role graph can identify one correlated operational incident from current exact matching observations. Its component observations share that proposal, and a relationship does not establish a cause. A connected database, a completed deployment and a disappeared or missing 5xx sample cannot establish recovered user behavior. Backup and vulnerability gauges describe incidents only. The restore and review workflows require independent receipts.

## Operator workflow

Run the existing private monitor `tick` and inspect its read-only `status` output. An incident lists the project, checkout, environment, signal, severity, last failure time, age, proof references, and next action with an enumerated reason. A cleared signal remains distinguishable from a verified fix. An independently confirmed recurrence retains the incident ID and changes the episode digest.

A fresh, confirmed development behavior breach within the proposal limits appears in **Workspace → Project wizard → Monitored development incidents** when enforced bug verification is available. Select it, enter the reproduction details, and include the exact reviewed acceptance sentence for the behavior contract. The draft and generated plan carry the incident ID and episode. Review and prepare the plan, then use its versioned approval card. Only that approval can enqueue a remediation todo. Eligibility is checked again on start, review, prepare, approval, enqueue, and dispatch. A changed checkout or base, an expired or revoked pin, a paused project, a different criterion, or a superseded episode requires operator review. Only one todo is linked to an episode, including after cancellation or failure. Verification and explicit human acceptance still apply.

An authenticated operator client can submit the same intake via `POST /api/workspace/wizard`, with the existing session and CSRF controls.

```json
{
  "environment": "dev",
  "kind": "start",
  "flow": "bug",
  "project": "quote",
  "stamp": "<checkout from status>",
  "incident": { "id": 12, "episode": "<episode digest from status>" }
}
```

Production activation requires reviewed host and filesystem isolation as described in the monitor ADR. The monitoring identity alone holds provider credential files. The engine's read-only authorization path requires the protected monitor manifest, ledger, normalized evidence and live grant revision metadata. Provider credential files must remain outside the daemon's view. In a shared or privileged worker deployment without those boundaries, leave incident intake disabled.

## Local rehearsal

Use `tests/fixtures/operations/monitor.ts` with the delivery fixture's real observation. `monitorQuote({operator, ledgerPath, workRoot, project, folder, contract, observed, imageDigest?})` creates a private synthetic grant. It derives pass or fail from the observed HTTP status, returned box count and rendered page. Supply a separate `observeBroken` or candidate capture for each sample, using its original measured time and capture digest. The fixture injects only DNS and transport into the actual read client. `sample` retains the pinned revision and `repin` explicitly rotates it. A test clock can advance connection rate windows without rewriting producer timestamps. Behavior observations and synthetic artifact receipts establish local rehearsal evidence only.
