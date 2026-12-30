import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openConnectionStore } from "../../../src/engine/connection-store";
import type { ConnectionTransport } from "../../../src/engine/connection-client";
import { workspaceSha256 } from "../../../src/engine/main-workspace-file-access";
import { servicePlan } from "../../../src/engine/service-adapters";
import { openServiceMonitor } from "../../../src/engine/service-monitor";
import { portfolioScope } from "../../../src/engine/workspace-portfolio";

export type QuoteObservation = { head: string; status: number; boxes: number; page: string; at: number; captureSha256: string };
type FixtureInput = {
  operator: string; ledgerPath: string; workRoot: string; project: string; folder: string;
  contract: string; observed: QuoteObservation; imageDigest?: string;
};

export function monitorQuote(input: FixtureInput) {
  const { operator, ledgerPath, workRoot, project, folder } = input;
  const checkout = portfolioScope(project, folder)?.stamp;
  if (!checkout) throw Error("quote fixture needs a canonical checkout");
  const directory = join(operator, "connections");
  const manifestPath = join(operator, "monitor.json");
  const resource = "quote";
  const account = "quote-fixture";
  const host = "metrics.example.com";
  const scope = "metrics:read";
  const contract = workspaceSha256(input.contract);
  let sample = input.observed;
  let imageDigest = input.imageDigest;
  const identity = { project, environment: "dev" as const, name: "quote-behavior", account, credentialRef: "NEO_FIXTURE_TOKEN", scope };
  const secret = crypto.randomUUID();
  let calls = 0;
  let reject = false;
  function configure() {
    const selection = { ...identity, revision: sample.head, target: { service: "operations", signal: "behavior", host, resource,
      contract, ...(imageDigest && { imageDigest }) } };
    const plan = servicePlan(selection);
    const store = openConnectionStore(directory);
    try {
      const configured = store.configure(plan.connection);
      if (!configured.ok) throw Error("quote fixture config refused");
      const grant = store.rotate(plan.identity, configured.revision, { value: secret, scopes: [scope],
        expiresAt: Date.now() + 3_600_000 });
      if (!grant.ok) throw Error("quote fixture grant refused");
      writeFileSync(manifestPath, JSON.stringify({
        version: 1, enabled: true, workerUids: [(process.geteuid?.() ?? 0) + 10_000],
        workRoot, operatorRoot: operator, directory, ledger: ledgerPath, maxPerPass: 1,
        incidents: { confirmations: 2, maxTasksPerDay: 3, topN: 3 },
        groups: [{ root: folder, project, checkout, environment: "dev", revision: sample.head, freshMs: 300_000,
          windowMs: 60_000, correlate: false, pins: [{ task: "operations", grantRevision: grant.revision, selection, intervalMs: 60_000 }] }],
      }), { mode: 0o600 });
    } finally { store.close(); }
  }
  configure();
  const resolve = async (name: string) => {
    if (name !== host) throw Error("quote fixture cannot resolve other destinations");
    return ["8.8.8.8"];
  };
  const transport: ConnectionTransport = async (url, init) => {
    calls++;
    if (url !== "https://8.8.8.8/neo/v1/operations/behavior/quote" || init.method !== "GET" || init.tls?.serverName !== host ||
        new Headers(init.headers).get("authorization") !== "Bearer " + secret) throw Error("quote fixture received a mismatched pinned read");
    if (reject) return Response.json({ privateMessage: "quote-canary@example.invalid" }, { status: 503 });
    const passed = sample.status === 200 && sample.boxes === 2 && sample.page === "2 boxes";
    return Response.json({ status: "success", data: { resultType: "vector", result: [{
      metric: { __name__: "neo_behavior", neo_project: project, neo_env: "dev", neo_account: account,
        neo_resource: resource, neo_revision: sample.head, neo_contract: contract, neo_capture: sample.captureSha256,
        ...(imageDigest && { neo_image: imageDigest }) },
      value: [sample.at / 1000, passed ? "1" : "0"],
    }] } });
  };
  return {
    manifestPath, checkout, contract, calls: () => calls,
    open: (readOnly = false) => openServiceMonitor(manifestPath, readOnly ? { readOnly } : { resolve, transport }),
    sample(observation: QuoteObservation) {
      if (observation.head !== sample.head) throw Error("a changed revision needs a fresh grant");
      sample = observation;
    },
    repin(observation: QuoteObservation, artifact?: string) { sample = observation; imageDigest = artifact; configure(); },
    reject(unavailable: boolean) { reject = unavailable; },
    revoke() {
      const store = openConnectionStore(directory);
      try {
        if (!store.revoke(identity).ok) throw Error("quote fixture revoke refused");
      } finally { store.close(); }
    },
  };
}
