// Plan routes pin operator-reviewed subjects. Projections retain only checked facts.
import { z } from "zod";
import type { ServicePlan, ServiceSummary } from "./service-adapters";
import { operationMetricTarget } from "./service-operations-metrics";
import { metricTarget, projectPriorityMetric } from "./service-priority-metrics";
import { commit, digits, ensure, repository, segment } from "./service-shapes";

const host = z.string().max(253); // The shared connection descriptor enforces canonical public HTTPS syntax.
const issueNumber = z.number().int().positive();
const hexId = z.string().regex(/^[a-f0-9]{32}$/);
const traceId = hexId.refine(value => !/^0+$/.test(value));
export const priorityTarget = z.union([
  z.strictObject({ service: z.literal("githubIssue"), repository, number: issueNumber }),
  z.strictObject({ service: z.literal("coolify"), host, applicationId: digits, deployment: segment }),
  z.strictObject({ service: z.literal("cloudflare"), zoneId: hexId }),
  z.strictObject({ service: z.literal("temporal"), host, namespace: segment, workflowId: segment, runId: segment, activityId: segment,
    overdueSeconds: z.number().int().positive().max(86_400) }),
  z.strictObject({ service: z.literal("grafana"), host, namespace: segment, uid: segment }),
  z.strictObject({ service: z.literal("tempo"), host, traceId, serviceName: segment }),
  z.strictObject({ service: z.literal("loki"), host, resource: segment, runId: segment, repository, number: issueNumber }),
  metricTarget, operationMetricTarget,
]);
type Target = z.infer<typeof priorityTarget>;
export const priorityScopes = {
  githubIssue: "issues:read", coolify: "deployments:read", cloudflare: "zone:read", temporal: "workflows:read",
  grafana: "dashboards:read", tempo: "traces:read", loki: "logs:read", docker: "metrics:read",
  postgres: "metrics:read", clickhouse: "metrics:read", redis: "metrics:read", operations: "metrics:read",
} as const satisfies Record<Target["service"], string>;

export function priorityScope(service: string): string | undefined {
  return Object.hasOwn(priorityScopes, service) ? priorityScopes[service as keyof typeof priorityScopes] : undefined;
}

export function priorityRoute(target: Target): [string, string, string] {
  switch (target.service) {
    case "githubIssue": return ["api.github.com", `/repos/${target.repository}/issues/${target.number}`, "v1"];
    case "coolify": return [target.host, `/api/v1/deployments/${target.deployment}`, "v1"];
    case "cloudflare": return ["api.cloudflare.com", `/client/v4/zones/${target.zoneId}`, "v4"];
    case "temporal": return [target.host, `/api/v1/namespaces/${target.namespace}/workflows/${target.workflowId}`, "v1"];
    case "grafana": return [target.host, `/apis/dashboard.grafana.app/v1/namespaces/${target.namespace}/dashboards/${target.uid}`, "v1"];
    case "tempo": return [target.host, `/api/traces/${target.traceId}`, "v1"];
    case "operations": return [target.host, `/neo/v1/operations/${target.signal}/${target.resource}`, "v1"];
    default: return [target.host, `/neo/v1/${target.service}/${target.resource}`, "v1"];
  }
}

type Projection = Pick<ServiceSummary, "state" | "binding"> & Partial<ServiceSummary>;
const githubIssue = z.object({
  repository_url: z.string().max(256), number: issueNumber, state: z.enum(["open", "closed"]), pull_request: z.never().optional(),
});
const deploymentStates = {
  queued: "pending", in_progress: "pending", finished: "healthy", failed: "failed", "cancelled-by-user": "halted", skipped: "manual",
} as const;
const deployment = z.object({
  application_id: z.union([digits, z.number().int().positive().transform(String)]), deployment_uuid: segment,
  commit, status: z.enum(Object.keys(deploymentStates) as Array<keyof typeof deploymentStates>),
});
const zoneStates = { initializing: "pending", pending: "pending", active: "healthy", moved: "halted" } as const;
const zone = z.object({
  success: z.literal(true), errors: z.tuple([]),
  result: z.object({ id: hexId, account: z.object({ id: segment }), status: z.enum(Object.keys(zoneStates) as Array<keyof typeof zoneStates>), paused: z.boolean() }),
});
const dashboard = z.object({
  metadata: z.object({ name: segment, namespace: segment, resourceVersion: z.string().min(1).max(128) }),
});

const workflowStates = {
  WORKFLOW_EXECUTION_STATUS_RUNNING: "pending",
  WORKFLOW_EXECUTION_STATUS_COMPLETED: "healthy",
  WORKFLOW_EXECUTION_STATUS_FAILED: "failed",
  WORKFLOW_EXECUTION_STATUS_CANCELED: "halted",
  WORKFLOW_EXECUTION_STATUS_TERMINATED: "halted",
  WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW: "manual",
  WORKFLOW_EXECUTION_STATUS_TIMED_OUT: "failed",
} as const;
const timestamp = z.iso.datetime().transform(Date.parse);
const activityState = z.enum(["PENDING_ACTIVITY_STATE_SCHEDULED", "PENDING_ACTIVITY_STATE_STARTED", "PENDING_ACTIVITY_STATE_CANCEL_REQUESTED",
  "PENDING_ACTIVITY_STATE_PAUSED", "PENDING_ACTIVITY_STATE_PAUSE_REQUESTED"]);
