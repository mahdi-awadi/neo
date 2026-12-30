import { needsServiceExport, type ServicePlan } from "./service-adapters";
import { priorityScopes } from "./service-priority";

type Task = "workflow" | "api" | "database" | "deployment" | "issue" | "container" | "zone" | "dashboard" | "trace" | "ci" | "signal" | "release" | "operations";
interface ServiceCapability {
  task: Task;
  mode: "direct" | "proxy" | "event" | "import";
  scope: string;
}

const catalogue = {
  githubPr: { task: "ci", mode: "direct", scope: "pull_requests:read" },
  githubPrChecks: { task: "ci", mode: "direct", scope: "actions:read" },
  githubPrReviews: { task: "ci", mode: "direct", scope: "pull_requests:read" },
  github: { task: "ci", mode: "direct", scope: "actions:read" },
  cloud: { task: "deployment", mode: "direct", scope: "run.revisions.get" },
  firebase: { task: "release", mode: "direct", scope: "firebaseappdistro.releases.list" },
  play: { task: "release", mode: "direct", scope: "releases:read" },
  apple: { task: "release", mode: "direct", scope: "builds.read" },
  meta: { task: "signal", mode: "direct", scope: "subscriptions:read" },
  sentry: { task: "issue", mode: "direct", scope: "event:read" },
  githubIssue: { task: "issue", mode: "direct", scope: priorityScopes.githubIssue },
  coolify: { task: "deployment", mode: "direct", scope: priorityScopes.coolify },
  cloudflare: { task: "zone", mode: "direct", scope: priorityScopes.cloudflare },
  temporal: { task: "workflow", mode: "direct", scope: priorityScopes.temporal },
  grafana: { task: "dashboard", mode: "direct", scope: priorityScopes.grafana },
  tempo: { task: "trace", mode: "direct", scope: priorityScopes.tempo },
  loki: { task: "api", mode: "proxy", scope: priorityScopes.loki },
  docker: { task: "container", mode: "proxy", scope: priorityScopes.docker },
  postgres: { task: "database", mode: "proxy", scope: priorityScopes.postgres },
  clickhouse: { task: "database", mode: "proxy", scope: priorityScopes.clickhouse },
  operations: { task: "operations", mode: "proxy", scope: priorityScopes.operations },
  redis: { task: "database", mode: "proxy", scope: priorityScopes.redis },
} as const satisfies Record<ServicePlan["target"]["service"], ServiceCapability>;

export function serviceCapability(plan: ServicePlan): ServiceCapability {
  const { target } = plan;
  const capability = catalogue[target.service];
  if (target.service === "github" && target.webhook) return { ...capability, mode: "event" };
  if (target.service === "meta" && target.webhook) return { ...capability, mode: "event", scope: "feed.read" };
  if (needsServiceExport(target)) return { ...capability, mode: "import" };
  return { ...capability };
}

/** A matching catalogue entry describes a diagnostic capability. Execution still requires a current grant. */
export function selectService(plan: ServicePlan, request: { project: string; environment: string; task: string; intent: string }): ServiceCapability | undefined {
  const { identity, connection, request: pin } = plan;
  const capability = serviceCapability(plan);
  if (plan.target.service === "meta" && plan.target.webhook && plan.target.webhook.field !== "feed") return;
  if (request.intent !== "diagnose" || capability.task !== request.task || capability.mode === "import" ||
    identity.project !== request.project || identity.environment !== request.environment ||
    connection.project !== identity.project || connection.environment !== identity.environment || connection.name !== identity.name ||
    connection.provider !== plan.target.service || connection.scopes.length !== 1 || connection.scopes[0] !== capability.scope ||
    connection.actions.length !== 1 || connection.maxCostMicros !== 0 || connection.maxCallsPerMinute !== 1) return;
  const action = connection.actions[0];
  if (action?.method === "GET" && action.name === pin.action && action.schemaHash === pin.schemaHash &&
    action.scope === capability.scope && action.costMicros === 0) return capability;
}
