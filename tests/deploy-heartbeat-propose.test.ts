// W5 final review 1: the heartbeat's stored status must be one the runner accepts (host and env included), and a
// cut-short status tick must not make an old status look fresh.
import { describe, expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import { createDeployRunner } from "../src/engine/deploy-runner";
import { createHostHeartbeat, reconcileKinds } from "../src/engine/host-heartbeat";
import { fakeTransport, type CallResult } from "../src/engine/host-transport";
import { openLedger } from "../src/engine/ledger";
import { createProjectRegistry } from "../src/engine/project-registry";
import { raise } from "../src/engine/attention";

const SHA = "9f8e7d6a".repeat(5);
const START = 1_800_000_000_000;
const D = (c: string) => `sha256:${c.repeat(64)}`;
const rawHost: RawHost = {
  env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: "/root/.ssh/neo-deploy-prod-1", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc" },
};
const rawEnv: RawEnvironment = {
  host: "prod-1", owner: "neo", fromBranch: "main", domains: [], deployedVersionPath: "version", imageTag: "{sha7}",
  identity: "label", prodConfigGlobs: [],
};
const answer = (verb: string, req: unknown, data: unknown, extra: object = {}): CallResult => ({
  ok: true, res: { v: 1, ok: true, verb: verb as never, opId: (req as { opId: string }).opId, data, shim: { version: "1.2.0", build: "x" }, ...extra } as never,
});
const status = () => ({
  host: "prod-1", env: "prod", platform: "linux/amd64", docker: "27.1", diskFreeMb: 50_000, ops: [], locks: [], jobs: [],
  projects: { shop: { driver: "compose", backup: { cmd: "x" }, services: [{ name: "api", repo: "ghcr.io/acme/shop-api", image: `ghcr.io/acme/shop-api@${D("a")}`, state: "running", restarts: 0 }] } },
});

function rig(script: (verb: string, req: unknown) => CallResult) {
  const clock = { now: START };
  const ledger = openLedger(":memory:");
  const registry = createProjectRegistry(
    { hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } },
    { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" },
  );
  ledger.ensureHostRow("prod-1", "prod", START - 1000);
  const cfg: DeployCfg = { ...DEFAULT_DEPLOY_CFG, enabled: true };
  const folder = registry.target("shop", "prod")!.folder;
  let current = script;
  const hbTransport = fakeTransport((_h, verb, req) => current(verb, req));
  const hb = createHostHeartbeat({
    registry, transport: hbTransport, ledger, cfg: () => cfg, now: () => clock.now,
    issuedLogOps: () => new Set(), liveBelief: () => undefined, activeDeploy: () => false,
    raise: (x) => { raise(ledger, x, clock.now); }, reconcile: (s, d) => { reconcileKinds(ledger, s, d, clock.now); },
  });
  const runnerCalls: string[] = [];
  const runner = createDeployRunner({
    ledger, registry,
    transport: { async call(_h, verb) { runnerCalls.push(verb); return { ok: false, error: { kind: "timeout", detail: "no live call expected" } }; } },
    async resolveImage(repo) { return { repo, digest: D("a"), revision: SHA }; },
    hub: { freeze: (() => { throw new Error("unused"); }) as never, verifyRevision: (async () => ({ result: "pass", reason: "ok", headSha: SHA, policyHash: "ph", id: 1 })) as never },
    git: { revParse: () => SHA, isAncestor: () => true, changedFiles: () => ["a.ts"], recent: () => [SHA] },
    cards: { async post() { return { chatId: 1, messageId: 2 }; }, async edit() {} },
    cfg: () => cfg, policyHash: () => "ph", claimsFor: () => [], migrationGlobs: () => ["migrations/**"],
    isAdmin: () => true, evidenceId: () => 5, projects: () => ["shop"], now: () => clock.now,
  });
  return { ledger, hb, runner, folder, runnerCalls, clock, setScript: (s: typeof script) => { current = s; } };
}

describe("heartbeat to propose (review 1)", () => {
  test("a proposal is accepted on the status the real heartbeat stored", async () => {
    const r = rig((verb, req) => answer(verb, req, verb === "status" ? status() : {}));
    await r.hb.tick();
    r.ledger.recordVerification({
      orderId: "o1", trigger: "ready", workKind: "chore", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [],
      startedAt: 1, endedAt: 500, baseSha: "b", headSha: SHA, policyHash: "ph", envId: "e", folder: r.folder, project: "shop",
    } as never);
    const out = await r.runner.propose({ project: "shop", env: "prod", ref: SHA, reason: "ship it" }, { kind: "operator", by: "neo" });
    expect(out.text).not.toContain("reports itself");
    expect(out.ok).toBe(true);
    expect(r.runnerCalls).toEqual([]); // the stored status was fresh: no live call
  });

  test("a cut-short status tick does not refresh last_ok_at", async () => {
    const r = rig((verb, req) => answer(verb, req, verb === "status" ? status() : {}));
    await r.hb.tick();
    expect(r.ledger.hostRow("prod-1")?.lastOkAt).toBe(START);
    r.clock.now = START + 60_000;
    r.setScript((verb, req) => answer(verb, req, verb === "status" ? status() : {}, verb === "status" ? { truncated: true } : {}));
    await r.hb.tick();
    const row = r.ledger.hostRow("prod-1")!;
    expect(row.lastOkAt).toBe(START);
    expect(row.reachable).toBe(true);
  });
});
