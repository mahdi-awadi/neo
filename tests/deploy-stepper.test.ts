import { beforeEach, describe, expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import { manifestHash } from "../src/engine/deploy-manifest";
import { createDeployRunner, liveMetaKey, type CardAnswer, type DeployRunnerWithIdle } from "../src/engine/deploy-runner";
import { opIdFor } from "../src/engine/deploy-machine";
import type { CallResult } from "../src/engine/host-transport";
import { openLedger, type AttentionDraft, type DeployRow, type Ledger } from "../src/engine/ledger";
import { createProjectRegistry } from "../src/engine/project-registry";
import { raise as raiseAttention } from "../src/engine/attention";
import type { DeployManifest, DeployState, MigrationCompat } from "../src/engine/deploy-types";

const SHA = "9f8e7d6a".repeat(5);
const OLD = "1a2b3c4d".repeat(5);
const IMG = (svc: string, c: string) => `ghcr.io/acme/shop-${svc}@sha256:${c.repeat(64)}`;
const NEW = { api: IMG("api", "a"), worker: IMG("worker", "b") };
const PREV = { api: IMG("api", "1"), worker: IMG("worker", "2") };
const T0 = 1_800_000_000_000;
const KEY = "/root/.ssh/neo-deploy-prod-1";
const HK = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc";
const rawHost: RawHost = {
  env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: KEY, hostKey: HK },
};
const rawEnv: RawEnvironment = {
  host: "prod-1", owner: "neo", fromBranch: "main", domains: [], deployedVersionPath: "version", imageTag: "{sha7}",
  identity: "label", prodConfigGlobs: ["deploy/**"],
};

interface Job { opId: string; verb: string; state: "running" | "done" | "failed"; result?: unknown; exit?: number }
interface Host {
  running: Record<string, string>; jobs: Map<string, Job>; starts: Map<string, number>; down: boolean; lostAnswer: Set<string>;
  hold: Set<string>; fail: Set<string>; busy: Set<string>; pullBad: boolean; noRestorePoint: boolean; disk: number; shim: string;
  unhealthy: boolean; locks: string[]; identity: { host: string; env: string }; counters?: (now: number) => { requests: number; errors: number };
  log: string[];
}
const freshHost = (): Host => ({
  running: { ...PREV }, jobs: new Map(), starts: new Map(), down: false, lostAnswer: new Set(), hold: new Set(), fail: new Set(),
  busy: new Set(), pullBad: false, noRestorePoint: false, disk: 50_000, shim: "1.2.0", unhealthy: false, locks: [],
  identity: { host: "prod-1", env: "prod" }, log: [],
});

let now = T0;
let host: Host;
let ledger: Ledger;
let runner: DeployRunnerWithIdle;
let drafts: AttentionDraft[];
let edits: number;
let cfg: DeployCfg;
let admin = true;
let policy = "ph";
let versionShown: string | undefined;
let beforeCall: ((verb: string, req: any) => void) | undefined;

const ok = (verb: string, opId: string, data?: unknown): CallResult => ({
  ok: true, res: { v: 1, ok: true, verb: verb as never, opId, ...(data !== undefined ? { data } : {}), shim: { version: host.shim, build: "b" } },
});
const refuse = (verb: string, opId: string, code: string): CallResult => ({
  ok: true, res: { v: 1, ok: false, verb: verb as never, opId, error: { code: code as never, message: code }, shim: { version: host.shim, build: "b" } },
});

