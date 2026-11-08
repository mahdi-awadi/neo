/**
 * The opt-in local deploy harness (W5 T31, spec 14 H, AC H.1, ADR-0095). Needs Docker and a few image pulls, so it runs only
 * with NEO_DEPLOY_HARNESS=1. It drives the engine's real deploy runner and stepper through the real `sshTransport`
 * to the real compiled shim, behind a forced-command sshd in a local container, with a fake `docker` on the host and a
 * real local registry for the image identity check. Everything binds to 127.0.0.1. See tools/deploy/harness/README.md.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SHIM_RELEASE } from "../src/engine/deploy-protocol";
import { basename, dirname, join } from "node:path";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import { createDeployRunner, imageTagFor, liveMetaKey, type CardAnswer, type DeployRunnerWithIdle } from "../src/engine/deploy-runner";
import { sshTransport, writeKnownHosts, type HostTransport } from "../src/engine/host-transport";
import { openLedger, type DeployRow, type Ledger } from "../src/engine/ledger";
import { resolveImage } from "../src/engine/oci-client";
import { createProjectRegistry } from "../src/engine/project-registry";
import { runCommand } from "../src/engine/run-command";
import type { CompatClaim } from "../src/engine/deploy-compat";
import type { DeployState } from "../src/engine/deploy-types";
import {
  HOST_NAME, SERVICES, SSH_USER, exec, logLines, pushImage, readState, removeState, resetHost, run, sleep, startHarness, stopHarness,
  writeState, type Harness,
} from "../tools/deploy/harness/harness";

const ENABLED = process.env.NEO_DEPLOY_HARNESS === "1";
const SHA = "9f8e7d6a".repeat(5);
const OLD = "1a2b3c4d".repeat(5);
const SHA7 = SHA.slice(0, 7);
const T0 = Date.now();
const FINAL: DeployState[] = ["live", "rolled_back", "failed", "expired", "needs_operator", "rollback_failed"];

let h: Harness;
let repoOf: Record<"api" | "worker", string>;
let NEW: Record<string, string>;
let PREV: Record<string, string>;

// Engine side, rebuilt per test.
let now = T0;
let ledger: Ledger;
let runner: DeployRunnerWithIdle;
let cfg: DeployCfg;
let changed: string[] = [];
let claims: CompatClaim[] = [];
let folder = "";

const rawEnv: RawEnvironment = {
  host: HOST_NAME, owner: "neo", fromBranch: "main", domains: [], deployedVersionPath: "version", imageTag: "{sha7}",
  identity: "label", prodConfigGlobs: ["deploy/**"],
};

/** Keeps the reason of each failed host call (the engine's own event has only its kind) for the failure report. */
const callErrors: string[] = [];
function withErrorLog(inner: HostTransport): HostTransport {
  return {
    async call(host, verb, req) {
      const r = await inner.call(host, verb, req);
      if (!r.ok) callErrors.push(`${verb}: ${r.error.kind}: ${r.error.detail}`);
      return r;
    },
  };
}

