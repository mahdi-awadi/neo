// Sidecar for the operator's connection store. Only normalized, bounded facts cross into the console.
import { Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectionDirectory, openConnectionStore, type ConnectionStore } from "./connection-store";
import { inspectConnection, schemaHash, type Connection } from "./connections";
import { serviceWebhook, freshService, normalizeService, serviceExport, servicePlan, summarySchema, type ServicePlan, type ServiceSummary } from "./service-adapters";
import type { readConnection } from "./connection-client";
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

interface Row { name: string; env: string; version: number; observed: number; stamp: string; summary: string }
const key = (root: string, project: string) => schemaHash([resolve(root), project]);
const stamp = (projectKey: string, version: number, connection: Connection, fact: ServiceSummary) =>
  schemaHash({ projectKey, version, connection, fact });

function requirePin(store: ConnectionStore, plan: ServicePlan, revision: number) {
  const current = store.get(plan.identity);
  if (!current || current.revision !== revision || schemaHash(current.connection) !== schemaHash(plan.connection)
    || !inspectConnection(current.connection, plan.request).ok) throw Error("service pin changed or disabled");
}

interface Capture { root: string; selection: unknown; revision: number; directory?: string }
type Source = { receipt: unknown; response: unknown; issue?: unknown } | { live: true } | { webhook: unknown; secret: string };

/** The only path to a provider is an explicit operator read. An import never opens a credential file. */
export async function captureService(input: Capture, source: Source, deps: { now?: () => number; read?: typeof readConnection } = {}) {
  const now = deps.now ?? Date.now;
  const plan = servicePlan(input.selection);
  const directory = input.directory ?? connectionDirectory();
  const { project, name, environment } = plan.identity;
  const projectKey = key(input.root, project);
  const live = "live" in source && source.live === true;
  const store = openConnectionStore(directory, { readOnly: !live });
  try {
    requirePin(store, plan, input.revision);
    let fact: ServiceSummary;
    let admitted: (() => boolean) | undefined;
    if ("webhook" in source) {
      fact = serviceWebhook(plan, source.webhook, source.secret, now());
    } else if (live) {
      if (("webhook" in plan.target && plan.target.webhook) || (plan.target.service === "play" && plan.target.bundleSha256))
        throw Error("selection requires local evidence");
      const client = await import("./connection-client");
      admitted = () => !client.connectionSolo(input.root);
      if (!admitted()) throw Error("Solo disables connected reads");
      // Order reads by request start. A slow response must not supersede a newer observation.
      const observedAt = now();
      const result = await (deps.read ?? client.readConnection)(store, { ...plan.request, revision: input.revision }, { solo: false, admitted });
      if (!result.ok) throw Error("service read unavailable");
      fact = normalizeService(plan, result.body, observedAt, "read");
    } else {
      if (!("receipt" in source)) throw Error("invalid service receipt");
      fact = serviceExport(plan, source.receipt, source.response, now(), source.issue);
    }
    const db = summaries(directory, false);
    try {
      db.transaction(() => {
        requirePin(store, plan, input.revision);
        if (admitted && !admitted()) throw Error("Solo disables connected reads");
        const at = now();
        if (!freshService(fact.observedAt, at)) throw Error("stale service evidence");
        db.run("DELETE FROM facts WHERE observed <= ?", [at - 86_400_000]);
        const prior = db.query<Row, [string, string, string]>(
          "SELECT * FROM facts WHERE project_key=? AND name=? AND env=?").get(projectKey, name, environment);
        const digest = stamp(projectKey, input.revision, plan.connection, fact);
        if (prior && prior.version === input.revision) {
          // A later timestamp cannot make a superseded GitHub attempt current.
          if (fact.runAttempt !== undefined) {
            const previous = summarySchema.parse(JSON.parse(prior.summary));
            if (!previous.runAttempt || previous.runAttempt > fact.runAttempt) throw Error("older service evidence");
            if (previous.runAttempt === fact.runAttempt && prior.stamp !== digest) throw Error("conflicting service evidence");
          }
          if (prior.observed > fact.observedAt) throw Error("older service evidence");
          if (prior.observed === fact.observedAt) {
            if (prior.stamp !== digest) throw Error("conflicting service evidence");
            return;
          }
        }
        if (!prior && db.query<{ n: number }, []>("SELECT count(*) AS n FROM facts").get()!.n >= 2048) throw Error("service storage limit");
        db.run("INSERT OR REPLACE INTO facts(project_key,name,env,version,observed,stamp,summary) VALUES(?,?,?,?,?,?,?)",
          [projectKey, name, environment, input.revision, fact.observedAt, digest, JSON.stringify(fact)]);
      }).immediate();
    } finally { db.close(); }
    return fact;
  } finally { store.close(); }
}

/** No network, credential lookup or database creation. Rotation and revocation hide old evidence immediately. */
export function readServiceSummary(root: string, project: string, now = Date.now(), directory = connectionDirectory(),
  visible: (fact: ServiceSummary) => boolean = () => true): ServiceSummary[] {
  let store: ConnectionStore | undefined;
  let db: Database | undefined;
  try {
    const projectKey = key(root, project);
    store = openConnectionStore(directory, { readOnly: true });
    db = summaries(directory, true);
    const rows = db.query<Row, [string]>(
      "SELECT * FROM facts WHERE project_key=? AND length(summary)<=1024 ORDER BY observed DESC, name, env LIMIT 2048").iterate(projectKey);
    const result: ServiceSummary[] = [];
    const incidents = new Map<string, number>();
    const urgency = (fact: ServiceSummary) => fact.state === "open" ? 2 : fact.state === "manual" ? 1 : 0;
    for (const row of rows) {
      // Finish the final timestamp so tied incident aliases can still raise urgency.
      if (result.length === 64 && row.observed < result[63]!.observedAt) break;
      let raw: unknown;
      try { raw = JSON.parse(row.summary); } catch { continue; }
      const fact = summarySchema.safeParse(raw).data;
      if (!fact || fact.observedAt !== row.observed || fact.environment !== row.env || !freshService(row.observed, now) || !visible(fact)) continue;
      const entry = store.get({ project, environment: fact.environment, name: row.name });
      if (!entry || entry.revision !== row.version || entry.connection.provider !== fact.service ||
        stamp(projectKey, row.version, entry.connection, fact) !== row.stamp) continue;
      if (fact.service === "sentry") {
        // The configured path pins the native issue even when a linked issue
        // changes its display label. Compare only current, authorized facts.
        const c = entry.connection;
        const key = schemaHash([fact.environment, fact.revision, c.account, c.endpoint, c.actions[0]!.path]);
        const index = incidents.get(key);
        if (index !== undefined) {
          const previous = result[index]!;
          // Newest first. A simultaneous resolution cannot hide an open issue.
          if (previous.observedAt === fact.observedAt && urgency(fact) > urgency(previous)) result[index] = fact;
          continue;
        }
        if (result.length < 64) incidents.set(key, result.length);
      }
      if (result.length < 64) result.push(fact);
    }
    return result;
  } catch { return []; }
  finally { db?.close(); store?.close(); }
}