function handle(verb: string, req: any): CallResult {
  beforeCall?.(verb, req);
  host.log.push(`${verb}:${req.opId}`);
  if (host.down) return { ok: false, error: { kind: "ssh", detail: "down", exit: 255 } };
  const opId = req.opId as string;
  switch (verb) {
    case "version": return ok(verb, opId, { version: host.shim });
    case "status":
      return ok(verb, opId, {
        host: host.identity.host, env: host.identity.env, platform: "linux/amd64", diskFreeMb: host.disk, locks: host.locks,
        projects: { shop: { backup: true, services: Object.entries(host.running).map(([name, image]) => ({ name, repo: image.split("@")[0], image })) } },
      });
    case "health":
      return ok(verb, opId, {
        at: now,
        services: Object.entries(host.running).map(([service, image]) => ({
          service, state: "running", health: host.unhealthy ? "unhealthy" : "healthy", restarts: 0, image, revision: SHA,
        })),
        ...(host.counters ? { counters: host.counters(now) } : {}),
      });
    case "job": {
      const j = host.jobs.get(req.job);
      if (!j) return ok(verb, opId, { state: "unknown", tail: "" });
      return ok(verb, opId, { state: j.state, opId: j.opId, verb: j.verb, ...(j.result !== undefined ? { result: j.result } : {}), ...(j.exit !== undefined ? { exit: j.exit } : {}) });
    }
    default: {
      if (host.busy.has(verb)) return refuse(verb, opId, "busy");
      const had = host.jobs.get(opId);
      if (!had) {
        host.starts.set(opId, (host.starts.get(opId) ?? 0) + 1);
        const job: Job = { opId, verb, state: host.hold.has(verb) ? "running" : host.fail.has(verb === "up" && opId.includes(".rb_up.") ? "rb_up" : verb) ? "failed" : "done" };
        if (job.state === "done") complete(job, req);
        if (job.state === "failed") job.exit = 1;
        host.jobs.set(opId, job);
      }
      if (host.lostAnswer.has(verb)) { host.lostAnswer.delete(verb); return { ok: false, error: { kind: "timeout", detail: "lost" } }; }
      return ok(verb, opId, { state: host.jobs.get(opId)!.state, opId });
    }
  }
}
function complete(job: Job, req: any): void {
  job.state = "done";
  if (job.verb === "pull") {
    const pulled: Record<string, unknown> = {};
    for (const [svc, image] of Object.entries(req.images as Record<string, string>)) pulled[svc] = { image: host.pullBad ? IMG(svc, "f") : image, revision: SHA };
    job.result = { pulled };
  } else if (job.verb === "backup") {
    job.result = host.noRestorePoint ? {} : { restorePoint: "rp-1" };
  } else if (job.verb === "up") {
    Object.assign(host.running, req.images);
  } else if (job.verb === "migrate") {
    job.exit = 0;
  }
}
/** Lets a held job finish (the host side). */
function release(verb: string): void {
  for (const j of host.jobs.values()) if (j.verb === verb && j.state === "running") complete(j, { images: NEW });
}

const manifest = (over: Partial<DeployManifest> = {}): DeployManifest => ({
  v: 1, kind: "deploy", project: "shop", env: "prod", host: "prod-1", services: ["api", "worker"], images: NEW, sha: SHA, prevSha: OLD,
  fromBranch: "main", migrations: [], compat: "none", backup: false, autoRollback: true,
  evidence: { verificationId: 7, policyHash: "ph" }, verify: { windows: 2, windowMs: 300_000, sampleMs: 30_000 },
  prodConfigChanged: [], firstNeoDeploy: false, reason: "fix", ...over,
});

function seedApproved(m: DeployManifest = manifest(), opts: { approvedAt?: number; breakGlass?: boolean; compat?: MigrationCompat; policyHash?: string | null } = {}): DeployRow {
  const folder = registry().target("shop", "prod")!.folder;
  const ins = ledger.insertProposal({
    project: "shop", folder, env: "prod", host: "prod-1", kind: "deploy", state: "proposed", manifest: m, manifestHash: manifestHash(m),
    proposalKey: `k${Math.random()}`, sha: SHA, prevSha: OLD, digests: m.images, migrationCompat: opts.compat ?? m.compat,
    breakGlass: opts.breakGlass ?? false, proposedBy: "neo", ...(opts.policyHash === null ? {} : { policyHash: opts.policyHash ?? "ph" }),
  }, T0 - 1000);
  const row = "row" in ins ? ins.row : ins.existing;
  expect(ledger.transitionDeploy(row.id, ["proposed"], "approved", { approvedBy: "telegram:42", approvedAt: opts.approvedAt ?? now }, now)).toBe(true);
  return ledger.deployById(row.id)!;
}
let reg: ReturnType<typeof createProjectRegistry>;
const registry = () => reg;

