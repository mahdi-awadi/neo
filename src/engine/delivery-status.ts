/** Read-only join of existing delivery receipts for one immutable portfolio task. */
import { boundTodoVerification } from "./delivery-proof";
import { manifestHash } from "./deploy-manifest";
import { readLive } from "./deploy-runner";
import { observedPinnedHealth } from "./deploy-health";
import type { DeployTarget, Environment } from "./deploy-types";
import { PAGE_MAX, type DeployRow, type Ledger, type TodoRow } from "./ledger";
import type { PrEvent, PrLink } from "./pr-types";
import { freshService } from "./service-adapters";
import type { ServiceSummary } from "./service-evidence";
import { policyHash, type ResolvedPolicy } from "./verify-policy";
import type { PortfolioItem, PortfolioRow } from "./workspace-portfolio-types";

export interface TaskDelivery {
  local: "unknown" | "verified" | "failed";
  pull: "unknown" | "open" | "paused" | "closed" | "merged";
  pullNumber?: number;
  feedback: "unknown" | "recorded" | "failed";
  ci: "unknown" | "passed" | "failed" | "pending";
  mergeSha?: string;
  mergeProof: "unknown" | "verified";
  release: "unknown" | "recorded" | "failed" | "rolledBack" | "superseded";
  releaseSha?: string;
  digests?: string[];
  health: "unknown" | "observed" | "failed";
  behavior: "unknown";
  next: "local" | "pull" | "ci" | "merge" | "mergeProof" | "release" | "observe";
}

export interface ScopedDeliveryGitHub {
  repository: string;
  run: string;
  fact: ServiceSummary;
}
type DeliveryScope = {project: string; folder: string; environment: Environment};
interface ReleaseRead {
  row: DeployRow;
  live?: ReturnType<typeof readLive>;
  exactProof(revision: string): boolean;
}
export interface DeliveryReads {
  todo(id: number): TodoRow | undefined;
  localProof(todo: TodoRow, id: number, head: string): boolean;
  links: PrLink[];
  events(id: number, head: string): PrEvent[];
  github: ScopedDeliveryGitHub[];
  release?: ReleaseRead;
}

const sha = /^[a-f0-9]{40}$/;
const eventLimit = 32;
const validTime = (at: number | undefined, now: number): at is number => Number.isSafeInteger(at) && at! > 0 && at! <= now;

function exactReports(reads: DeliveryReads, scope: DeliveryScope, link: PrLink, now: number) {
  const environment = scope.environment === "prod" ? "production" : scope.environment;
  return reads.github.filter(({fact, repository}) => repository === link.repo && fact.service === "github" &&
    fact.environment === environment && fact.revision === link.headSha && fact.issue === "#" + link.number &&
    fact.binding === "reported" && fact.observedAt >= link.createdAt && validTime(fact.observedAt, now) && freshService(fact.observedAt, now));
}

function ciStatus(reports: ScopedDeliveryGitHub[], lastFailure?: number): TaskDelivery["ci"] {
  // Select the latest attempt per run. A success from an older attempt or another
  // workflow cannot cover a newer failure or pending attempt.
  const current = new Map<string, ServiceSummary[]>();
  for (const {run, fact} of reports) {
    if (!Number.isSafeInteger(fact.runAttempt) || !fact.runAttempt || !/^[1-9]\d{0,18}$/.test(run)) continue;
    const previous = current.get(run) ?? [];
    const attempt = previous[0]?.runAttempt ?? 0;
    if (fact.runAttempt > attempt) current.set(run, [fact]);
    else if (fact.runAttempt === attempt) previous.push(fact);
  }
  const groups = [...current.values()];
  if (!groups.length) return "unknown";
  const states = groups.map(group => {
    const newest = Math.max(...group.map(fact => fact.observedAt));
    const facts = group.filter(fact => fact.observedAt === newest);
    if (facts.some(fact => fact.state === "failed" || (fact.failedChecks ?? 0) > 0)) return "failed";
    if (lastFailure !== undefined && (lastFailure >= newest ||
        !facts.some(fact => (fact.checks ?? 0) > 0 && fact.failedChecks === 0))) return "failed";
    if (facts.every(fact => fact.state === "healthy")) return "passed";
    if (facts.every(fact => fact.state === "pending")) return "pending";
    return "unknown";
  });
  if (states.includes("failed")) return "failed";
  if (reports.some(({fact}) => !Number.isSafeInteger(fact.runAttempt) || !fact.runAttempt)) return "unknown";
  if (states.every(state => state === "passed") && current.size === new Set(reports.map(x => x.run)).size) return "passed";
  return states.includes("unknown") ? "unknown" : "pending";
}