function makeRunner(): DeployRunnerWithIdle {
  const rawHost: RawHost = {
    env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
    ssh: { address: "127.0.0.1", port: h.sshPort, user: SSH_USER, key: h.keyPath, hostKey: h.hostKey },
  };
  const registry = createProjectRegistry(
    { hosts: { [HOST_NAME]: rawHost }, projects: { shop: { environments: { prod: rawEnv } } } },
    { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" },
  );
  folder = registry.target("shop", "prod")!.folder;
  writeKnownHosts(h.knownHostsDir, [registry.host(HOST_NAME)!]);
  return createDeployRunner({
    ledger, registry,
    transport: withErrorLog(sshTransport({ run: runCommand, cfg: cfg.ssh, knownHostsDir: h.knownHostsDir, engineUid: process.getuid?.() ?? 0, record: (e) => { ledger.recordEvent("host_call", { data: { ...e }, at: now }); } })),
    resolveImage: (repo, tag, platform) => resolveImage(repo, tag, platform, { fetch, credentials: () => undefined, cfg: cfg.oci }),
    hub: { freeze: (() => { throw new Error("unused"); }) as never, verifyRevision: (async () => { throw new Error("unused"); }) as never },
    git: {
      revParse: (_f, ref) => (SHA.startsWith(ref) ? SHA : undefined), isAncestor: () => true,
      changedFiles: () => changed, recent: () => [SHA, OLD],
    },
    cards: { async post() { return { chatId: 1, messageId: 1 }; }, async edit() {} },
    cfg: () => cfg, policyHash: () => "ph", claimsFor: () => claims, migrationGlobs: () => ["migrations/**"],
    isAdmin: () => true, evidenceId: () => 5, projects: () => ["shop"], now: () => now,
  });
}

async function freshEngine(): Promise<void> {
  now = T0;
  changed = [];
  claims = [];
  cfg = {
    ...DEFAULT_DEPLOY_CFG, enabled: true,
    verify: { ...DEFAULT_DEPLOY_CFG.verify, windows: 2, windowMs: 90_000, sampleMs: 30_000 },
  };
  ledger = openLedger(":memory:");
  ledger.ensureHostRow(HOST_NAME, "prod", now);
  ledger.upsertHostStatus(HOST_NAME, { shimVersion: SHIM_RELEASE, platform: "linux/amd64" }, now);
  ledger.setMeta(liveMetaKey("shop", "prod"), { sha: OLD, digests: PREV, at: now - 1000 }, now);
  runner = makeRunner();
  ledger.recordVerification({
    orderId: "o1", trigger: "ready", workKind: "chore", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [],
    startedAt: 1, endedAt: 500, baseSha: "b", headSha: SHA, policyHash: "ph", envId: "e", folder, project: "shop",
  } as never);
}

async function freshHost(): Promise<void> {
  await resetHost(h, {
    running: PREV,
    images: { ...Object.fromEntries(Object.values(PREV).map((i) => [i, OLD])), ...Object.fromEntries(Object.values(NEW).map((i) => [i, SHA])) },
  });
}

/** Propose a deploy of SHA and approve it, as the admin would from the card. */
async function proposeAndApprove(): Promise<DeployRow> {
  const p = await runner.propose({ project: "shop", env: "prod", ref: SHA, reason: "harness run" }, { kind: "operator", by: "neo" });
  if (!p.ok) throw new Error(`propose refused: ${p.text}`);
  await runner.idle();
  expect(ledger.deployById(p.id)!.state).toBe("proposed");
  const row = ledger.deployById(p.id)!;
  const a: CardAnswer = { action: "approve", hash: row.manifestHash.slice(0, 12), by: "42", surface: "telegram", ref: "cb" };
  expect((await runner.answer(p.id, a)).ok).toBe(true);
  expect(ledger.deployById(p.id)!.state).toBe("approved");
  return ledger.deployById(p.id)!;
}

/** Virtual time moves a step per tick; the host calls are real, so each tick waits a little for the host jobs. */
async function drive(id: number, o: { max?: number; stop?: () => Promise<boolean> } = {}): Promise<DeployRow> {
  for (let i = 0; i < (o.max ?? 120); i++) {
    await runner.tick();
    const r = ledger.deployById(id)!;
    if (FINAL.includes(r.state)) {
      if (r.state === "failed" || r.state === "rollback_failed") await diagnose(id);
      return r;
    }
    if (o.stop && (await o.stop())) return r;
    now += 30_000;
    await sleep(250);
  }
  await diagnose(id);
  return ledger.deployById(id)!;
}

/** Printed only when a deploy did not reach a final state: what the engine recorded and what the host saw. */
async function diagnose(id: number): Promise<void> {
  const row = ledger.deployById(id)!;
  const ops = (await exec(h, ["sh", "-c", "tail -n 30 /var/lib/neo-deploy/ops.jsonl; cd /var/lib/neo-deploy/jobs && for f in *.json *.log; do case $f in *.req.json) ;; *) echo \"-- $f\"; head -c 1500 $f;; esac; done"], { user: SSH_USER })).stdout;
  console.log(`harness: deploy ${id} stuck in ${row.state}; ops=${JSON.stringify(row.ops)}\n${ops}`);
  const failed = ledger.listEvents({ kind: "host_call" }).filter((e) => (e.data as { ok?: boolean }).ok === false).slice(0, 5);
  console.log(`failed host calls: ${failed.length}; reasons: ${JSON.stringify([...new Set(callErrors)].slice(0, 5))}`);
  console.log(ledger.listEvents({}).filter((e) => e.kind !== "host_call").slice(-15).map((e) => `${e.kind} ${JSON.stringify(e.data)}`).join("\n"));
}

beforeAll(async () => {
  if (!ENABLED) return;
  h = await startHarness();
  repoOf = { api: `127.0.0.1:${h.registryPort}/${SERVICES.api}`, worker: `127.0.0.1:${h.registryPort}/${SERVICES.worker}` };
  const tag = imageTagFor("{sha7}", SHA);
  expect(tag).toBe(SHA7);
  NEW = {};
  PREV = {};
  for (const svc of ["api", "worker"] as const) {
    const name = svc === "api" ? SERVICES.api : SERVICES.worker;
    NEW[svc] = `${repoOf[svc]}@${await pushImage(h, name, tag, SHA, `new-${svc}`)}`;
    PREV[svc] = `${repoOf[svc]}@${await pushImage(h, name, OLD.slice(0, 7), OLD, `old-${svc}`)}`;
  }
}, 600_000);

afterAll(async () => {
  if (ENABLED && h) await stopHarness(h);
}, 120_000);

describe.skipIf(!ENABLED)("local deploy harness (AC H.1)", () => {
  test("a proposal goes through approve, deploy and two health windows to live", async () => {
    await freshHost();
    await freshEngine();
    const row = await proposeAndApprove();
    const r = await drive(row.id);
    expect(r.state).toBe("live");
    expect(await logLines(h, "pull")).toHaveLength(2);
    expect(await logLines(h, "up")).toHaveLength(2);
    const running = await readState(h, "running.tsv");
    for (const img of Object.values(NEW)) expect(running).toContain(img);
    const belief = ledger.getMeta(liveMetaKey("shop", "prod"))!.value as { sha: string; digests: Record<string, string> };
    expect(belief.sha).toBe(SHA);
    expect(belief.digests).toEqual(NEW);
  }, 300_000);

  test("a severe breach after the deploy rolls back automatically", async () => {
    await freshHost();
    await freshEngine();
    await writeState(h, "unhealthy", `${NEW.api}\n`);
    const row = await proposeAndApprove();
    const r = await drive(row.id);
    expect(r.state).toBe("rolled_back");
    const running = await readState(h, "running.tsv");
    for (const img of Object.values(PREV)) expect(running).toContain(img);
  }, 300_000);

  test("a breach over a forward-only migration needs the operator and does not roll back", async () => {
    await freshHost();
    await freshEngine();
    changed = ["migrations/001_add_column.sql"];
    claims = [{ files: changed, compat: "forward_only" }];
    await writeState(h, "unhealthy", `${NEW.api}\n`);
    const row = await proposeAndApprove();
    expect(row.migrationCompat).toBe("forward_only");
    const r = await drive(row.id);
    expect(r.state).toBe("needs_operator");
    expect(await logLines(h, "migrate")).toHaveLength(1);
    expect(await readState(h, "running.tsv")).toContain(NEW.api);
  }, 300_000);

  test("an engine killed during migrate reconciles without a second migrate", async () => {
    await freshHost();
    await freshEngine();
    changed = ["migrations/002_backfill.sql"];
    claims = [{ files: changed, compat: "backward" }];
    await writeState(h, "hold-migrate", "1\n");
    const row = await proposeAndApprove();
    // Run the first engine until the host is inside migrate, then drop it (no more ticks, as a killed process).
    await drive(row.id, { max: 40, stop: async () => (await logLines(h, "migrate")).length === 1 });
    expect(await logLines(h, "migrate")).toHaveLength(1);
    expect(ledger.deployById(row.id)!.state).toBe("deploying");
    // A new engine on the same ledger: boot reconcile, then the host finishes migrate.
    runner = makeRunner();
    await runner.reconcileAtBoot();
    await removeState(h, "hold-migrate");
    const r = await drive(row.id);
    expect(r.state).toBe("live");
    expect(await logLines(h, "migrate")).toHaveLength(1);
    expect(await logLines(h, "up")).toHaveLength(2);
  }, 300_000);

  const sshBase = (extra: string[]): string[] => [
    "ssh", "-F", "/dev/null", "-i", "KEY", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${join("KNOWN", HOST_NAME)}`, "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=10", "-p", "PORT", ...extra, `${SSH_USER}@127.0.0.1`,
  ].map((a) => a.replace("KEY", h.keyPath).replace("KNOWN", h.knownHostsDir).replace("PORT", String(h.sshPort)));

  test("ssh -t ... bash gets only the shim's refusal", async () => {
    await freshEngine(); // writes the known-hosts file
    const opsLines = async (): Promise<string[]> =>
      (await exec(h, ["sh", "-c", "cat /var/lib/neo-deploy/ops.jsonl 2>/dev/null || true"], { user: SSH_USER })).stdout.split("\n").filter(Boolean);
    const before = await opsLines();
    // PermitTTY is off: sshd refuses the pty (the client says so) but still runs the forced command, never a shell.
    const r = await run([...sshBase(["-tt"]), "bash"]);
    expect(r.exit).not.toBe(0);
    expect(r.stderr).toMatch(/PTY allocation request failed/);
    expect(r.stdout + r.stderr).not.toMatch(/uid=|root@|neo-deploy@|\$ $/);
    const added = (await opsLines()).slice(before.length).map((l) => JSON.parse(l) as { ok: boolean; error?: string; opId: string });
    // The client leaves as soon as the pty is refused, so the shim's line may not be written yet: at most one, and only the refusal.
    expect(added.length).toBeLessThanOrEqual(1);
    for (const line of added) expect(line).toMatchObject({ ok: false, error: "bad_request", opId: "unknown-op" });
    // Without a pty the shim's one JSON answer is the whole output.
    const plain = await run([...sshBase([]), "bash"]);
    expect(plain.exit).toBe(64);
    expect(plain.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(plain.stdout)).toMatchObject({ ok: false, error: { code: "bad_request" } });
  }, 60_000);

  test("a port forward is refused", async () => {
    await freshEngine();
    const local = await (await import("../tools/deploy/harness/harness")).freePort();
    const proc = Bun.spawn([...sshBase(["-N", "-L", `127.0.0.1:${local}:127.0.0.1:22`])], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      let socket: unknown;
      for (let i = 0; i < 50 && !socket; i++) {
        try {
          socket = await Bun.connect({ hostname: "127.0.0.1", port: local, socket: { data() {}, open(s) { s.write("x"); }, close() {}, error() {} } });
        } catch { await sleep(200); }
      }
      expect(socket).toBeDefined();
      await sleep(1500);
    } finally {
      proc.kill();
    }
    const err = await new Response(proc.stderr).text();
    expect(err).toMatch(/administratively prohibited|open failed/i);
  }, 60_000);
});