function makeRunner(): DeployRunnerWithIdle {
  return createDeployRunner({
    ledger, registry: reg,
    transport: { async call(_h, verb, req) { return handle(verb, req); } },
    resolveImage: async () => ({ error: "unused" }),
    hub: { freeze: (() => { throw new Error("unused"); }) as never, verifyRevision: (async () => { throw new Error("unused"); }) as never },
    git: { revParse: () => undefined, isAncestor: () => false, changedFiles: () => [], recent: () => [] },
    cards: { async post() { return { chatId: 1, messageId: 1 }; }, async edit() { edits++; } },
    cfg: () => cfg, policyHash: () => policy, claimsFor: () => [], migrationGlobs: () => [],
    isAdmin: () => admin, projects: () => ["shop"], now: () => now,
    raise: (x) => { drafts.push(x); raiseAttention(ledger, x, now); },
    fetchVersion: async () => versionShown,
  });
}
const deps = () => (runner as any);
const row = (id: number) => ledger.deployById(id)!;
const states = (id: number) => ledger.listEvents({ kind: "deploy_state" }).map((e: any) => e.data).filter((x: any) => x.id === id).map((x: any) => x.to as DeployState).reverse();

async function drive(id: number, max = 80, stepMs = 30_000): Promise<DeployRow> {
  for (let i = 0; i < max; i++) {
    await runner.tick();
    const r = row(id);
    if (["live", "rolled_back", "failed", "expired", "needs_operator", "rollback_failed"].includes(r.state)) return r;
    now += stepMs;
  }
  return row(id);
}
const starts = (opId: string) => host.starts.get(opId) ?? 0;
const ans = (id: number, action: CardAnswer["action"], over: Partial<CardAnswer> = {}): CardAnswer =>
  ({ action, hash: row(id).manifestHash.slice(0, 12), by: "42", surface: "telegram", ref: "cb", ...over });

beforeEach(() => {
  now = T0; host = freshHost(); drafts = []; edits = 0; admin = true; policy = "ph"; versionShown = SHA; beforeCall = undefined;
  cfg = { ...DEFAULT_DEPLOY_CFG, enabled: true };
  ledger = openLedger(":memory:");
  reg = createProjectRegistry(
    { hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } },
    { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" },
  );
  ledger.ensureHostRow("prod-1", "prod", now);
  ledger.setMeta(liveMetaKey("shop", "prod"), { sha: OLD, digests: PREV, at: now - 1000 }, now);
  runner = makeRunner();
});

