// Internal read model. Only fields explicitly selected below may cross the console boundary.
// No git commands, worker launches or network reads. Revisions always come from the ledger.
import { basename } from "node:path";
import type { LegRole, LegState } from "./changeset-types";
import { attachTaskDelivery, type ScopedDeliveryGitHub } from "./delivery-status";
import { manifestHash } from "./deploy-manifest";
import type { MobileProject } from "../../contracts/ui";
import { hasOwnCardEditor, textAnswerRefusal } from "./decision-settle";
import type { Environment, DeployState } from "./deploy-types";
import { PAGE_MAX, type Ledger, type StoredVerification, type WorkspaceFacts } from "./ledger";
import type { Registry } from "./registry";
import { sessionFacts, workspaceActivity, type SessionFact, type WorkspaceActivity, type WorkspaceSource } from "./workspace-activity";
import type { ProjectRegistry } from "./project-registry";
import type { ProjectSummary } from "./project-view";
import { findSecret } from "./secret-patterns";
import type { ObserveGitHubReport, ServiceSummary } from "./service-evidence";
import { goalView, type Goal } from "./workspace-goals";
import { mapped, productTarget, type Product } from "./workspace-product";
import { canDelegatePortfolio } from "./workspace-portfolio";
import type { PortfolioView } from "./workspace-portfolio-types";
import { portfolioView } from "./workspace-portfolio-view";
import { preparedWizardScopes } from "./workspace-wizard-scope";

export interface WorkspaceProject extends MobileProject {
  activity: WorkspaceActivity;
  recent: WorkspaceFacts["recent"];
  canCompose?: true;
  lastOrderAt?: number;
  product?: string;
  services: ServiceSummary[];
  goals: ReturnType<typeof goalView>[];
  mapped: boolean;
  needs: number;
  consoleDecisionAt?: number;
  decisions: Array<{ id: string; question: string; options: string[]; createdAt: number }>;
  tests: Array<{ name: string; ok: boolean; durationMs?: number }>;
  verification?: { id: number; result: StoredVerification["result"]; endedAt: number };
  impacts: Array<{ api: string; client: string; revision?: string; version?: string; result: "unknown" | "pass" | "fail" | "unavailable" }>;
  changes: Array<{ id: number; role: LegRole; state: LegState; revision?: string; verificationId?: number }>;
  deploy?: { state: DeployState; revision: string; sameRevision: boolean; pinned: boolean; verificationId?: number };
}
export interface WorkspaceView {
  plannerEnabled?: boolean;
  portfolio?: PortfolioView;
  version: 1;
  at: number;
  companion: boolean;
  environment: Environment;
  graph: "accepted" | "unavailable" | "invalid";
  projects: WorkspaceProject[];
  total: number;
}

export interface WorkspaceDeps {
  ledger: Ledger;
  registry: ProjectRegistry;
  sessions: Registry | SessionFact[];
  composeFolders?: ReadonlySet<string>;
  list: { rows: ProjectSummary[]; total: number };
  companion: boolean;
  now: number;
  products?: Array<{ product: Product; reviewed?: string }>;
  services?: (project: string, visible: (fact: ServiceSummary) => boolean,
    observeGitHub?: ObserveGitHubReport, checkout?: string) => ServiceSummary[];
  goals?: Goal[];
  includePortfolio?: boolean;
  workRoot?: string;
}
const safeName = (v: string) => /^[\w.-]{1,100}$/.test(v) && !findSecret(v);
const revision = (v: string | undefined) => v && /^[0-9a-f]{40}$/.test(v) ? v : undefined;
const safeText = (v: string, max: number) => !!v.trim() && v.length <= max && !findSecret(v) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e]/u.test(v);

function exactVerification(ledger: Ledger, p: WorkspaceSource, id?: number, head?: string, order?: string) {
  if (!id || !head || !order) return;
  const v = ledger.verificationById(id);
  return v && v.project === p.name && v.folder === p.folder && v.headSha === head && v.orderId === order ? v : undefined;
}

