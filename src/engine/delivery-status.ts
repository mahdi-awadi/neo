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
  ci: "unknown" | "passed" | "failed" | "pending" | "incomplete";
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
  account?: string;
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
  policy?: string;
  release?: ReleaseRead;
}

const sha = /^[a-f0-9]{40}$/;
const eventLimit = 32;
const validTime = (at: number | undefined, now: number): at is number => Number.isSafeInteger(at) && at! > 0 && at! <= now;

function exactReports(reads: DeliveryReads, scope: DeliveryScope, link: PrLink, now: number) {
  const environment = scope.environment === "prod" ? "production" : scope.environment;
  return reads.github.filter(({fact, repository}) => repository === link.repo && ["github", "githubPr", "githubPrChecks", "githubPrReviews"].includes(fact.service) &&
    fact.environment === environment && fact.revision === link.headSha && fact.issue === "#" + link.number &&
    fact.binding === "reported" && fact.source !== "import" && fact.observedAt >= link.createdAt && validTime(fact.observedAt, now) && freshService(fact.observedAt, now));
}

function currentAttempts(reports: ScopedDeliveryGitHub[]) {
  // A later observation cannot make an earlier attempt current.
  const current = new Map<string, ScopedDeliveryGitHub[]>();
  for (const report of reports) {
    const { run, fact } = report;
    if (!Number.isSafeInteger(fact.runAttempt) || !fact.runAttempt || !/^[1-9]\d{0,18}$/.test(run)) continue;
    const previous = current.get(run) ?? [];
    const attempt = previous[0]?.fact.runAttempt ?? 0;
    if (fact.runAttempt > attempt) current.set(run, [report]);
    else if (fact.runAttempt === attempt) previous.push(report);
  }
  return [...current.values()].map(group => {
    const newest = Math.max(...group.map(({fact}) => fact.observedAt));
    return group.filter(({fact}) => fact.observedAt === newest);
  });
}

function scopedPrEvidence(reports: ScopedDeliveryGitHub[], current: ScopedDeliveryGitHub[], link: PrLink,
  policy: string | undefined, now: number, lastFailure?: number) {
  const proofs = reports.filter(({ fact }) => fact.service !== "github" && fact.source === "read" &&
    fact.prEvidence?.policy === policy && !!policy);
  const related = proofs.filter(({ fact, run, account }) => !!account && fact.prEvidence?.run === run &&
    current.some(basic => basic.fact.source === "read" && basic.run === run && basic.account === account &&
      basic.fact.runAttempt === fact.runAttempt && basic.fact.workflowId === fact.prEvidence?.workflowId));
  const review = related.some(({ fact }) => fact.service === "githubPrReviews" && fact.review === "changes") ? "changes" : "unknown";
  const failed = related.some(({ fact }) => fact.service === "githubPrChecks" && fact.state === "failed");
  const pr = related.find(({fact}) => fact.service === "githubPr");
  const checks = related.find(({fact}) => fact.service === "githubPrChecks");
  const approval = related.find(({fact}) => fact.service === "githubPrReviews");
  if (proofs.length !== 3 || related.length !== 3 || !pr || !checks || !approval || review === "changes" ||
      !related.every(entry => entry.account === pr.account && entry.run === pr.run && entry.fact.prEvidence?.subject === pr.fact.prEvidence?.subject))
    return { complete: false, failed, review };
  const reviewedAt = approval.fact.prEvidence?.decisionAt;
  const checksAt = checks.fact.prEvidence?.checksAt;
  const workflow = current.filter(entry => entry.account === pr.account && entry.run === pr.run && entry.fact.runAttempt === pr.fact.runAttempt);
  const times = [...related, ...workflow].map(({fact}) => fact.observedAt);
  const complete = (pr.fact.state === "open" || (link.state === "merged" && pr.fact.state === "resolved")) &&
    checks.fact.state === "healthy" && (checks.fact.checks ?? 0) > 0 && checks.fact.failedChecks === 0 &&
    approval.fact.state === "healthy" && approval.fact.review === "approved" &&
    validTime(reviewedAt, approval.fact.observedAt) && reviewedAt >= link.createdAt && freshService(reviewedAt, now) &&
    validTime(checksAt, checks.fact.observedAt) && freshService(checksAt, now) && checksAt >= link.createdAt &&
    (lastFailure === undefined || checksAt > lastFailure) && Math.max(...times) - Math.min(...times) < 60_000;
  return { complete, failed, review: complete ? "approved" : "unknown" };
}