describe("a full pass (AC 5.5.8, 5.5.11, 5.5.12)", () => {
  test("approved to live: ops written, every op once, belief and one deploy_seen", async () => {
    const r0 = seedApproved();
    const seenOps: string[][] = [];
    beforeCall = (verb, req) => { if (["pull", "up"].includes(verb)) seenOps.push([verb, ...(row(r0.id).ops ?? []), req.opId]); };
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
    expect(states(r0.id)).toEqual(["deploying", "deploying", "verifying", "verifying", "live"]);
    expect(r.ops).toEqual([opIdFor(r0.id, "pull", 1), opIdFor(r0.id, "up", 1)]);
    for (const [, ...ops] of seenOps) expect(ops.includes(ops[ops.length - 1]!)).toBe(true);
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
    expect(starts(opIdFor(r0.id, "up", 1))).toBe(1);
    expect(r.prevDigests).toEqual(PREV);
    const belief = ledger.getMeta(liveMetaKey("shop", "prod"))!.value as any;
    expect(belief.sha).toBe(SHA);
    expect(belief.digests).toEqual(NEW);
    const seen = ledger.listEvents({ kind: "deploy_seen" }).map((e: any) => e.data);
    expect(seen.length).toBe(1);
    expect(seen[0]).toMatchObject({ env: "prod", by: "neo", to: SHA, from: OLD, deployId: r0.id, digests: NEW });
    expect(edits).toBeGreaterThan(3);
    expect(drafts).toEqual([]);
  });

  test("with migrations the order is pull, backup, migrate, up and the restore point is kept", async () => {
    const r0 = seedApproved(manifest({ migrations: ["migrations/001.sql"], compat: "backward", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
    expect(r.ops).toEqual(["pull", "backup", "migrate", "up"].map((s) => opIdFor(r0.id, s as never, 1)));
    expect(r.restorePoint).toBe("rp-1");
    expect(host.log.filter((l) => /^(pull|backup|migrate|up):/.test(l)).map((l) => l.split(":")[0])).toEqual(["pull", "backup", "migrate", "up"]);
  });

  test("two ticks at once start nothing twice (single flight per target)", async () => {
    const r0 = seedApproved();
    await Promise.all([runner.tick(), runner.tick(), runner.tick()]);
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
  });

  test("a never-throwing pass: a thrown transport is an unreachable host, not a crash", async () => {
    const r0 = seedApproved();
    beforeCall = () => { throw new Error("boom"); };
    await expect(runner.tick()).resolves.toBeUndefined();
    expect(row(r0.id).state).toBe("approved");
  });
});

describe("start-by deadline at boot (AC 5.5.6, review focus 2)", () => {
  test("an approved row older than startWithinMs expires at boot with zero host calls", async () => {
    const r0 = seedApproved(manifest(), { approvedAt: now - cfg.startWithinMs - 1 });
    await runner.reconcileAtBoot();
    expect(row(r0.id).state).toBe("expired");
    expect(host.log).toEqual([]);
    expect(states(r0.id)).toEqual(["expired"]);
  });
  test("a row inside the deadline starts at boot", async () => {
    const r0 = seedApproved(manifest(), { approvedAt: now - cfg.startWithinMs + 60_000 });
    await runner.reconcileAtBoot();
    expect(row(r0.id).state).not.toBe("expired");
    expect(host.log.length).toBeGreaterThan(0);
  });
  test("startWithinMs 0 never expires an approved row", async () => {
    cfg = { ...cfg, startWithinMs: 0 };
    const r0 = seedApproved(manifest(), { approvedAt: 1 });
    await runner.reconcileAtBoot();
    expect(row(r0.id).state).not.toBe("expired");
  });
});

describe("preflight refusals (AC 5.5.7)", () => {
  async function refused(text: string, setup: () => void, m = manifest(), opts: Parameters<typeof seedApproved>[1] = {}): Promise<void> {
    setup();
    const r0 = seedApproved(m, opts);
    await runner.tick();
    const r = row(r0.id);
    expect(r.state).toBe("failed");
    expect(r.outcome).toContain(text);
    expect(host.log.filter((l) => /^(pull|backup|migrate|up):/.test(l))).toEqual([]);
  }
  test("host identity differs", () => refused("not prod-1/prod", () => { host.identity = { host: "prod-9", env: "prod" }; }));
  test("shim outdated", () => refused("older than", () => { host.shim = "0.9.0"; }));
  test("low disk", () => refused("Free disk", () => { host.disk = 10; }));
  test("policy changed", () => refused("checks changed", () => { policy = "other"; }));
  test("host drift", () => refused("other images", () => { host.running.api = IMG("api", "9"); }));
  test("break-glass skips drift", async () => {
    host.running.api = IMG("api", "9");
    const r0 = seedApproved(manifest(), { breakGlass: true });
    await runner.tick();
    expect(row(r0.id).state).not.toBe("approved");
    expect(row(r0.id).prevDigests?.api).toBe(IMG("api", "9"));
  });
  test("the first Neo deploy adopts the running digests as prev_digests", async () => {
    ledger.deleteMeta(liveMetaKey("shop", "prod"));
    host.running.api = IMG("api", "9");
    const r0 = seedApproved(manifest({ firstNeoDeploy: true }));
    await runner.tick();
    expect(row(r0.id).state).not.toBe("approved");
    expect(row(r0.id).prevDigests).toEqual({ api: IMG("api", "9"), worker: PREV.worker });
  });
  test("an unreachable host or a held lock waits in approved", async () => {
    const r0 = seedApproved();
    host.down = true;
    await runner.tick();
    expect(row(r0.id).state).toBe("approved");
    host.down = false;
    host.locks = ["shop"];
    await runner.tick();
    expect(row(r0.id).state).toBe("approved");
    host.locks = [];
    await runner.tick();
    expect(row(r0.id).state).not.toBe("approved");
  });
});

describe("step failures (AC 5.5.8)", () => {
  test("a pull that lists another digest fails with nothing changed", async () => {
    host.pullBad = true;
    const r0 = seedApproved();
    const r = await drive(r0.id);
    expect(r.state).toBe("failed");
    expect(r.outcome).toContain("digest");
    expect(host.log.some((l) => l.startsWith("up:"))).toBe(false);
  });
  test("a backup with no restore point fails and migrate never starts", async () => {
    host.noRestorePoint = true;
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "backward", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("failed");
    expect(host.log.some((l) => l.startsWith("migrate:"))).toBe(false);
  });
  test("a migrate failure needs the operator, names the restore point and never restores", async () => {
    host.fail.add("migrate");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "backward", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    expect(r.outcome).toContain("rp-1");
    expect(host.log.some((l) => l.startsWith("up:"))).toBe(false);
  });
  test("an up failure with compat none rolls back by itself", async () => {
    host.fail.add("up");
    const r0 = seedApproved();
    const r = await drive(r0.id);
    expect(r.state).toBe("rolled_back");
    const belief = ledger.getMeta(liveMetaKey("shop", "prod"))!.value as any;
    expect(belief.sha).toBe(OLD);
    expect(belief.digests).toEqual(PREV);
    expect(states(r0.id)).toContain("rolling_back");
  });
  test("an up failure with forward_only needs the operator and never rolls back", async () => {
    host.fail.add("up");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "forward_only", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    expect(states(r0.id)).not.toContain("rolling_back");
  });
});

describe("health windows (AC 5.5.9, 5.5.10)", () => {
  test("a service that turns unhealthy for two samples in a row rolls back", async () => {
    const r0 = seedApproved();
    await drive(r0.id, 3);
    expect(row(r0.id).state).toBe("verifying");
    host.unhealthy = true;
    // the rolled-back services must be healthy again
    const r = await (async () => {
      for (let i = 0; i < 6 && row(r0.id).state === "verifying"; i++) { await runner.tick(); now += 30_000; }
      host.unhealthy = false;
      return drive(r0.id);
    })();
    expect(r.state).toBe("rolled_back");
    expect(r.outcome).toContain("rollback window");
  });
  test("a breach with forward_only goes to needs_operator, never a rollback", async () => {
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "forward_only", backup: true }));
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    host.unhealthy = true;
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    expect(states(r0.id)).not.toContain("rolling_back");
  });
  test("one soft window goes live with a warning", async () => {
    let errors = 0;
    let requests = 0;
    let windowStart = Number.POSITIVE_INFINITY;
    let windowEnd = Number.POSITIVE_INFINITY;
    host.counters = (t) => {
      const inWin1 = t >= windowStart && t < windowEnd;
      requests += 100;
      if (inWin1) errors += 20;
      return { requests, errors };
    };
    const r0 = seedApproved();
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    windowStart = now - 30_000;
    windowEnd = windowStart + 300_000;
    const r = await drive(r0.id, 100);
    expect(r.state).toBe("live");
    expect(r.outcome).toContain("soft");
  });
  test("a rollback whose up fails ends in rollback_failed with a high alert", async () => {
    host.fail.add("up");
    host.fail.add("rb_up");
    const r0 = seedApproved();
    const r = await drive(r0.id, 120);
    expect(r.state).toBe("rollback_failed");
    expect(drafts.some((x) => x.kind === "deploy_rollback_failed" && x.severity === "high")).toBe(true);
  });
  test("version_unconfirmed when the version URL still shows the old sha", async () => {
    versionShown = OLD;
    const r0 = seedApproved();
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
    expect(drafts.map((x) => x.kind)).toEqual(["version_unconfirmed"]);
  });
});