function releaseStatus(result: TaskDelivery, release: ReleaseRead, mergeSha: string, mergedAt: number, now: number) {
  const { row, live } = release;
  if (row.sha !== mergeSha || row.manifest.sha !== mergeSha) {
    if (row.prevSha === mergeSha && row.state === "live" && live?.deployId === row.id && live.sha === row.sha) {
      result.release = row.kind === "rollback" ? "rolledBack" : "superseded";
    }
    return;
  }
  if (row.breakGlass || row.manifest.breakGlass) return;
  if (row.state === "rolled_back" || (row.kind === "rollback" && row.state === "live")) {
    result.release = "rolledBack";
    return;
  }
  if (["failed", "rollback_failed", "needs_operator"].includes(row.state)) { result.release = "failed"; return; }
  if (row.state === "superseded") { result.release = "superseded"; return; }
  if (row.state !== "live" || !release.exactProof(mergeSha) || !live || live.deployId !== row.id || live.sha !== mergeSha ||
      !row.approvedBy || !row.approvedRef || !Number.isSafeInteger(row.attempt) || row.attempt < 1 ||
      !validTime(row.approvedAt, now) || row.approvedAt < mergedAt || !validTime(row.startedAt, now) || !validTime(row.endedAt, now) ||
      !validTime(live.at, now) || row.endedAt < row.startedAt || row.startedAt < row.approvedAt || live.at < row.endedAt) return;
  const { services, images } = row.manifest;
  if (!services.length || services.length > 64 || new Set(services).size !== services.length ||
      Object.keys(images).length !== services.length || Object.keys(row.digests).length !== services.length ||
      !services.every(service => /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(images[service] ?? "") &&
        images[service] === row.digests[service] && images[service] === live.digests[service])) return;
  result.release = "recorded";
  result.releaseSha = row.sha;
  result.digests = [...new Set(services.map(service => images[service]!.split("@")[1]!))];
  result.health = observedPinnedHealth(row.samples, row.manifest, row.startedAt, now);
}

export function projectTaskDelivery(item: PortfolioItem, scope: DeliveryScope, reads: DeliveryReads, now: number): TaskDelivery {
  const result: TaskDelivery = { local: item.state === "failed" ? "failed" : "unknown", pull: "unknown", feedback: "unknown",
    ci: "unknown", mergeProof: "unknown", release: "unknown", health: "unknown", behavior: "unknown", next: "local" };
  const head = item.checkedRevision;
  if (item.state !== "verified" || !item.todoId || !item.verificationId || !head || !sha.test(head)) return result;
  const todo = reads.todo(item.todoId);
  if (!todo || todo.id !== item.todoId || todo.project !== scope.project || todo.folder !== scope.folder ||
      todo.status !== "done" || !todo.orderId || !reads.localProof(todo, item.verificationId, head)) return result;
  result.local = "verified";
  result.next = "pull";
  const links = reads.links.filter(l => l.project === scope.project && l.folder === scope.folder && l.todoId === todo.id &&
    l.orderId === todo.orderId && l.headSha === head && l.origin === "agent" && l.state !== "forgotten" &&
    validTime(l.createdAt, now) && validTime(l.updatedAt, now) &&
    (l.state === "merged" || freshService(l.updatedAt, now)) &&
    /^[\w.-]+\/[\w.-]+$/.test(l.repo) && Number.isSafeInteger(l.number) && l.number > 0 &&
    l.url === `https://github.com/${l.repo}/pull/${l.number}`);
  if (links.length !== 1) return result;
  const link = links[0]!;
  const reports = exactReports(reads, scope, link, now);
  // A scoped GitHub receipt confirms the repo/PR pair independently of the link.
  if (!reports.length) return result;
  result.pull = link.state === "forgotten" ? "unknown" : link.state;
  result.pullNumber = link.number;
  result.next = "ci";
  const events = reads.events(link.id, head);
  const recent = events.filter(e => e.linkId === link.id && e.headSha === head && e.seenAt >= link.createdAt &&
    validTime(e.seenAt, now) && freshService(e.seenAt, now) && e.state !== "withheld" && e.state !== "skipped");
  const failures = recent.filter(e => e.kind === "ci");
  const lastFailure = failures.length ? Math.max(...failures.map(e => e.seenAt)) : undefined;
  const review = reports.filter(({fact}) => fact.review !== undefined).sort((a, b) => b.fact.observedAt - a.fact.observedAt)[0]?.fact.review;
  result.ci = events.length > eventLimit ? "unknown" : ciStatus(reports, lastFailure);
  result.feedback = (failures.length > 0 && result.ci !== "passed") || review === "changes" ? "failed" :
    recent.length || review === "approved" ? "recorded" : "unknown";
  if (result.ci === "passed" && result.feedback !== "failed") result.next = "merge";
  if (link.state !== "merged" || !link.mergeSha || !sha.test(link.mergeSha) ||
      !validTime(link.mergedAt, now) || link.mergedAt < link.createdAt || link.mergedAt > link.updatedAt) return result;
  result.mergeSha = link.mergeSha;
  const ciClear = result.ci === "passed" && result.feedback !== "failed";
  if (ciClear) result.next = "mergeProof";
  if (head !== link.mergeSha && !reads.release?.exactProof(link.mergeSha)) return result;
  result.mergeProof = "verified";
  if (reads.release) releaseStatus(result, reads.release, link.mergeSha, link.mergedAt, now);
  if (ciClear) result.next = result.release === "recorded" ? "observe" : "release";
  return result;
}

