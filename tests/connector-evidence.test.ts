// N34–39. Only normalized synthetic recordings. No live accounts or provider payload schemas.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { replayServices, serviceExample, type Service } from "../tools/rehearsal/services";
import { writeProof } from "./helpers/shop-rehearsal";

const now = Date.UTC(2026, 0, 10, 12);
const fixtureKey = "offline-example-only";
function encode(event: unknown) {
  const body = JSON.stringify(event);
  return { body, signature: "sha256=" + createHmac("sha256", fixtureKey).update(body).digest("hex") };
}
function batch(service: Service) {
  const { event, ...settings } = serviceExample(service, now);
  return { ...settings, recordings: [encode(event)] };
}
const replay = (...batches: ReturnType<typeof batch>[]) => replayServices(batches, { now, fixtureKey });

test("N34–39 recordings bind read scope, revision and account and export only normalized evidence", () => {
  const names: Service[] = ["github", "cloud", "firebase", "play", "apple", "meta", "sentry", "linear"];
  const inputs = names.map(batch);
  const snapshot = structuredClone(inputs);
  const proof = replay(...inputs);
  expect(inputs).toEqual(snapshot);
  expect(proof.refused).toEqual([]);
  expect(proof.items.map(i => i.state)).toEqual(["failed", "unhealthy", "crash", "halted", "rejected", "deprecated", "error", "open"]);
  expect(proof.items.every(i => /^[a-f0-9]{40}$/.test(i.target.revision))).toBe(true);
  expect(JSON.stringify(proof)).not.toContain(fixtureKey);
  const permissions = inputs.map(({ connection: c }) => ({ provider: c.provider, scopes: c.scopes, methods: c.actions.map(a => a.method) }));
  expect(permissions.every(p => p.methods.join() === "GET" && p.scopes.length === 1)).toBe(true);
  writeProof("services", { synthetic: true, permissions, proof });
});

test("N34 and N38 refuse forged, stale or foreign deliveries and group duplicates", () => {
  const refusals: Record<string, string[]> = {};
  for (const service of ["github", "meta"] as const) {
    const { event } = serviceExample(service, now);
    const b = batch(service);
    const wrong = service === "github" ? { fork: true } : { app: "different" };
    b.recordings.push(b.recordings[0]!, { body: b.recordings[0]!.body, signature: "sha256=" + "0".repeat(64) },
      encode({ ...event, target: { ...event.target, ...wrong } }),
      encode({ ...event, target: { ...event.target, revision: "b".repeat(40) } }),
      encode({ ...event, observedAt: now - 600_000 }), encode({ ...event, observedAt: now + 1 }));
    const result = replay(b);
    expect(result.items).toHaveLength(1);
    expect(result.duplicates).toBe(1);
    expect(result.refused).toEqual(["signature", "target", "target", "time", "time"]);
    refusals[service] = result.refused;
  }
  writeProof("service-refusals", { synthetic: true, refusals });
});

test("N36 a late staged status cannot replace the newer halted rollout or introduce an unsupported action", () => {
  const { event } = serviceExample("play", now);
  const staged = encode({ ...event, id: "prior", observedAt: now - 5000, state: "staged" });
  const unsupported = encode({ ...event, id: "other", state: "promote" });
  const b = batch("play");
  const before = replay({ ...b, recordings: [staged] });
  const after = replay({ ...b, recordings: [...b.recordings, staged, unsupported] });
  expect(before.items[0]!.state).toBe("staged");
  expect(after.items).toHaveLength(1);
  expect(after.items[0]).toMatchObject({ count: 2, state: "halted", target: { track: "production", versionCode: 42 } });
  expect(after.refused).toEqual(["format"]);
  writeProof("service-rollout", { synthetic: true, before, after });
});

test("N35–38 refuse wrong account, service, track, package, team, bundle and graph version", () => {
  const changes = {
    cloud: [{ account: "foreign" }, { environment: "production" }, { service: "unrelated" }],
    firebase: [{ project: "other" }],
    play: [{ package: "other" }, { track: "internal" }, { track: "testing" }, { artifact: "unknown" }],
    apple: [{ team: "OTHER" }, { bundle: "other" }, { build: 19 }],
    meta: [{ graphVersion: "old" }],
  };
  for (const service of Object.keys(changes) as Array<keyof typeof changes>) {
    const { event } = serviceExample(service, now);
    const b = batch(service);
    b.recordings = changes[service].map(change => encode({ ...event, target: { ...event.target, ...change } }));
    expect(replay(b).refused).toEqual(b.recordings.map(() => "target"));
    expect(replay(b).items).toHaveLength(0);
  }
});

test("fail closed on revoked or expired access, unapproved operations, excessive data or solo isolation", () => {
  const b = batch("play");
  const c = b.connection;
  for (const change of [{ scopes: [] }, { account: "other" }, { version: "v0" }, { maxCostMicros: 1 },
    { actions: [{ ...c.actions[0]!, method: "POST" as const }] }]) {
    expect(replay({ ...b, connection: { ...c, ...change } }).items).toEqual([]);
  }
  expect(replay({ ...b, expiresAt: now }).items).toEqual([]);
  expect(replayServices([b], { now, fixtureKey, solo: true }).items).toEqual([]);
  expect(replay({ ...b, recordings: Array(200).fill(b.recordings[0]) }).items).toEqual([]);
  expect(replay({ ...b, recordings: [encode({ text: "x".repeat(40_000) })] }).items).toEqual([]);
});

test("N39 groups distinct failures by release and fingerprint and links only a fresh issue without raw payload data", () => {
  const b = batch("sentry"), issue = batch("linear");
  const { event } = serviceExample("sentry", now);
  b.recordings = Array.from({ length: 80 }, (_, i) => encode({ ...event, id: String(i), message: "person@example.invalid fake-secret" }));
  const report = replay(b, issue);
  expect(report.items[0]).toMatchObject({ count: 80, issue: "SHOP-42" });
  expect(JSON.stringify(report)).not.toMatch(/person@|fake-secret/);
  issue.recordings = [encode({ ...serviceExample("linear", now).event, observedAt: now - 600_000 })];
  const stale = replay(b, issue);
  expect(stale.items).toHaveLength(1);
  expect(stale.items[0]!.issue).toBeUndefined();
  writeProof("service-incidents", { synthetic: true, report, stale });
});
