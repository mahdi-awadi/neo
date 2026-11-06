# Production is diagnosed through read-only tools fenced at the data layer

**Status:** proposed — waits for operator decision 5 (world-class plan W2, todo #1181). Only Decision 1 (the data
policy gate, default `never`) is built in W2; the rest is designed here and built after the decision.
Spec: `docs/superpowers/specs/2026-11-06-wcca-w2-find-the-bug.md` §6.2 · Plan: `docs/superpowers/plans/2026-11-06-wcca-w2.md` (T31, T32).
Related: ADR-0024 (security kit), ADR-0030/0039 (secret guard), ADR-0062 (MCP secrets by env reference), ADR-0067
(history firewall), ADR-0070 (the prod-ops SSH identity exception), ADR-0084 D3 (workers run as the engine's user),
ADR-0086 (incidents).

## Context

A bug that only shows in production needs production evidence: logs, traces, grouped errors. The plan's global
constraint is that production is reached only through engine-owned tools backed by credentials the engine holds.
Three facts shape the design:

- Workers run as the engine's own unix user (ADR-0084 D3). Anything in a worker's environment or process tree, an MCP
  server's token included, is readable by the worker. A fence that lives only in a tool's flags is tool-level.
- Production telemetry can hold customer data (names, phones, booking references). Customer data must not reach a
  subscription worker unless the operator decides it may, and then only redacted.
- The research report (2026-11-02, note `bug_finding_and_diagnosis.md`) records that Grafana's MCP server has a
  `--disable-write` flag and `--loki-enforced-matchers`, that Tempo warns trace data returned to an agent may be
  forwarded to a model provider, and that the consistent recipe is read-only enforcement at the data layer plus
  redaction in the log pipeline before any tool returns data.

Decision 5 has two parts the operator owns: the stack (Grafana with Loki and Tempo, or SigNoz; GlitchTip or a
self-hosted Sentry for error grouping), and the data policy (may redacted production telemetry reach a subscription
worker at all).

## Decision (proposed)

1. **The data policy is code.** `observability.prodTelemetry` is `"never"` (default) or `"redacted"`. With `never`, no
   production telemetry reaches any worker: production incident sources are refused (ADR-0086), and the telemetry
   tools serve only `dev` environments. `redacted` is set only after decision 5 confirms that redaction runs in the
   log pipeline, before storage. This part is built in W2.
2. **Engine-owned read-only tools.** Workers get in-process tools on the `neo` server, never the vendor's MCP server:
   `telemetry_count`, `telemetry_logs` and `telemetry_trace`. The input is structured (labels from an allow-list, plain
   text filters, a time range), never a raw LogQL or TraceQL string, so a worker cannot widen a query by escaping it.
   The engine composes the selector: the fixed matchers (project, environment) come from config and the folder,
   never from the brief or the arguments.
3. **Count first, enforced.** `telemetry_logs` is refused unless a `telemetry_count` with the same selector ran in the
   same session within `countFreshMs` and returned at most `maxLines`. Line and byte caps apply, and every call is an
   `events` row.
4. **The fence is at the data layer.** The engine holds a read-only credential per project and environment in its own
   `.env`. The credential's own scope (a per-project tenant or a scoped read-only account, as the chosen stack
   provides) limits what it can read. The variable names go into the worker env scrub, so a worker never sees them.
   The fixed matchers are defence in depth.
5. **Redaction twice.** The pipeline redacts first (decision 5). The engine then drops any line where the
   secret-pattern check (`secret-patterns.ts`) or the configured PII patterns match. A redacted line is counted and
   reported as withheld.
6. **Error grouping is read by the engine.** The GlitchTip or Sentry issue list is read by the incident ingest
   (ADR-0086) with a read-only token the engine holds. Workers see only the incident row: title, counts, fingerprint and
   a checked excerpt.
7. **Operator paths only.** The tools attach on dispatch and project sessions, never on ingress or a customer chat,
   never on a consult, never on a loop. A missing backend tells the worker "observability unavailable", never an empty
   result.

## Rejected (proposed)

- **The vendor's MCP server per worker** (for example Grafana's, with `--disable-write` and enforced matchers). Its
  token would sit in the worker's process tree. With workers running as the engine's user, the flags would be the
  only fence, and the "credentials the engine holds" constraint would break. If the operator prefers it anyway, it
  needs a token whose own scope is one project, read-only.
- **Raw query strings from the worker.** An enforced matcher must survive any input; composing the selector from
  structured fields is simpler and safer than parsing and rewriting a query.
- **A summariser over bulk telemetry.** Datadog's published lesson: summarising everything picked the wrong cause;
  hypothesis-scoped queries fixed it.
- **Workers reading production logs over SSH.** ADR-0070 is a prod-ops-only exception, never widened.
- **Copying production logs to the dev host.** The host rules forbid copying production data without approval.
- **Unredacted production telemetry.** It can hold customer data.

## Consequences

- W2 ships the policy gate only. The W2 exit criterion "can read production telemetry through a fenced read-only
  tool" is met after decision 5 and T31/T32.
- Choosing the stack picks one adapter (Loki and Tempo HTTP APIs, or the SigNoz query API) and one tracker adapter
  (GlitchTip implements much of Sentry's issue API; the adapter must be tested against the chosen one).
- The operator's decision must also name the scoping mechanism of the credential (item 4 of this ADR's Decision) and
  the redaction transform in the pipeline.
