// Internal read model. Only fields explicitly selected below may cross the console boundary.
// No git commands, worker launches or network reads. Revisions always come from the ledger.
import { basename } from "node:path";
import type { LegRole, LegState } from "./changeset-types";
import { manifestHash } from "./deploy-manifest";
import type { MobileProject } from "../../contracts/ui";
import { hasOwnCardEditor, textAnswerRefusal } from "./decision-settle";
import type { Environment, DeployState } from "./deploy-types";
import type { Ledger, StoredVerification } from "./ledger";
import type { ProjectRegistry } from "./project-registry";
import type { ProjectSummary } from "./project-view";
import { findSecret } from "./secret-patterns";
import type { ServiceSummary } from "./service-evidence";
import { goalView, type Goal } from "./workspace-goals";
import { mapped, productTarget, type Product } from "./workspace-product";

export interface WorkspaceProject extends MobileProject {
  product?: string;
  services: ServiceSummary[];
  goals: ReturnType<typeof goalView>[];
  mapped: boolean;
  needs: number;
  decisions: Array<{ id: string; question: string; options: string[]; createdAt: number }>;
  tests: Array<{ name: string; ok: boolean; durationMs?: number }>;
  verification?: { id: number; result: StoredVerification["result"]; endedAt: number };
  impacts: Array<{ api: string; client: string; revision?: string; version?: string; result: "unknown" | "pass" | "fail" | "unavailable" }>;
  changes: Array<{ id: number; role: LegRole; state: LegState; revision?: string; verificationId?: number }>;
  deploy?: { state: DeployState; revision: string; sameRevision: boolean; pinned: boolean; verificationId?: number };
}
export interface WorkspaceView {
  plannerEnabled?: boolean;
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
  activeFolders?: string[];
  list: { rows: ProjectSummary[]; total: number };
  companion: boolean;
  now: number;
  products?: Array<{ product: Product; reviewed?: string }>;
  services?: (project: string, visible: (fact: ServiceSummary) => boolean) => ServiceSummary[];
  goals?: Goal[];
}
const safeName = (v: string) => /^[\w.-]{1,100}$/.test(v) && !findSecret(v);
const revision = (v: string | undefined) => v && /^[0-9a-f]{40}$/.test(v) ? v : undefined;
const safeText = (v: string, max: number) => !!v.trim() && v.length <= max && !findSecret(v) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e]/u.test(v);

function exactVerification(ledger: Ledger, p: ProjectSummary, id?: number, head?: string, order?: string) {
  if (!id || !head || !order) return;
  const v = ledger.verificationById(id);
  return v && v.project === p.name && v.folder === p.folder && v.headSha === head && v.orderId === order ? v : undefined;
}

function projectRead(ledger: Ledger, p: ProjectSummary): WorkspaceProject {
  const last = ledger.lastOrderAt(p.folder);
  const orders = last === undefined ? [] : ledger.ordersInWindow(p.folder, last, last + 1, 2);
  // An ambiguous latest order is not evidence. Neither is a customer run.
  const order = orders.length === 1 && ledger.orderById(orders[0]!.id)?.source === "neo" ? orders[0] : undefined;
  const head = revision(order?.headSha);
  const id = order && ledger.orderFacts(order.id).verificationId;
  const v = exactVerification(ledger, p, id, head, order?.id);
  const checks = v?.evidence.filter(e => !e.private && ["check", "contract", "migration", "acceptance"].includes(e.kind)) ?? [];
  const tests = checks.map(e => ({
    name: safeText(e.name, 160) ? e.name : "", ok: e.ok === true,
    ...(Number.isFinite(e.durationMs) ? { durationMs: e.durationMs } : {}),
  })).sort((a, b) => Number(a.ok) - Number(b.ok));
  const failed = tests.filter(t => !t.ok).length;
  const decisions = ledger.openDecisionsFor(p.name, p.folder, 20).flatMap(d => {
    if (d.project !== p.name || (d.folder && d.folder !== p.folder) || d.tainted || d.spec || !d.orderId || d.orderId.startsWith("engine:") ||
        !d.options?.length || d.options.length > 8 || !safeText(d.question, 600) || !d.options.every(x => safeText(x, 140)) ||
        hasOwnCardEditor(d.question) || textAnswerRefusal(d, ledger)) return [];
    const o = ledger.orderById(d.orderId);
    if (o?.source !== "neo" || o.folder !== p.folder) return [];
    return [{ id: d.id, question: d.question, options: d.options, createdAt: d.createdAt }];
  });
  const changes = ledger.legsOfProject(p.name, 5).filter(l => l.folder === p.folder).map(l => {
    const sha = revision(l.headSha);
    const verificationId = exactVerification(ledger, p, l.verificationId, sha, l.orderId)?.id;
    return { id: l.changesetId, role: l.role, state: l.state, revision: sha, verificationId };
  });
  return {
    name: p.name, needs: p.needs, health: p.health, queued: p.queue, decisions, impacts: [], clients: [], changes, services: [], goals: [], mapped: false,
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

export function workspaceView(d: WorkspaceDeps, environment: Environment = "dev"): WorkspaceView {
  const graph = d.registry.graph();
  // A service report is indexed by project name. Never attach it, an actionable card, or a
  // phone grant to whichever of two equally named checkouts happened to be returned first.
  const byName = new Map<string, string>();
  const ambiguous = new Set<string>();
  function bind(name: string, folder: string) {
    if (basename(folder) !== name || (byName.has(name) && byName.get(name) !== folder)) ambiguous.add(name);
    byName.set(name, folder);
  }
  for (const f of [...d.ledger.folders(), ...d.activeFolders ?? []]) bind(basename(f), f);
  for (const t of d.ledger.listTodos({ statuses: ["running", "waiting", "queued", "retry"] })) bind(t.project, t.folder);
  for (const r of d.list.rows) bind(r.name, r.folder);
  for (const n of graph.projects()) bind(n, graph.entry(n)!.folder);
  const rows = d.list.rows.filter(r => safeName(r.name) && !ambiguous.has(r.name));
  const projects = rows.map(p => projectRead(d.ledger, p));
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
  for (const p of projects) {
    // A review and its checks belong to one exact head. Never carry them
    // forward when the operator switches revisions or the latest SHA is unknown.
    const visible = (s: ServiceSummary) => s.environment === (environment === "prod" ? "production" : environment)
      && (s.service !== "github" || (!!p.revision && s.revision === p.revision));
    p.services = d.services?.(p.name, visible).filter(visible) ?? [];
    p.goals = d.goals?.filter(g => g.project === p.name).map(g => goalView(d.ledger, g, d.now)) ?? [];
    const entry = graph.entry(p.name)?.entry;
    if (!entry || invalid) continue;
    if (entry.system && safeName(entry.system)) p.product = entry.system;
    const match = d.products?.find(x => x.product.name === p.product);
    const repos = match && mapped(d.registry, match.product);
    const inScope = (project: string) => {
      if (!match) return environment === "dev";
      const identity = repos?.get(project)?.targets[environment]?.identity;
      return !!identity && !!productTarget(d.registry, match.product, project, identity, environment, match.reviewed);
    };
    if (!inScope(p.name)) continue;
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
  return { version: 1, at: d.now, companion: d.companion, environment, graph: status, projects, total: d.list.total };
}