describe("needs_operator actions through answer (AC 5.5.16)", () => {
  async function stuck(): Promise<DeployRow> {
    host.fail.add("up");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "forward_only", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    host.fail.delete("up");
    return r;
  }
  test("Keep goes live and writes the belief", async () => {
    const r = await stuck();
    expect((await runner.answer(r.id, ans(r.id, "keep_live"))).ok).toBe(true);
    expect(row(r.id).state).toBe("live");
    expect(ledger.listEvents({ kind: "deploy_resolved" }).length).toBe(1);
  });
  test("Handled by me goes failed", async () => {
    const r = await stuck();
    expect((await runner.answer(r.id, ans(r.id, "handled"))).ok).toBe(true);
    expect(row(r.id).state).toBe("failed");
  });
  test("Roll back app needs Confirm, is break-glass, and runs the rollback", async () => {
    const r = await stuck();
    expect((await runner.answer(r.id, ans(r.id, "rollback_confirm"))).ok).toBe(false);
    expect((await runner.answer(r.id, ans(r.id, "rollback_app"))).ok).toBe(true);
    expect(row(r.id).state).toBe("needs_operator");
    expect((await runner.answer(r.id, ans(r.id, "rollback_confirm"))).ok).toBe(true);
    expect(row(r.id).state).toBe("rolling_back");
    expect(ledger.listEvents({ kind: "break_glass" }).length).toBe(1);
    const end = await drive(r.id);
    expect(end.state).toBe("rolled_back");
  });
  test("a late Confirm, a stale hash and a non-admin are refused", async () => {
    const r = await stuck();
    await runner.answer(r.id, ans(r.id, "rollback_app"));
    now += cfg.breakGlassConfirmMs + 1;
    expect((await runner.answer(r.id, ans(r.id, "rollback_confirm"))).ok).toBe(false);
    expect((await runner.answer(r.id, ans(r.id, "keep_live", { hash: "deadbeefdead" }))).ok).toBe(false);
    admin = false;
    expect((await runner.answer(r.id, ans(r.id, "keep_live"))).ok).toBe(false);
    expect(row(r.id).state).toBe("needs_operator");
  });
  test("Retry rollback uses a new op id", async () => {
    host.fail.add("up");
    host.fail.add("rb_up");
    const r0 = seedApproved();
    const r = await drive(r0.id);
    expect(r.state).toBe("rollback_failed");
    host.fail.delete("up");
    host.fail.delete("rb_up");
    expect((await runner.answer(r.id, ans(r.id, "retry_rollback"))).ok).toBe(true);
    const end = await drive(r.id);
    expect(end.state).toBe("rolled_back");
    expect(end.ops).toContain(opIdFor(r.id, "rb_up", 2));
  });
});

