// Sidecar for the operator's connection store. Only normalized, bounded facts cross into the console.
import { Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectionDirectory, openConnectionStore, type ConnectionStore } from "./connection-store";
import { connectionIdentity, inspectConnection, schemaHash, type Connection } from "./connections";
import { needsServiceExport, serviceWebhook, freshService, normalizeService, serviceExport, servicePlan, summarySchema, type ServicePlan, type ServiceSummary } from "./service-adapters";
import type { readConnection } from "./connection-client";
import { z } from "zod";
import { monitorFactFresh, monitorFactSchema, type MonitorFact } from "./service-monitor-fact";
import { readMonitorCheckpoints, settledMonitorRecord } from "./service-monitor-state";
import type { Ledger } from "./ledger";
import { isPrEvidenceTarget } from "./service-pr-evidence";
import { portfolioScope } from "./workspace-portfolio";
export type { ServiceSummary } from "./service-adapters";

// Open only after openConnectionStore validates the directory and each of its parents.
function summaries(directory: string, readOnly: boolean) {
  const path = join(directory, "services.sqlite");
  if (!readOnly && !lstatSync(path, { throwIfNoEntry: false })) {
    try { closeSync(openSync(path, "wx", 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const st = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!st && suffix) continue;
    if (!st?.isFile() || st.uid !== process.geteuid?.() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600) throw Error("unsafe evidence store");
  }
  const db = new Database(path, { readonly: readOnly, create: false, strict: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF;");
    if (!readOnly) db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS facts (
        project_key TEXT NOT NULL, name TEXT NOT NULL, env TEXT NOT NULL,
        version INTEGER NOT NULL, observed INTEGER NOT NULL, stamp TEXT NOT NULL, summary TEXT NOT NULL,
        PRIMARY KEY(project_key, name, env)
      );
      CREATE INDEX IF NOT EXISTS newest ON facts(project_key, observed DESC);`);
    return db;
  } catch (e) { db.close(); throw e; }
}

export interface GitHubReportScope { repository: string; run: string; account?: string }
export type ObserveGitHubReport = (fact: ServiceSummary, scope: GitHubReportScope) => void;

interface Row { project_key: string; name: string; env: string; version: number; observed: number; stamp: string; summary: string }
const key = (root: string, project: string) => schemaHash([resolve(root), project]);
const stamp = (projectKey: string, version: number, connection: Connection, fact: unknown) =>
  schemaHash({ projectKey, version, connection, fact });

const monitoredSummary = z.strictObject({ fact: summarySchema, monitor: monitorFactSchema });
const storedSummary = z.union([summarySchema, monitoredSummary]);
const maxFactLength = 1536;

function decodeSummary(row: Row) {
  try {
    const payload = storedSummary.parse(JSON.parse(row.summary));
    return "monitor" in payload ? { fact: payload.fact, monitor: payload.monitor, payload } : { fact: payload, monitor: undefined, payload };
  } catch { return undefined; }
}

function requireSampleOrder(prior: ServiceSummary, fact: ServiceSummary) {
  if (prior.sampledAt !== undefined) {
    if (fact.sampledAt === undefined || prior.sampledAt > prior.observedAt) throw Error("conflicting service evidence");
    if (fact.sampledAt < prior.sampledAt) throw Error("older service evidence");
    if (fact.sampledAt === prior.sampledAt) {
      // Request time and intake path are local metadata, independent of the producer's measurement.
      const measurement = ({ observedAt: _observedAt, source: _source, ...sample }: ServiceSummary) => schemaHash(sample);
      if (measurement(fact) !== measurement(prior)) throw Error("conflicting service evidence");
    }
    // A freshly evaluated container gauge can still carry an earlier last-seen time.
    if (fact.signal === "lastSeen" && prior.signal === "lastSeen" && (fact.value ?? 0) < (prior.value ?? 0))
      throw Error("older service evidence");
  }
  if (prior.vitals && fact.vitals) {
    if (fact.vitals.through < prior.vitals.through) throw Error("older service evidence");
    if (fact.vitals.through === prior.vitals.through && schemaHash(prior.vitals) !== schemaHash(fact.vitals))
      throw Error("conflicting service evidence");
  }
}

function requirePin(store: ConnectionStore, plan: ServicePlan, revision: number) {
  const current = store.get(plan.identity);
  if (!current || current.revision !== revision || schemaHash(current.connection) !== schemaHash(plan.connection)
    || !inspectConnection(current.connection, plan.request).ok) throw Error("service pin changed or disabled");
  return current;
}

export function hasServicePin(directory: string, plan: ServicePlan, revision: number) {
  try {
    const store = openConnectionStore(directory, { readOnly: true });
    try { return !!requirePin(store, plan, revision); }
    finally { store.close(); }
  } catch { return false; }
}

export class ServiceReadUnavailable extends Error {
  constructor(public readonly reason: string) { super("service read unavailable"); }
}

interface Capture { root: string; selection: unknown; revision: number; directory?: string }
type Source = { receipt: unknown; response: unknown; issue?: unknown } | { live: true } | { webhook: unknown; secret: string };

interface CaptureDeps {
  now?: () => number;
  read?: typeof readConnection;
  admitted?: () => boolean;
  signal?: AbortSignal;
  monitor?: MonitorFact;
}

/** All provider reads go through the shared client. Imports never open a credential file. */
export async function captureService(input: Capture, source: Source, deps: CaptureDeps = {}) {
  const now = deps.now ?? Date.now;
  const plan = servicePlan(input.selection);
  const directory = input.directory ?? connectionDirectory();
  const { project, name, environment } = plan.identity;
  const projectKey = key(input.root, project);
  const live = "live" in source && source.live === true;
  let monitor = deps.monitor && monitorFactSchema.parse(deps.monitor);
  const prEvidence = isPrEvidenceTarget(plan.target);
  if (prEvidence && (!monitor || !live)) throw Error("PR evidence requires a monitored read");
  if (monitor && (!deps.admitted || (!live && !("webhook" in source)))) throw Error("invalid monitor capture");
  const checkAdmission = () => {
    if (deps.signal?.aborted || (deps.admitted && !deps.admitted())) throw Error("service admission changed");
  };
  checkAdmission();
  const store = openConnectionStore(directory, { readOnly: !live, existing: !!monitor });
  try {
    const current = requirePin(store, plan, input.revision);
    let fact: ServiceSummary;
    let admitted: (() => boolean) | undefined;
    if ("webhook" in source) {
      fact = serviceWebhook(plan, source.webhook, source.secret, now());
    } else if (live) {
      if (needsServiceExport(plan.target))
        throw Error("selection requires local evidence");
      const client = await import("./connection-client");
      admitted = () => !client.connectionSolo(input.root) && !deps.signal?.aborted && (!deps.admitted || deps.admitted());
      if (client.connectionSolo(input.root)) throw Error("Solo disables connected reads");
      checkAdmission();
      // Order reads by request start. A slow response must not supersede a newer observation.
      const observedAt = now();
      const result = await (deps.read ?? client.readConnection)(store, { ...plan.request, revision: input.revision }, { solo: false, admitted, signal: deps.signal, ...(prEvidence && { unpaginated: true }) });
      if (!result.ok) throw new ServiceReadUnavailable(result.reason);
      fact = normalizeService(plan, result.body, observedAt, "read");
    } else {
      if (!("receipt" in source)) throw Error("invalid service receipt");
      fact = serviceExport(plan, source.receipt, source.response, now(), source.issue);
    }
    checkAdmission();
    if (admitted && !admitted()) throw Error("Solo disables connected reads");
    if (monitor && (portfolioScope(project, input.root)?.stamp !== monitor.checkout ||
      (!!monitor.delivery !== (fact.source === "webhook")))) throw Error("stale service checkout");
    if (monitor && fact.source === "read") {
      const grantUntil = store.credentialExpiresAt(current);
      if (!grantUntil) throw new ServiceReadUnavailable("credential");
      monitor = { ...monitor, grantUntil };
    }
    const payload = monitor ? { fact, monitor } : fact;
    const db = summaries(directory, false);
    try {
      db.transaction(() => {
        requirePin(store, plan, input.revision);
        checkAdmission();
        if (admitted && !admitted()) throw Error("Solo disables connected reads");
        const at = now();
        if (!freshService(fact.observedAt, at) || (monitor && !monitorFactFresh(fact, monitor, at))) throw Error("stale service evidence");
        db.run("DELETE FROM facts WHERE observed <= ?", [at - 86_400_000]);
        const prior = db.query<Row, [string, string, string]>(
          "SELECT * FROM facts WHERE project_key=? AND name=? AND env=?").get(projectKey, name, environment);
        const digest = stamp(projectKey, input.revision, plan.connection, payload);
        if (prior && prior.version === input.revision) {
          const stored = decodeSummary(prior);
          if (!stored || stored.fact.observedAt !== prior.observed ||
            stamp(projectKey, input.revision, plan.connection, stored.payload) !== prior.stamp)
            throw Error("conflicting service evidence");
          const previous = stored.fact;
          requireSampleOrder(previous, fact);
          // A later timestamp cannot make a superseded GitHub attempt current.
          if (fact.service === "github") {
            if ((previous.runAttempt ?? 0) > (fact.runAttempt ?? 0)) throw Error("older service evidence");
            // Signed deliveries are final. Reads and imports may follow an attempt from queued to completed.
            if (fact.source === "webhook" && previous.runAttempt === fact.runAttempt && prior.stamp !== digest)
              throw Error("conflicting service evidence");
          }
          if (prior.observed > fact.observedAt) throw Error("older service evidence");
          if (prior.observed === fact.observedAt) {
            if (prior.stamp !== digest) throw Error("conflicting service evidence");
            return;
          }
        }
        if (!prior && db.query<{ n: number }, []>("SELECT count(*) AS n FROM facts").get()!.n >= 2048) throw Error("service storage limit");
        db.run("INSERT OR REPLACE INTO facts(project_key,name,env,version,observed,stamp,summary) VALUES(?,?,?,?,?,?,?)",
          [projectKey, name, environment, input.revision, fact.observedAt, digest, JSON.stringify(payload)]);
      }).immediate();
    } finally { db.close(); }
    return fact;
  } finally { store.close(); }
}

function readFactRow(row: Row, projectKey: string, root: string, project: string, now: number, connection?: Connection) {
  const record = decodeSummary(row);
  if (!record) return;
  const { fact, monitor, payload } = record;
  if (!monitor && row.summary.length > 1024) return;
  if (fact.observedAt !== row.observed || fact.environment !== row.env || !freshService(row.observed, now)) return;
  if (monitor && (portfolioScope(project, root)?.stamp !== monitor.checkout || !monitorFactFresh(fact, monitor, now))) return;
  if (!connection || connection.provider !== fact.service || stamp(projectKey, row.version, connection, payload) !== row.stamp) return;
  return record;
}

/** Exact named row before Workspace alias folding. Only an authenticated monitored capture can qualify. */
export function readMonitoredServiceFact(root: string, directory: string, plan: ServicePlan, revision: number, ref: string, now: number) {
  let store: ConnectionStore | undefined;
  let db: Database | undefined;
  try {
    const { project, name, environment } = plan.identity;
    const projectKey = key(root, project);
    store = openConnectionStore(directory, { readOnly: true });
    const current = requirePin(store, plan, revision);
    db = summaries(directory, true);
    const row = db.query<Row, [string, string, string, number, number]>(
      "SELECT * FROM facts WHERE project_key=? AND name=? AND env=? AND version=? AND length(summary)<=?").get(
      projectKey, name, environment, revision, maxFactLength);
    if (!row) return;
    const record = readFactRow(row, projectKey, root, project, now, current.connection);
    if (!record?.monitor || record.monitor.ref !== ref || record.fact.revision !== plan.revision) return;
    return { fact: record.fact, monitor: record.monitor, digest: row.stamp };
  } catch { return undefined; }
  finally { db?.close(); store?.close(); }
}

/** No network, credential lookup or database creation. Rotation and revocation hide old evidence immediately. */
export function readServiceSummary(root: string, project: string, now = Date.now(), directory = connectionDirectory(),
  visible: (fact: ServiceSummary) => boolean = () => true, checkout?: string, observeGitHub?: ObserveGitHubReport,
  ledger?: Pick<Ledger, "getMeta">): ServiceSummary[] {
  let store: ConnectionStore | undefined;
  let db: Database | undefined;
  try {
    const projectKey = key(root, project);
    store = openConnectionStore(directory, { readOnly: true });
    db = summaries(directory, true);
    const checkoutKey = checkout ? key(checkout, project) : projectKey;
    // The operator writes the receipt before settling the monitor lease. The
    // stamped receipt is usable only with the matching successful checkpoint.
    const checkpoints = readMonitorCheckpoints(ledger);
    const rows = db.query<Row, [string, string, number]>(
      "SELECT * FROM facts WHERE project_key IN (?,?) AND length(summary)<=? ORDER BY observed DESC, name, env LIMIT 2048"
    ).iterate(projectKey, checkoutKey, maxFactLength);
    const result: ServiceSummary[] = [];
    const scopedReports: Array<{fact: ServiceSummary; scope: GitHubReportScope}> = [];
    const graphDates = new Set<string>();
    const displayedPins = new Set<string>();
    const aliases = new Map<string, { attempt: number; basic?: ServiceSummary; review?: ServiceSummary }>();
    const urgency = (fact: ServiceSummary) => {
      switch (fact.state) {
        case "open": case "failed": return 4;
        case "rejected": return 3;
        case "manual": return 2;
        case "pending": return 1;
        default: return 0;
      }
    };
    for (const row of rows) {
      const identity = connectionIdentity.safeParse({ project, environment: row.env, name: row.name }).data;
      if (!identity) continue;
      const entry = store.get(identity);
      if (!entry || entry.revision !== row.version) continue;
      const inLegacyScope = row.project_key === projectKey;
      const record = readFactRow(row, row.project_key, inLegacyScope ? root : checkout!, project, now, entry.connection);
      if (!record || (!inLegacyScope && !record.monitor)) continue;
      const { fact, monitor } = record;
      if (monitor && !settledMonitorRecord(checkpoints?.get(monitor.ref), {fact, monitor, digest: row.stamp}, now)) continue;
      const action = entry.connection.actions[0];
      // Legacy imported reports can appear in the service display. A task join needs a receipt bound to this checkout.
      const github = observeGitHub && checkout && row.project_key === checkoutKey && monitor &&
        fact.service === "github" && entry.connection.endpoint === "https://api.github.com" &&
        action?.method === "GET" && action.scope === "actions:read" ?
        /^\/repos\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][\w.-]{0,99})\/actions\/runs\/([1-9]\d{0,18})$/.exec(action.path) : undefined;
      if (github) scopedReports.push({fact, scope: {repository: github[1]!, run: github[2]!,
        ...(monitor?.grantUntil && {account: entry.connection.account}) }});
      if (isPrEvidenceTarget(fact)) {
        if (observeGitHub && checkout && row.project_key === checkoutKey && monitor?.grantUntil && fact.prEvidence &&
            fact.source === "read" && entry.connection.endpoint === "https://api.github.com" && action?.method === "GET") {
          const match = /^\/repos\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][\w.-]{0,99})(\/.*)$/.exec(action.path);
          const subject = fact.service === "githubPrChecks" ? `/actions/runs/${fact.prEvidence.run}/attempts/${fact.runAttempt}/jobs` :
            `/pulls/${fact.issue?.slice(1)}${fact.service === "githubPrReviews" ? "/reviews" : ""}`;
          const scope = fact.service === "githubPrChecks" ? "actions:read" : "pull_requests:read";
          if (match?.[2] === subject && action.scope === scope) scopedReports.push({
            fact, scope: {repository: match[1]!, run: fact.prEvidence.run, account: entry.connection.account},
          });
        }
        continue; // Private PR joins stay off the generic service surface.
      }
      if (!visible(fact)) continue;
      const pin = schemaHash([row.name, row.env]);
      if (displayedPins.has(pin)) continue;
      displayedPins.add(pin);
      if (fact.service === "meta" && fact.renewAt !== undefined) {
        // Several subscriptions can share one app version deadline. Adjust only
        // this display copy after validation so revoking a pin restores the next date.
        const c = entry.connection;
        const key = schemaHash([fact.environment, c.account, c.endpoint, c.actions[0]!.path, fact.renewAt]);
        if (graphDates.has(key)) delete fact.renewAt;
        else graphDates.add(key);
      }
      if (fact.service === "sentry" || fact.service === "github") {
        // A linked issue can change on Sentry. On GitHub a selected pull has
        // its own review evidence even when two pulls share a workflow run.
        const c = entry.connection;
        const key = schemaHash([fact.service, fact.environment, fact.revision, c.account, c.endpoint,
          c.actions[0]!.path, fact.service === "github" ? fact.issue ?? null : null]);
        const attempt = fact.runAttempt ?? 0;
        let group = aliases.get(key);
        if (!group || attempt > group.attempt) {
          group = { attempt };
          aliases.set(key, group);
        }
        if (attempt < group.attempt) continue;
        // Keep the latest complete PR report separately. A plain workflow
        // response has no authority to clear the other checks on the pull.
        const kind = fact.review === undefined ? "basic" : "review";
        const previous = group[kind];
        if (!previous || (fact.observedAt === previous.observedAt && urgency(fact) > urgency(previous)))
          group[kind] = fact;
      } else result.push(fact);
    }
    for (const {basic, review} of aliases.values()) {
      if (basic && (!review || basic.state === "failed" || (basic.state !== "healthy" && review.state === "healthy")))
        result.push(basic);
      else if (review) result.push(review);
    }
    // Send internal scopes after completing the validated read. They never enter the response.
    for (const {fact, scope} of scopedReports) observeGitHub?.(fact, scope);
    // A higher attempt can have an earlier receipt than the alias it replaced.
    return result.sort((a,b) => b.observedAt - a.observedAt).slice(0,64);
  } catch { return []; }
  finally { db?.close(); store?.close(); }
}