function projectRead(ledger: Ledger, p: WorkspaceSource, facts: WorkspaceFacts, activity: WorkspaceActivity, queued: number,
  hidden: ReadonlyMap<string, number>): WorkspaceProject {
  const order = facts.latest;
  const head = revision(order?.headSha);
  const v = exactVerification(ledger, p, order?.verificationId, head, order?.id);
  const checks = v?.evidence.filter(e => !e.private && ["check", "contract", "migration", "acceptance"].includes(e.kind)) ?? [];
  const tests = checks.map(e => ({
    name: safeText(e.name, 160) ? e.name : "", ok: e.ok === true,
    ...(Number.isFinite(e.durationMs) ? { durationMs: e.durationMs } : {}),
  })).sort((a, b) => Number(a.ok) - Number(b.ok));
  const failed = tests.filter(t => !t.ok).length;
  let consoleDecisionAt: number | undefined;
  const decisions = facts.decisions.flatMap(d => {
    if (d.project !== p.name || (d.folder && d.folder !== p.folder) || d.tainted || !d.orderId || d.orderId.startsWith("engine:")) return [];
    if (d.spec) {
      // Only Console can present a structured form. Offer a project link,
      // never its reference, contents or a generic answer control.
      if (p.needs && d.kind === "decision" && !consoleDecisionAt && (hidden.get("dec:" + d.id) ?? -1) < d.createdAt) {
        const o = ledger.orderById(d.orderId);
        if (o?.source === "neo" && o.folder === p.folder) consoleDecisionAt = d.createdAt;
      }
      return [];
    }
    if (!d.options?.length || d.options.length > 8 || !safeText(d.question, 600) || !d.options.every(x => safeText(x, 140)) ||
        hasOwnCardEditor(d.question) || textAnswerRefusal(d, ledger)) return [];
    const o = ledger.orderById(d.orderId);
    if (o?.source !== "neo" || o.folder !== p.folder) return [];
    return [{ id: d.id, question: d.question, options: d.options, createdAt: d.createdAt }];
  });
  const changes = facts.legs.filter(l => l.folder === p.folder).map(l => {
    const sha = revision(l.headSha);
    const verificationId = exactVerification(ledger, p, l.verificationId, sha, l.orderId)?.id;
    return { id: l.changesetId, role: l.role, state: l.state, revision: sha, verificationId };
  });
  return {
    name: p.name, needs: p.needs, health: p.health, activity, queued, recent: facts.recent, lastOrderAt: order?.createdAt,
    decisions, ...(consoleDecisionAt !== undefined ? { consoleDecisionAt } : {}),
    impacts: [], clients: [], changes, services: [], goals: [], mapped: false,
    revision: head, tests: tests.slice(0, 40), passed: tests.length - failed, failed,
    ...(v ? { verification: { id: v.id, result: v.result, endedAt: v.endedAt } } : {}),
  };
}

function deployment(ledger: Ledger, p: WorkspaceProject, folder: string, environment: Environment, host?: string): WorkspaceProject["deploy"] {
  const row = ledger.deploysFor(p.name, environment, 1)[0];
  if (!row || row.folder !== folder || (host && row.host !== host)) return;
  const m = row.manifest;
  if (!revision(m.sha) || row.sha !== m.sha || m.project !== p.name || m.env !== environment ||
      row.host !== m.host || row.kind !== m.kind || manifestHash(m) !== row.manifestHash) return;
  const pinned = m.services.length > 0 && new Set(m.services).size === m.services.length &&
    m.services.length === Object.keys(m.images).length && m.services.length === Object.keys(row.digests).length &&
    m.services.every(s => m.images[s] === row.digests[s] && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(m.images[s] ?? ""));
  const v = row.evidenceId && ledger.verificationById(row.evidenceId);
  const verified = v && v.result === "pass" && v.headSha === row.sha && v.folder === folder && v.project === p.name &&
    !!v.policyHash && v.policyHash === row.policyHash && "verificationId" in m.evidence &&
    m.evidence.verificationId === v.id && m.evidence.policyHash === row.policyHash;
  return { state: row.state, revision: m.sha, sameRevision: m.sha === p.revision, pinned,
    ...(verified ? { verificationId: v.id } : {}) };
}