describe("crash safety (AC 5.5.12, review focus 11)", () => {
  test("a lost answer after the host started the job: the new runner reads the job and starts nothing twice", async () => {
    const r0 = seedApproved();
    host.lostAnswer.add("pull");
    await runner.tick();
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
    runner = makeRunner(); // a restart on the same ledger
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
    for (const op of r.ops ?? []) expect(starts(op)).toBe(1);
  });
  test("a start that never reached the host (unknown) is started once", async () => {
    const r0 = seedApproved();
    let first = true;
    beforeCall = (verb) => { if (verb === "pull" && first) { first = false; host.down = true; } };
    await runner.tick(); // preflight passes; pull call hits a dead host
    host.down = false;
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(0);
    runner = makeRunner();
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
  });
  test("a running job is polled, not restarted", async () => {
    host.hold.add("pull");
    const r0 = seedApproved();
    await runner.tick();
    await runner.tick();
    runner = makeRunner();
    await runner.tick();
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
    expect(row(r0.id).state).toBe("deploying");
    host.hold.delete("pull");
    release("pull");
    const r = await drive(r0.id);
    expect(r.state).toBe("live");
  });
  test("a verifying row resumes from its stored samples and a gap restarts the window", async () => {
    const r0 = seedApproved();
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    await runner.tick();
    const before = row(r0.id).samples?.length ?? 0;
    expect(before).toBeGreaterThan(0);
    runner = makeRunner();
    now += 30_000 * (cfg.verify.sampleGapRestart + 2);
    const startedBefore = (row(r0.id).baseline as any).m.windowStartedAt as number;
    await runner.tick();
    const startedAfter = (row(r0.id).baseline as any).m.windowStartedAt as number;
    expect(startedAfter).toBeGreaterThan(startedBefore);
    expect(row(r0.id).samples!.length).toBeGreaterThanOrEqual(before);
  });
});

describe("an unreachable host (AC 5.5.13)", () => {
  test("nothing starts, one deploy_stuck after unreachableNoticeMs, no rollback without samples", async () => {
    const r0 = seedApproved();
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    host.down = true;
    const logBefore = host.log.length;
    for (let i = 0; i < 60; i++) { await runner.tick(); now += 60_000; }
    expect(row(r0.id).state).toBe("verifying");
    expect(drafts.filter((x) => x.kind === "deploy_stuck").length).toBe(1);
    expect(host.log.slice(logBefore).every((l) => l.startsWith("version:") || l.startsWith("health:"))).toBe(true);
    expect(states(r0.id)).not.toContain("rolling_back");
    host.down = false;
    await runner.tick();
    expect((row(r0.id).baseline as any).m.unreachableSince).toBeUndefined();
  });
  test("a deploying row with the host down starts nothing", async () => {
    host.hold.add("pull");
    const r0 = seedApproved();
    await runner.tick();
    host.down = true;
    await runner.tick();
    expect(starts(opIdFor(r0.id, "pull", 1))).toBe(1);
    expect(row(r0.id).state).toBe("deploying");
  });
});

