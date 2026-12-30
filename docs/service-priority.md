# Scoped service diagnostics

A service selection fixes one project, environment, account, subject, checkout revision and HTTPS GET. The selection hash covers every field. The store pins one scope, a zero-cost call budget and one call per minute. Configure a separate minimal grant per subject through the existing operator workflow. Request routing continues to require the current settings revision, expiry and scope of the grant, public DNS and pinned TLS, and the Solo check. The catalogue classifies diagnostic capability. Credentials and transport access stay in the operator process.

| Selection | Task | Mode | Scope label | Normalized evidence |
| --- | --- | --- | --- | --- |
| `githubIssue` | `issue` | Direct | `issues:read` | Open or closed issue on the exact repository and issue number. [GitHub endpoint](https://docs.github.com/en/rest/issues/issues#get-an-issue) |
| `coolify` | `deployment` | Direct | `deployments:read` | Job state and exact reported commit for one application deployment. [Endpoint](https://coolify.io/docs/api/endpoints/deployments/get-deployment-by-uuid), [states](https://github.com/coollabsio/coolify/blob/main/app/Enums/ApplicationDeploymentStatus.php) |
| `cloudflare` | `zone` | Direct | `zone:read` | Zone registration and paused state in the selected account. [Zone details](https://developers.cloudflare.com/api/zones/methods/get/) |
| `temporal` | `workflow` | Direct | `workflows:read` | Workflow status for the exact run. An activity past its SLA qualifies as overdue only while scheduled with no prior progress or retry. [Endpoint](https://github.com/temporalio/api/blob/master/temporal/api/workflowservice/v1/service.proto#L643), [activity fields](https://github.com/temporalio/api/blob/master/temporal/api/workflow/v1/message.proto#L264), [states](https://github.com/temporalio/api/blob/master/temporal/api/enums/v1/workflow.proto) |
| `grafana` | `dashboard` | Direct | `dashboards:read` | Versioned dashboard presence in one namespace. [Dashboard endpoint](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/dashboard/#get-dashboard) |
| `tempo` | `trace` | Direct | `traces:read` | Historical error-span count scoped to one trace and service. [Tempo endpoint](https://grafana.com/docs/tempo/latest/api_docs/#querying-traces-by-id), [trace object](https://github.com/grafana/tempo/blob/main/pkg/tempopb/tempo.proto#L311), [OTLP trace status](https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/trace/v1/trace.proto#L302) |
| `docker` | `container` | Proxy | `metrics:read` | Exporter last-seen time and age limit for one Compose service and project. [cAdvisor metrics](https://github.com/google/cadvisor/blob/master/docs/storage/prometheus.md) |
| `postgres` | `database` | Proxy | `metrics:read` | Backend count and threshold for one database, via `pg_stat_database_numbackends`. [postgres_exporter collector](https://github.com/prometheus-community/postgres_exporter/blob/master/collector/pg_stat_database.go) |
| `clickhouse` | `database` | Proxy | `metrics:read` | TCP connections and threshold on one server via `ClickHouseMetrics_TCPConnection`. [ClickHouse metrics](https://clickhouse.com/docs/reference/system-tables/metrics#tcpconnection) |
| `redis` | `database` | Proxy | `metrics:read` | Connected clients and threshold on one Redis instance via `redis_connected_clients`. [redis_exporter](https://github.com/oliver006/redis_exporter/blob/master/exporter/exporter.go) |
| `loki` | `api` | Proxy | `logs:read` | A positive HTTP 5xx count with exact revision, workflow run, repository and issue from structured request logs. [Loki HTTP API](https://grafana.com/docs/loki/latest/reference/loki-http-api/) |

The limits describe observed facts. Coolify's `finished` reports a successful deployment job. Cloudflare's active zone reports zone state. Database measurements below threshold and historical traces use the `manual` summary state. A database threshold crossing or an old container last-seen observation uses `failed` for that specific signal. A Grafana dashboard read verifies that the versioned object exists. Application health, certificate validity, traffic routing, rollback and currently serving revisions require separate evidence.

The catalogue selects exact project, environment, task and `diagnose` intent. Development actions and production changes stay in their approval workflows. Labels are Neo's grant labels. Verify the provider's corresponding permissions separately. For legacy reads the catalogue uses:

- GitHub Actions `ci` with `actions:read`. A webhook pin classifies as `event` and uses the signed receiver path.
- Cloud Run `deployment` with `run.revisions.get`.
- Firebase App Distribution `release` with `firebaseappdistro.releases.list`.
- Google Play `release` with `releases:read`.
- App Store Connect and TestFlight `release` with `builds.read`.
- Meta `signal` reads with `subscriptions:read`. Signed feed subscriptions select `event` with `feed.read`.
- Sentry `issue` with `event:read`.

Selections with an export-only supplement stay outside monitoring. Legacy one-shot selections retain their existing scope labels and verification. Linear remains available as scoped operator-supplied issue evidence for Sentry. Hostinger, certificate observations and backup checks remain outside this catalogue.

## Protected metrics gateway

An operator-managed gateway owns each fixed `GET /neo/v1/{service}/{resource}` alias. Scope each alias to one tenant and static upstream query. Authorize the path and method together with the gateway credential. The gateway holds exporter or Loki authority, restricts ingress and egress, and returns bounded JSON. Neo requires the native successful instant vector envelope, one result, labels, one decimal integer measurement and one epoch-seconds sample timestamp. Empty vectors, multiple series, partial data, warnings, errors and future or five-minute-old samples fail closed. For Temporal, Grafana or Tempo installations that need tenant header translation, use a protected, read-only gateway for the exact provider path.

Use stable labels `neo_project`, `neo_env`, `neo_account` and `neo_resource`. Set them through trusted upstream relabeling or trusted log ingestion from tenant-bound sources. The database alias maps to the pinned resource, with the PostgreSQL `datname` equal to the selected resource. Keep the two Compose labels `container_label_com_docker_compose_project` and `container_label_com_docker_compose_service` equal to the selected project and resource. Preserve native Prometheus metric names. Enforce those identities upstream as well as in Neo.

For a synthetic PostgreSQL alias, a fixed PromQL query preserves `__name__` and filters by the original scrape time. Substitute operator-configured labels and freshness policy when preparing the alias. [Prometheus API](https://prometheus.io/docs/prometheus/latest/querying/api/), [time functions](https://prometheus.io/docs/prometheus/latest/querying/functions/#timestamp)

```promql
pg_stat_database_numbackends{neo_project="canary",neo_env="dev",neo_account="metrics-fixture",neo_resource="checkout",datname="checkout"}
and
(
  time() - timestamp(pg_stat_database_numbackends{neo_project="canary",neo_env="dev",neo_account="metrics-fixture",neo_resource="checkout",datname="checkout"})
  < 90
)
```

The vector timestamp is the evaluation time. Filter out old exporter samples at the source, synchronize clocks and use a slightly delayed evaluation time or an existing short-lived immutable evaluation with the original timestamp. Neo records observation time when the request starts and rejects responses whose evaluation timestamp is later. Keep the gateway delay, cache lifetime and source freshness inside the monitor's configured window. Expiry or incomplete upstream results should fail the read. Keep gateway transport limited to the configured path and read identity. Raw database credentials, Docker sockets, generic network tunnels and arbitrary query parameters are outside this interface.

## Five-member synthetic observation

The members below share project `canary`, environment `dev` and revision `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`. Each uses its own reviewed account, connection name and credential reference. These are selection targets for an isolated checkout with the corresponding synthetic revision. The test substitutes injected provider responses.

| Member | Target |
| --- | --- |
| Workflow | `{"service":"temporal","host":"reads.example.com","namespace":"test","workflowId":"checkout","runId":"16d175df-5e91-4eb6-925d-24df89be5f09","activityId":"payment","overdueSeconds":100}` |
| API | `{"service":"loki","host":"reads.example.com","resource":"checkout","runId":"16d175df-5e91-4eb6-925d-24df89be5f09","repository":"demo/canary","number":42}` |
| Database | `{"service":"postgres","host":"reads.example.com","resource":"checkout","limit":50}` |
| Deployment | `{"service":"coolify","host":"reads.example.com","applicationId":"7","deployment":"deployment-9"}` |
| Issue | `{"service":"githubIssue","repository":"demo/canary","number":42}` |

For the Loki alias, the selected API emits HTTP status, actual workflow run ID, build SHA and issue reference in trusted structured telemetry. The fixed LogQL query aggregates requests while retaining those labels extracted from the source record. Stream scoping and tenant permissions apply before parsing. Reserve the four correlation label names for extracted fields to prevent collisions with stream labels. [Loki metric queries](https://grafana.com/docs/loki/latest/query/metric_queries/)

```logql
sum by (neo_project, neo_env, neo_account, neo_resource, neo_revision, neo_run, neo_repo, neo_issue) (
  count_over_time(
    {neo_project="canary",neo_env="dev",neo_account="logs-fixture",neo_resource="checkout"}
    | json neo_revision="commit_sha", neo_run="workflow_run_id",
           neo_repo="issue_repository", neo_issue="issue_number", status="status"
    | status >= 500 | status < 600
    | __error__=""
    | neo_revision="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    | neo_run="16d175df-5e91-4eb6-925d-24df89be5f09"
    | neo_repo="demo/canary" | neo_issue="42"
    [2m]
  )
)
```

A positive Loki sample with these labels links observed API errors to the selected run, issue and revision. The matching Temporal activity, report of the completed Coolify job, current issue state and database measurement remain independent observations. A zero or absent Loki observation supplies no recovery evidence. Resource membership depends on the operator's reviewed mapping. The correlation establishes common identifiers and an observation window. Causation and verified release readiness require separate checks.

```sh
bun --no-env-file test ./tests/service-priority.test.ts ./tests/service-priority-capabilities.test.ts
```

The fixtures exercise the production parser, pin and grant checks and read client with injected DNS and transport. Operator isolation, reviewed grants, gateway deployment and telemetry labeling must be established before activating monitoring.