function ciStatus(reports: ScopedDeliveryGitHub[], link: PrLink, policy: string | undefined, now: number, lastFailure?: number) {
  const basics = reports.filter(({fact}) => fact.service === "github");
  const groups = currentAttempts(basics);
  const current = groups.flat();
  const { complete, failed, review } = scopedPrEvidence(reports, current, link, policy, now, lastFailure);
  let ci: TaskDelivery["ci"] = "unknown";
  if (failed || current.some(({fact}) => fact.state === "failed" || (fact.failedChecks ?? 0) > 0) ||
      (lastFailure !== undefined && !complete)) ci = "failed";
  else if (groups.length && groups.length === new Set(basics.map(x => x.run)).size &&
      basics.every(({fact}) => Number.isSafeInteger(fact.runAttempt) && (fact.runAttempt ?? 0) > 0)) {
    if (current.every(({fact}) => fact.state === "healthy")) ci = complete ? "passed" : "incomplete";
    else if (current.every(({fact}) => fact.state === "healthy" || fact.state === "pending") &&
        groups.every(group => group.every(({fact}) => fact.state === group[0]?.fact.state))) ci = "pending";
  }
  return {ci, review};
}

/** Match the recorded approval, completed rollout, live belief and complete immutable image set. */
export function recordedDeliveryDeploy(row: DeployRow, live: ReturnType<typeof readLive>, revision: string, earliest: number, now: number): boolean {
  if (row.kind !== "deploy" || row.breakGlass || row.manifest.breakGlass || row.state !== "live" ||
      row.sha !== revision || row.manifest.sha !== revision || !live || live.deployId !== row.id || live.sha !== revision ||
      !row.approvedBy || !row.approvedRef || !Number.isSafeInteger(row.attempt) || row.attempt < 1 ||
      !validTime(row.approvedAt, now) || row.approvedAt < earliest || !validTime(row.startedAt, now) || !validTime(row.endedAt, now) ||
      !validTime(live.at, now) || row.endedAt < row.startedAt || row.startedAt < row.approvedAt || live.at < row.endedAt) return false;
  const { services, images } = row.manifest;
  return !!services.length && services.length <= 64 && new Set(services).size === services.length &&
    Object.keys(images).length === services.length && Object.keys(row.digests).length === services.length &&
    Object.keys(live.digests).length === services.length &&
    services.every(service => /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(images[service] ?? "") &&
      images[service] === row.digests[service] && images[service] === live.digests[service]);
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
  if (!release.exactProof(mergeSha) || !recordedDeliveryDeploy(row, live, mergeSha, mergedAt, now)) return;
  const { services, images } = row.manifest;
  result.release = "recorded";
  result.releaseSha = row.sha;
  result.digests = [...new Set(services.map(service => images[service]!.split("@")[1]!))];
  result.health = observedPinnedHealth(row.samples, row.manifest, row.startedAt!, now);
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
  if (!reports.some(({fact}) => fact.service === "github" || fact.service === "githubPr")) return result;
  result.pull = link.state === "forgotten" ? "unknown" : link.state;
  result.pullNumber = link.number;
  result.next = "ci";
  const events = reads.events(link.id, head);
  const exactEvents = events.filter(e => e.linkId === link.id && e.headSha === head && e.seenAt >= link.createdAt &&
    validTime(e.seenAt, now));
  // CI events record a failed check of this head, even when the reaction was skipped.
  // Expiry only governs display of other feedback and current reports.
  const failures = exactEvents.filter(e => e.kind === "ci");
  const lastFailure = failures.length ? Math.max(...failures.map(e => e.seenAt)) : undefined;
  const recentFeedback = exactEvents.some(e => e.kind !== "ci" && freshService(e.seenAt, now) &&
    e.state !== "withheld" && e.state !== "skipped");
  const {ci, review} = ciStatus(reports, link, reads.policy, now, lastFailure);
  result.ci = events.length > eventLimit && ci !== "failed" ? "unknown" : ci;
  result.feedback = (failures.length > 0 && result.ci !== "passed") || review === "changes" ? "failed" :
    recentFeedback || review === "approved" ? "recorded" : "unknown";
  if (link.state === "closed" || link.state === "paused") { result.next = "pull"; return result; }
  const ciClear = result.ci === "passed" && result.feedback !== "failed";
  if (link.state === "open") {
    if (ciClear) result.next = "merge";
    return result;
  }
  if (link.state !== "merged" || !link.mergeSha || !sha.test(link.mergeSha) ||
      !validTime(link.mergedAt, now) || link.mergedAt < link.createdAt || link.mergedAt > link.updatedAt) {
    result.pull = "unknown";
    result.next = "pull";
    return result;
  }
  result.mergeSha = link.mergeSha;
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
  const policy = ledger.acceptedPolicy(scope.folder);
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
      // Workspace already checks the scoped operator pass. Recheck the policy used by this join.
      return !!(v && policy && v.policyHash === policy.hash && v.id === id && v.result === "pass" &&
        v.headSha === head && validTime(v.endedAt, now));
    },
    links: links.length < PAGE_MAX ? links : [],
    events: (id, head) => ledger.prEvents(id, undefined, {head, limit: eventLimit + 1}),
    github,
    policy: policy?.hash,
    release,
  };
  for (const item of row.items) {
    if (item.todoId !== undefined) item.delivery = projectTaskDelivery(item, scope, reads, now);
  }
}