export type WorkspaceSources = Pick<WorkspaceDeps, "ledger" | "registry" | "sessions" | "list" | "now" | "includePortfolio" | "workRoot">;

export function workspaceSources(d: WorkspaceSources) {
  const graph = d.registry.graph();
  // A service report is indexed by project name. Never attach it, an actionable card, or a
  // phone grant to whichever of two equally named checkouts happened to be returned first.
  const byName = new Map<string, string>();
  const ambiguous = new Set<string>();
  function bind(name: string, folder: string) {
    if (basename(folder) !== name || (byName.has(name) && byName.get(name) !== folder)) ambiguous.add(name);
    byName.set(name, folder);
  }
  const work = d.ledger.workspaceTasks();
  for (const f of d.ledger.folders()) bind(basename(f), f);
  const sessions = Array.isArray(d.sessions) ? d.sessions : sessionFacts(d.sessions, d.now, d.list.rows);
  for (const { projectFolder } of sessions) bind(basename(projectFolder), projectFolder);
  for (const t of work) bind(t.project, t.folder);
  for (const r of d.list.rows) bind(r.name, r.folder);
  for (const n of graph.projects()) bind(n, graph.entry(n)!.folder);
  const prepared = d.includePortfolio === true ? preparedWizardScopes(d.ledger, d.workRoot) : [];
  for (const scope of prepared) bind(scope.project, scope.folder);
  // Rank before capping the expensive evidence reads. A busy project near the
  // end of the alphabet must remain visible among hundreds of idle projects.
  const sources: WorkspaceSource[] = [...d.list.rows];
  const known = new Set(sources.map(p => p.name));
  if (d.includePortfolio !== false) {
    for (const name of graph.projects()) {
      if (!known.has(name) && !ambiguous.has(name)) {
        sources.push({ name, folder: graph.entry(name)!.folder, health: "unknown", needs: 0 });
        known.add(name);
      }
    }
  }
  for (const { project: name, folder } of prepared) {
    if (!known.has(name) && !ambiguous.has(name)) {
      sources.push({ name, folder, health: "unknown", needs: 0 });
      known.add(name);
    }
  }
  const visible = workspaceActivity(sessions, work, sources)
    .filter(({p}) => safeName(p.name) && !ambiguous.has(p.name));
  const selected = visible.sort((a, b) => a.priority - b.priority).slice(0, PAGE_MAX);
  return { graph, ambiguous, byName, work, selected, total: visible.length };
}