describe("slow steps and busy hosts (AC 5.5.14)", () => {
  test("a running migrate is polled with no timeout and one slow_step notice", async () => {
    host.hold.add("migrate");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "backward", backup: true }));
    for (let i = 0; i < 6; i++) { await runner.tick(); now += 10_000; }
    expect(row(r0.id)).toMatchObject({ state: "deploying", step: "migrate" });
    now += cfg.slowStepNoticeMs + 1;
    await runner.tick();
    await runner.tick();
    now += 10 * 3_600_000;
    await runner.tick();
    expect(row(r0.id)).toMatchObject({ state: "deploying", step: "migrate" });
    expect(drafts.filter((x) => x.kind === "deploy_slow_step").length).toBe(1);
    host.hold.delete("migrate");
    release("migrate");
    expect((await drive(r0.id)).state).toBe("live");
  });
  test("an up that finds the host busy after migrate keeps waiting and never rolls back", async () => {
    host.busy.add("up");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "backward", backup: true }));
    for (let i = 0; i < 10; i++) { await runner.tick(); now += 30_000; }
    expect(row(r0.id)).toMatchObject({ state: "deploying", step: "up" });
    expect(states(r0.id)).not.toContain("rolling_back");
    host.busy.delete("up");
    expect((await drive(r0.id)).state).toBe("live");
  });
});

describe("the deploy freeze (AC 5.5.15, spec 8.10)", () => {
  test("no step starts while frozen; resume continues", async () => {
    const r0 = seedApproved();
    runner.freeze(true, "neo");
    await runner.tick();
    await runner.tick();
    expect(row(r0.id).state).toBe("approved");
    expect(host.log).toEqual([]);
    runner.freeze(false, "neo");
    expect((await drive(r0.id)).state).toBe("live");
  });
  test("a running job finishes, sampling goes on, and a breach while frozen needs the operator", async () => {
    const r0 = seedApproved();
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    runner.freeze(true, "neo");
    const n = row(r0.id).samples?.length ?? 0;
    await runner.tick();
    now += 30_000;
    await runner.tick();
    expect(row(r0.id).samples!.length).toBeGreaterThan(n);
    host.unhealthy = true;
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    expect(states(r0.id)).not.toContain("rolling_back");
  });
  test("a job already running when the freeze starts is polled to its end", async () => {
    host.hold.add("pull");
    const r0 = seedApproved();
    await runner.tick();
    runner.freeze(true, "neo");
    host.hold.delete("pull");
    release("pull");
    await runner.tick();
    expect(row(r0.id).step).toBe("up");
    const upStarts = host.log.filter((l) => l.startsWith("up:")).length;
    await runner.tick();
    expect(host.log.filter((l) => l.startsWith("up:")).length).toBe(upStarts);
  });
});

describe("the runner's own timer", () => {
  test("armed only while a deploy is active and cancelled when none is", async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const r2 = createDeployRunner({
      ledger, registry: reg, transport: { async call(_h, verb, req) { return handle(verb, req); } },
      cards: { async post() { return undefined; }, async edit() {} }, cfg: () => cfg, policyHash: () => policy, now: () => now,
      resolveImage: async () => ({ error: "x" }), hub: {} as never, git: {} as never, claimsFor: () => [], migrationGlobs: () => [],
      isAdmin: () => true, timer: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; },
    });
    await r2.tick();
    expect(timers.length).toBe(0);
    seedApproved();
    await r2.tick();
    expect(timers.length).toBe(1);
    expect(timers[0]!.ms).toBe(Math.min(cfg.verify.sampleMs, cfg.jobPollMs));
    await r2.tick();
    expect(timers.length).toBe(1);
  });
});

const openItems = (kind: string) => ledger.attentionRows("shop", "deploy").filter((r) => r.kind === kind && r.resolvedAt === undefined);

