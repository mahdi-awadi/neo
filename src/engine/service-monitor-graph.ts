import { measuredAt } from "./service-monitor-fact";
import { incidentRoles, type MonitorPin } from "./service-monitor-scope";
import type { MonitorRecord } from "./service-monitor-state";

type Role = typeof incidentRoles[number];
const chosen = (pins: MonitorPin[], role: Role) => pins.find(pin => pin.task === role && pin.mode !== "event")!;

/** Compare independent, locked observations. Resource membership is operator mapped. */
export function serviceIncidentGraph(pins: MonitorPin[], evidence: ReadonlyMap<string, MonitorRecord>) {
  const members = incidentRoles.map(role => {
    const pin = chosen(pins, role);
    const record = evidence.get(pin.ref);
    if (!record) return { role, pin: pin.ref };
    const { fact, digest } = record;
    return { role, pin: pin.ref, digest, observedAt: fact.observedAt, measuredAt: measuredAt(fact), source: fact.source,
      state: fact.state, binding: fact.binding, signal: fact.signal, value: fact.value, limit: fact.limit };
  });
  const result = (state: "correlated" | "partial" | "no-current-incident", reasons: string[], links: Role[] = []) =>
    ({ state, nodes: members, reasons, links });
  const [workflowPin, apiPin, databasePin, deploymentPin, issuePin] = incidentRoles.map(role => chosen(pins, role)) as
    [MonitorPin, MonitorPin, MonitorPin, MonitorPin, MonitorPin];
  const workflow = evidence.get(workflowPin.ref)?.fact;
  const api = evidence.get(apiPin.ref)?.fact;
  const database = evidence.get(databasePin.ref)?.fact;
  const deployment = evidence.get(deploymentPin.ref)?.fact;
  const issue = evidence.get(issuePin.ref)?.fact;
  if (!workflow || !api || !database || !deployment || !issue ||
    [workflow, api, database, deployment, issue].some(fact => fact.source !== "read"))
    return result("partial", ["missing-current-read"]);
  const observed = [workflow, api, database, deployment, issue].map(measuredAt);
  if (Math.max(...observed) - Math.min(...observed) > apiPin.scope.windowMs) return result("partial", ["outside-window"]);
  const { target: workflowTarget } = workflowPin.plan;
  const { target: apiTarget } = apiPin.plan;
  const { target: issueTarget } = issuePin.plan;
  if (workflowTarget.service !== "temporal" || apiTarget.service !== "loki" || issueTarget.service !== "githubIssue" ||
    deploymentPin.plan.target.service !== "coolify" || !["postgres", "clickhouse", "redis"].includes(databasePin.plan.target.service))
    return result("partial", ["incompatible-target"]);
  if (workflowTarget.runId !== apiTarget.runId || issueTarget.repository !== apiTarget.repository ||
    issueTarget.number !== apiTarget.number) return result("partial", ["different-linked-subject"]);
  if (workflow.signal !== "overdue" || workflow.state !== "failed" || api.signal !== "http5xx" || api.state !== "failed" ||
    !(api.value && api.binding === "reported") || issue.state !== "open" || deployment.state !== "healthy" ||
    deployment.binding !== "reported" || database.signal !== "connections" || database.value === undefined ||
    database.limit === undefined || database.binding !== "mapped") return result("no-current-incident", ["unmet-observation"]);
  return result("correlated", [], ["workflow", "issue", "deployment"]);
}