export function workspaceView(d: WorkspaceDeps, environment: Environment = "dev"): WorkspaceView {
  const { graph, ambiguous, work, selected, total } = workspaceSources(d);
  const rows = selected.map(r => r.p);
  const facts = d.ledger.workspaceFacts(rows, 20, 5);
  const hidden = new Map<string, number>();
  if (facts.some(row => row.decisions.some(item => item.spec))) {
    for (const pin of d.ledger.listPins()) if (pin.state === "unpinned") hidden.set(pin.ref, pin.at);
  }
  const projects = selected.map(({p, activity, queued}, i) => projectRead(d.ledger, p, facts[i]!, activity, queued, hidden));
  for (const [i, p] of projects.entries()) {
    const folder = rows[i]!.folder;
    if (d.composeFolders?.has(folder) && !/\s/.test(folder)) p.canCompose = true;
  }
  const all = new Map(projects.map(p => [p.name, p]));
  const folders = new Map(rows.map(r => [r.name, r.folder]));
  const seen = new Set<string>();
  const invalid = graph.problems().length || graph.projects().some(n => ambiguous.has(n)) || graph.projects().some(name => {
    const accepted = graph.entry(name)!;
    if (seen.has(accepted.folder) || (folders.has(name) && folders.get(name) !== accepted.folder)) return true;
    seen.add(accepted.folder);
    return false;
  });
  const status = invalid ? "invalid" : graph.projects().length ? "accepted" : "unavailable";
  const portfolio = d.includePortfolio === false ? undefined : portfolioView(d.ledger, rows, work, d.now, {
    partial: total > rows.length || ambiguous.size > 0,
    canDelegate: scope => environment === "dev" && canDelegatePortfolio(scope, d.workRoot),
  });
  const deliveryRows = new Map(portfolio?.rows.map(row => [row.project, row]));
  for (const p of projects) {
    // A review and its checks belong to one exact head. Never carry them
    // forward when the operator switches revisions or the latest SHA is unknown.
    const visible = (s: ServiceSummary) => s.environment === (environment === "prod" ? "production" : environment)
      && (s.service !== "github" || (!!p.revision && s.revision === p.revision));
    const github: ScopedDeliveryGitHub[] = [];
    const row = deliveryRows.get(p.name);
    const revisions = new Set(row?.items.flatMap(item => item.state === "verified" && item.checkedRevision ? [item.checkedRevision] : []));
    p.services = d.services?.(p.name, visible, revisions.size ? (fact, scope) => {
      if (fact.environment === (environment === "prod" ? "production" : environment) &&
          revisions.has(fact.revision) && github.length <= 64) github.push({ ...scope, fact });
    } : undefined, folders.get(p.name)).filter(visible) ?? [];
    const delivery = (target?: ReturnType<ProjectRegistry["target"]>) => {
      if (row) attachTaskDelivery(d.ledger, row, { project: p.name, folder: folders.get(p.name)!, environment },
        d.now, github.length <= 64 ? github : [], target);
    };
    p.goals = d.goals?.filter(g => g.project === p.name).map(g => goalView(d.ledger, g, d.now)) ?? [];
    const entry = graph.entry(p.name)?.entry;
    if (!entry || invalid) { delivery(); continue; }
    if (entry.system && safeName(entry.system)) p.product = entry.system;
    const match = d.products?.find(x => x.product.name === p.product);
    const repos = match && mapped(d.registry, match.product);
    const inScope = (project: string) => {
      if (!match) return environment === "dev";
      const identity = repos?.get(project)?.targets[environment]?.identity;
      return !!identity && !!productTarget(d.registry, match.product, project, identity, environment, match.reviewed);
    };
    if (!inScope(p.name)) { delivery(); continue; }
    delivery(d.registry.target(p.name, environment));
    p.mapped = true;
    p.deploy = deployment(d.ledger, p, folders.get(p.name)!, environment, d.registry.target(p.name, environment)?.host);
    for (const api of entry.provides) {
      if (!safeName(api.name) || graph.providerOf(api.name)?.project !== p.name) continue;
      const clients = graph.consumersOf(api.name);
      if (clients.some(c => !safeName(c) || !inScope(c))) continue;
      const cells = d.ledger.cellsForApi(api.name, environment);
      for (const client of clients) {
        const sha = all.get(client)?.revision;
        const cell = sha && p.revision ? cells.find(c => c.provider === p.name && c.consumer === client &&
          c.providerSha === p.revision && c.consumerSha === sha) : undefined;
        const version = repos?.get(client)?.dependencies[api.name];
        p.impacts.push({ api: api.name, client, revision: sha, result: cell?.result ?? "unknown",
          ...(version && safeText(version, 40) ? { version } : {}) });
      }
    }
    p.clients = [...new Set(p.impacts.map(i => i.client))].sort();
  }
  return { version: 1, at: d.now, companion: d.companion, environment, graph: status, projects, total,
    ...(portfolio ? { portfolio } : {}) };

}
