import { z } from "zod";
import type { ServicePlan, ServiceSummary } from "./service-adapters";
import { operationMetricTarget, projectOperationMetric } from "./service-operations-metrics";
import { ensure, measure, sampledTime, segment } from "./service-shapes";

export const metricType = z.enum(["docker", "postgres", "clickhouse", "redis"]);
export const metricTarget = z.strictObject({
  service: metricType, host: z.string().max(253), resource: segment, limit: measure.positive(),
});

const metricNames: Record<z.infer<typeof metricType>, string> = {
  docker: "container_last_seen", postgres: "pg_stat_database_numbackends",
  clickhouse: "ClickHouseMetrics_TCPConnection", redis: "redis_connected_clients",
};
const absent = z.never().optional();
const vector = z.object({
  status: z.literal("success"), error: absent, errorType: absent,
  warnings: z.tuple([]).optional(), infos: z.tuple([]).optional(),
  data: z.object({ resultType: z.literal("vector"), result: z.tuple([z.object({
    metric: z.record(z.string().max(128), z.string().max(256)).refine(labels => Object.keys(labels).length <= 64),
    value: z.tuple([z.number().positive(), z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,9})?$/)]),
    histogram: absent, values: absent, histograms: absent,
  })]) }),
});
const maximumVectorAge = 300_000;

type MetricPlan = Pick<ServicePlan, "identity" | "connection" | "revision">;
type Projection = Pick<ServiceSummary, "state" | "binding"> & Partial<ServiceSummary>;
type LogTarget = { service: "loki"; resource: string; runId: string; repository: string; number: number };

export function projectPriorityMetric(plan: MetricPlan, target: z.infer<typeof metricTarget> | LogTarget | z.infer<typeof operationMetricTarget>, raw: unknown, observedAt: number): Projection {
  const { identity, connection, revision } = plan;
  const { data: { result: [{ metric, value: [seconds, decimal] }] } } = vector.parse(raw);
  const sampledAt = sampledTime.parse(Math.round(seconds * 1000));
  ensure(sampledTime.safeParse(observedAt).success && seconds <= observedAt / 1000 &&
    observedAt - sampledAt < maximumVectorAge);
  ensure(metric.neo_project === identity.project && metric.neo_env === identity.environment &&
    metric.neo_account === connection.account && metric.neo_resource === target.resource &&
    !metric.__error__ && !metric.__error_details__);
  if (target.service === "operations") return projectOperationMetric(plan, target, metric, decimal, sampledAt);
  ensure(/^(?:0|[1-9]\d{0,11})(?:\.0{1,9})?$/.test(decimal));
  const value = measure.parse(Number(decimal));

  if (target.service === "loki") {
    ensure(value > 0 && metric.neo_revision === revision && metric.neo_run === target.runId &&
      metric.neo_repo === target.repository && metric.neo_issue === String(target.number));
    return { state: "failed", binding: "reported", signal: "http5xx", value, sampledAt };
  }

  ensure(metric.__name__ === metricNames[target.service]);
  const { limit } = target;
  if (target.service === "docker") {
    ensure(metric.container_label_com_docker_compose_project === identity.project &&
      metric.container_label_com_docker_compose_service === target.resource && value > 0 && value <= seconds);
    return { state: seconds - value > limit ? "failed" : "manual", binding: "mapped", signal: "lastSeen", value, limit, sampledAt };
  }

  if (target.service === "postgres") ensure(metric.datname === target.resource);
  return { state: value >= limit ? "failed" : "manual", binding: "mapped", signal: "connections", value, limit, sampledAt };
}