const workflow = z.object({
  workflowExecutionInfo: z.object({
    execution: z.object({ workflowId: segment, runId: segment }),
    status: z.enum(Object.keys(workflowStates) as Array<keyof typeof workflowStates>),
  }),
  pendingActivities: z.array(z.object({
    activityId: z.string().min(1).max(256), state: activityState, attempt: z.number().int().nonnegative().optional(),
    scheduledTime: timestamp.optional(), lastStartedTime: timestamp.optional(), lastHeartbeatTime: timestamp.optional(),
    lastWorkerIdentity: z.string().max(256).optional(), lastFailure: z.unknown().optional(), heartbeatDetails: z.unknown().optional(),
  })).max(128).default([]),
});

function projectWorkflow(t: Extract<Target, { service: "temporal" }>, raw: unknown, observedAt: number): Projection {
  const { workflowExecutionInfo: { execution, status }, pendingActivities } = workflow.parse(raw);
  ensure(execution.runId === t.runId && execution.workflowId === t.workflowId);
  const matching = pendingActivities.filter(entry => entry.activityId === t.activityId);
  ensure(matching.length <= 1);
  const state = workflowStates[status];
  const activity = matching[0];
  if (!activity) return { binding: "mapped", state };
  ensure(state === "pending");
  const { scheduledTime, lastStartedTime, lastHeartbeatTime } = activity;
  ensure([scheduledTime, lastStartedTime, lastHeartbeatTime].every(
    time => time === undefined || (Number.isSafeInteger(time) && time > 0 && time <= observedAt)));
  if (activity.state !== "PENDING_ACTIVITY_STATE_SCHEDULED") return { binding: "mapped", state };
  ensure(scheduledTime !== undefined);
  const hasProgress = lastStartedTime !== undefined || lastHeartbeatTime !== undefined || !!activity.lastWorkerIdentity ||
    activity.lastFailure != null || activity.heartbeatDetails != null || (activity.attempt ?? 0) > 1;
  const overdue = !hasProgress && observedAt - scheduledTime > t.overdueSeconds * 1000;
  return { binding: "mapped", state: overdue ? "failed" : state, signal: overdue ? "overdue" : "scheduled" };
}

const protobufTraceId = z.union([hexId, z.string().regex(/^[A-Za-z0-9+/]{21}[AQgw]==$/)
  .transform(id => Buffer.from(id, "base64").toString("hex"))]);
const span = z.object({
  traceId: protobufTraceId,
  status: z.object({ code: z.union([z.enum(["STATUS_CODE_UNSET", "STATUS_CODE_OK", "STATUS_CODE_ERROR"]),
    z.literal(0), z.literal(1), z.literal(2)]).optional() }).optional(),
});
const trace = z.object({ resourceSpans: z.array(z.object({
  resource: z.object({ attributes: z.array(z.object({ key: z.string().max(256), value: z.object({ stringValue: z.string().max(1024).optional() }) })).max(128) }),
  scopeSpans: z.array(z.object({ spans: z.array(span).min(1).max(256) })).min(1).max(64),
})).min(1).max(64) });

function projectTrace(t: Extract<Target, { service: "tempo" }>, raw: unknown): Projection {
  const { resourceSpans } = trace.parse(raw);
  let matched = false, errors = 0, count = 0;
  for (const { resource, scopeSpans } of resourceSpans) {
    const names = resource.attributes.filter(attribute => attribute.key === "service.name");
    ensure(names.length === 1 && !!names[0]?.value.stringValue);
    const selected = names[0].value.stringValue === t.serviceName;
    matched ||= selected;
    for (const { spans } of scopeSpans) {
      count += spans.length;
      ensure(count <= 1024);
      for (const { traceId, status } of spans) {
        ensure(traceId === t.traceId);
        if (selected && (status?.code === "STATUS_CODE_ERROR" || status?.code === 2)) errors++;
      }
    }
  }
  ensure(matched);
  return { state: "manual", binding: "mapped", signal: "spanErrors", value: errors };
}

export function projectPriority(plan: Pick<ServicePlan, "identity" | "connection" | "revision">, t: Target, raw: unknown, observedAt: number): Projection {
  switch (t.service) {
    case "githubIssue": {
      const r = githubIssue.parse(raw);
      ensure(r.repository_url === "https://api.github.com/repos/" + t.repository && r.number === t.number);
      return { binding: "mapped", state: r.state === "open" ? "open" : "resolved", issue: "#" + t.number };
    }
    case "coolify": {
      const r = deployment.parse(raw);
      ensure(r.application_id === t.applicationId && r.deployment_uuid === t.deployment && r.commit === plan.revision);
      return { binding: "reported", state: deploymentStates[r.status] };
    }
    case "cloudflare": {
      const { result } = zone.parse(raw);
      ensure(result.id === t.zoneId && result.account.id === plan.connection.account);
      return { binding: "mapped", state: result.paused ? "halted" : zoneStates[result.status] };
    }
    case "temporal": return projectWorkflow(t, raw, observedAt);
    case "grafana": {
      const { metadata } = dashboard.parse(raw);
      ensure(metadata.name === t.uid && metadata.namespace === t.namespace);
      return { binding: "mapped", state: "manual", signal: "dashboard" };
    }
    case "tempo": return projectTrace(t, raw);
    default: return projectPriorityMetric(plan, t, raw, observedAt);
  }
}