describe("deploy items clear when their condition clears (review 12, spec 10.4)", () => {
  test("version_unconfirmed clears when the version URL shows the sha", async () => {
    versionShown = OLD;
    const r0 = seedApproved();
    expect((await drive(r0.id)).state).toBe("live");
    expect(openItems("version_unconfirmed")).toHaveLength(1);
    await runner.tick();
    expect(openItems("version_unconfirmed")).toHaveLength(1); // still the old sha
    versionShown = SHA;
    await runner.tick();
    expect(openItems("version_unconfirmed")).toHaveLength(0);
  });
  test("deploy_rollback_failed clears when the rollback is retried", async () => {
    host.fail.add("up");
    host.fail.add("rb_up");
    const r0 = seedApproved();
    expect((await drive(r0.id, 120)).state).toBe("rollback_failed");
    expect(openItems("deploy_rollback_failed")).toHaveLength(1);
    host.fail.delete("up");
    host.fail.delete("rb_up");
    expect((await runner.answer(r0.id, ans(r0.id, "retry_rollback"))).ok).toBe(true);
    expect(openItems("deploy_rollback_failed")).toHaveLength(0);
  });
  test("deploy_rollback_failed clears when the operator closes the deploy as handled", async () => {
    host.fail.add("up");
    host.fail.add("rb_up");
    const r0 = seedApproved();
    expect((await drive(r0.id, 120)).state).toBe("rollback_failed");
    expect((await runner.answer(r0.id, ans(r0.id, "handled"))).ok).toBe(true);
    expect(openItems("deploy_rollback_failed")).toHaveLength(0);
  });
  test("deploy_slow_step clears when the step ends", async () => {
    host.hold.add("migrate");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "backward", backup: true }));
    for (let i = 0; i < 6; i++) { await runner.tick(); now += 10_000; }
    now += cfg.slowStepNoticeMs + 1;
    await runner.tick();
    await runner.tick();
    expect(openItems("deploy_slow_step")).toHaveLength(1);
    host.hold.delete("migrate");
    release("migrate");
    expect((await drive(r0.id)).state).toBe("live");
    expect(openItems("deploy_slow_step")).toHaveLength(0);
  });
  test("deploy_stuck clears when the host answers, and a second outage raises it again", async () => {
    const r0 = seedApproved();
    for (let i = 0; i < 12 && row(r0.id).state !== "verifying"; i++) { await runner.tick(); now += 30_000; }
    const outage = async () => {
      host.down = true;
      for (let i = 0; i < 30; i++) { await runner.tick(); now += 60_000; }
    };
    await outage();
    expect(openItems("deploy_stuck")).toHaveLength(1);
    expect(drafts.filter((x) => x.kind === "deploy_stuck")).toHaveLength(1);
    host.down = false;
    await runner.tick();
    expect(openItems("deploy_stuck")).toHaveLength(0);
    expect((row(r0.id).baseline as any).m.stuckNoticed).toBeUndefined();
    await outage();
    expect(drafts.filter((x) => x.kind === "deploy_stuck")).toHaveLength(2);
    expect(openItems("deploy_stuck")).toHaveLength(1);
  });
});

describe("the deploy freeze and the operator's taps (review 23, spec 8.10)", () => {
  async function stuckRow(): Promise<DeployRow> {
    host.fail.add("up");
    const r0 = seedApproved(manifest({ migrations: ["m.sql"], compat: "forward_only", backup: true }));
    const r = await drive(r0.id);
    expect(r.state).toBe("needs_operator");
    host.fail.delete("up");
    return r;
  }
  test("a rollback the operator confirms while frozen starts no step until resume", async () => {
    const r = await stuckRow();
    runner.freeze(true, "neo");
    await runner.answer(r.id, ans(r.id, "rollback_app"));
    expect((await runner.answer(r.id, ans(r.id, "rollback_confirm"))).ok).toBe(true);
    const logged = host.log.length;
    for (let i = 0; i < 4; i++) { await runner.tick(); now += 30_000; }
    expect(row(r.id).state).toBe("rolling_back");
    expect(host.log.slice(logged).some((l) => l.startsWith("up:"))).toBe(false);
    runner.freeze(false, "neo");
    expect((await drive(r.id)).state).toBe("rolled_back");
  });
  test("a retried rollback while frozen starts no step until resume", async () => {
    host.fail.add("up");
    host.fail.add("rb_up");
    const r0 = seedApproved();
    expect((await drive(r0.id, 120)).state).toBe("rollback_failed");
    host.fail.delete("up");
    host.fail.delete("rb_up");
    runner.freeze(true, "neo");
    expect((await runner.answer(r0.id, ans(r0.id, "retry_rollback"))).ok).toBe(true);
    const logged = host.log.length;
    for (let i = 0; i < 4; i++) { await runner.tick(); now += 30_000; }
    expect(host.log.slice(logged).some((l) => l.startsWith("up:"))).toBe(false);
    runner.freeze(false, "neo");
    expect((await drive(r0.id, 120)).state).toBe("rolled_back");
  });
});