export function attachTaskDelivery(ledger: Ledger, row: PortfolioRow, scope: DeliveryScope, now: number,
  github: ScopedDeliveryGitHub[], target?: DeployTarget) {
  if (!row.items.some(item => item.todoId !== undefined)) return;
  const links = row.items.some(item => item.state === "verified") ?
    ledger.prLinks({ project: scope.project, folder: scope.folder, limit: PAGE_MAX }) : [];
  const deployment = target?.project === scope.project && target.folder === scope.folder && target.env === scope.environment &&
    ledger.deploysFor(scope.project, scope.environment, 1)[0];
  const policy = deployment ? ledger.acceptedPolicy(scope.folder) : undefined;
  let release: ReleaseRead | undefined;
  if (deployment && deployment.project === scope.project && deployment.folder === scope.folder && deployment.env === scope.environment &&
      deployment.host === target?.host && deployment.manifest.project === scope.project && deployment.manifest.env === scope.environment &&
      deployment.manifest.host === deployment.host && deployment.manifest.kind === deployment.kind &&
      deployment.manifestHash === manifestHash(deployment.manifest)) {
    const v = deployment.evidenceId ? ledger.verificationById(deployment.evidenceId) : undefined;
    const evidence = deployment.manifest.evidence;
    const body = policy?.body as ResolvedPolicy | undefined;
    const namedChecksPass = !!(v && body && Array.isArray(body.checks) && body.checks.length &&
      policyHash(body) === policy?.hash && body.checks.every(check => {
        const matching = v.evidence.filter(e => e.kind === "check" && e.name === check.name);
        return matching.length === 1 && matching[0]?.source === "engine" && matching[0].ok &&
          !matching[0].private && matching[0].exit === 0 && !matching[0].timedOut &&
          matching[0].cmd?.length === check.argv.length && check.argv.every((arg, index) => arg === matching[0]?.cmd?.[index]);
      }));
    release = {
      row: deployment, live: readLive(ledger, scope.project, scope.environment),
      exactProof: revision => !!(v && policy && namedChecksPass && v.result === "pass" && v.required.includes("checks") &&
        ["settle", "stop", "reverify", "revision"].includes(v.trigger) &&
        v.headSha === revision && v.headSha === deployment.sha && v.project === scope.project && v.folder === scope.folder &&
        v.policyHash === policy.hash && v.policyHash === deployment.policyHash && "verificationId" in evidence &&
        evidence.verificationId === v.id && evidence.policyHash === v.policyHash && validTime(v.endedAt, now) &&
        (deployment.approvedAt === undefined || v.endedAt <= deployment.approvedAt)),
    };
  }
  const reads: DeliveryReads = {
    todo: id => ledger.todoById(id),
    localProof: (todo, id, head) => {
      const v = boundTodoVerification(ledger, todo)?.row;
      // The portfolio verified state already checks the accepted policy and scoped operator pass.
      return !!(v && v.id === id && v.result === "pass" && v.headSha === head && validTime(v.endedAt, now));
    },
    links: links.length < PAGE_MAX ? links : [],
    events: (id, head) => ledger.prEvents(id, undefined, {head, limit: eventLimit + 1}),
    github,
    release,
  };
  for (const item of row.items) {
    if (item.todoId !== undefined) item.delivery = projectTaskDelivery(item, scope, reads, now);
  }
}
