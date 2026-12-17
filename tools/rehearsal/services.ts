// N34–39. Local normalized recordings for a synthetic shop. No transport, provider schemas or credentials.
import { z } from "zod";
import { inspectConnection, schemaHash, verifySignedBody, type Connection } from "../../src/engine/connections";

// One reviewed fixture subject per service. Only the enumerated states and these trusted fields can leave the reader.
const examples = {
  github: { fields: { repository: "sample/shop", pull: 17, check: "unit", fork: false, review: "approved" }, states: ["failed", "pending", "passed"] },
  cloud: { fields: { service: "checkout", runRevision: "checkout-014" }, states: ["unhealthy", "healthy"] },
  firebase: { fields: { application: "shop-android", versionCode: 42 }, states: ["crash"] },
  play: { fields: { package: "example.shop", track: "production", versionCode: 42, artifact: "sha256:" + "d".repeat(64) }, states: ["halted", "staged"] },
  apple: { fields: { team: "SHOPTEAM", bundle: "example.shop", build: 42, group: "pilot", phasedRelease: "paused" }, states: ["rejected", "in-review"] },
  meta: { fields: { app: "10042", graphVersion: "fixture-v2", product: "login" }, states: ["deprecated", "manual-renewal"] },
  sentry: { fields: { fingerprint: "checkout-timeout" }, states: ["error"] },
  linear: { fields: { fingerprint: "checkout-timeout", issue: "SHOP-42" }, states: ["open", "closed"] },
};
export type Service = keyof typeof examples;
type Target = Record<string, string | number | boolean> & { project: string; environment: string; revision: string };
interface Item { service: Service; target: Target; state: string; observedAt: number; count: number; issue?: string }
interface Batch {
  service: Service; connection: Connection; expiresAt: number;
  recordings: Array<{ body: string; signature?: string }>;
}

export function serviceExample(service: Service, now: number) {
  const { fields, states } = examples[service];
  const project = service === "play" || service === "firebase" ? "shop-android" : service === "apple" ? "shop-ios" : "shop";
  const environment = service === "play" ? "production" : "staging";
  const account = "demo-" + service;
  const scope = service + ".read";
  const target: Target = { project, environment, account, revision: "a".repeat(40), ...fields };
  const connection: Connection = {
    project, environment, account, name: service, provider: service, version: "v1",
    credentialRef: "SYNTHETIC_" + service.toUpperCase(), endpoint: "https://" + service + ".example.invalid",
    scopes: [scope], maxCallsPerMinute: 1, maxCostMicros: 0,
    actions: [{ name: "evidence", method: "GET", path: "/fixture/evidence", scope, costMicros: 0,
      schemaHash: schemaHash({ fields: Object.keys(target).sort(), states }) }],
  };
  return { service, connection, expiresAt: now + 60_000,
    event: { id: "sample-1", observedAt: now - 1000, target, state: states[0]! } };
}

const record = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), state: z.string().max(32), observedAt: z.number().int().positive(),
  target: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

/** Bound a single offline replay. Each subject has one current row. Raw event text is discarded. */
export function replayServices(batches: Batch[], options: { now: number; fixtureKey: string; solo?: boolean }) {
  const { now, fixtureKey } = options;
  const refused: string[] = [];
  const seen = new Set<string>();
  const rows = new Map<Service, Item>();
  let duplicates = 0;
  if (!Number.isSafeInteger(now) || batches.length > 16 || batches.reduce((n, b) => n + b.recordings.length, 0) > 128)
    return { items: [] as Item[], refused: ["limit"], duplicates };

  for (const batch of batches) {
    const { service, connection, expiresAt } = batch;
    if (!Object.hasOwn(examples, service)) { refused.push("service"); continue; }
    const { connection: pinned, event } = serviceExample(service, now);
    const { project, environment, name } = pinned;
    const check = inspectConnection(connection, { project, environment, name, action: "evidence",
      schemaHash: pinned.actions[0]!.schemaHash }, options.solo);
    if (!check.ok || !Number.isSafeInteger(expiresAt) || expiresAt <= now || schemaHash(connection) !== schemaHash(pinned)) {
      refused.push("grant");
      continue;
    }
    for (const { body, signature } of batch.recordings) {
      if (typeof body !== "string" || Buffer.byteLength(body) > 32_768) { refused.push("size"); continue; }
      if ((service === "github" || service === "meta") && !verifySignedBody(body, signature ?? "", fixtureKey)) {
        refused.push("signature");
        continue;
      }
      let parsed;
      try { parsed = record.safeParse(JSON.parse(body)).data; } catch { /* malformed fixture */ }
      if (!parsed || !examples[service].states.includes(parsed.state)) { refused.push("format"); continue; }
      if (parsed.observedAt > now || now - parsed.observedAt >= 300_000) { refused.push("time"); continue; }
      if (schemaHash(parsed.target) !== schemaHash(event.target)) { refused.push("target"); continue; }
      const key = service + "/" + parsed.id;
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
      const prior = rows.get(service);
      const { observedAt, state } = parsed;
      if (prior && prior.observedAt >= observedAt) prior.count++;
      else rows.set(service, { service, target: event.target, state, observedAt, count: (prior?.count ?? 0) + 1 });
    }
  }
  const incident = rows.get("sentry"), issue = rows.get("linear");
  if (incident && issue?.state === "open" && ["project", "environment", "revision", "fingerprint"].every(
    k => incident.target[k] === issue.target[k])) incident.issue = String(issue.target.issue);
  return { items: [...rows.values()], refused, duplicates };
}
