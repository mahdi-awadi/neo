// WCCA W5 T29 (AC 5.5.12 wiring, 5.4.1 boot half): the daemon's deploy, host and policy wiring, with fakes. The full daemon is
// never started and no host is contacted; the boot module is called the way the daemon calls it, and daemon.ts is read for
// what it wires. Everything is off by default: no hosts / deploy off / prodRules off = nothing built, no step, no policy.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditOf, bootDeploy, bootPolicy, bootRegistry, cardContextOf, frontendDepsOf, issuedLogOpsOf, migrationGlobsFor, recordingTransport, type DeployBootConfig } from "../src/engine/deploy-boot";
import { DEFAULT_WHAT_CHANGED_CFG } from "../src/engine/diagnose-cfg";
import { DEFAULT_DEPLOY_CFG, DEFAULT_POLICY_CFG, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import { decide, setPolicy } from "../src/engine/governor";
import { fakeTransport } from "../src/engine/host-transport";
import { openLedger } from "../src/engine/ledger";
import { policyRuleAdder } from "../src/engine/commands";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const NOW = 1_800_000_000_000;
const HK = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc";
const work = mkdtempSync(join(tmpdir(), "w5wire-"));

const rawHost: RawHost = {
  env: "prod", local: false, addresses: [], aliases: [], dockerContexts: ["main-ctx"], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: "/root/.ssh/neo-deploy-prod-1", hostKey: HK },
};
const rawEnv: RawEnvironment = {
  host: "prod-1", owner: "neo", fromBranch: "main", domains: ["shop.example.com"], deployedVersionPath: "version", imageTag: "{sha7}",
  identity: "label", prodConfigGlobs: [],
};
const cfgOf = (over: Partial<DeployBootConfig> = {}): DeployBootConfig => ({
  workRoot: work, hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } as never,
  deploy: { ...DEFAULT_DEPLOY_CFG, enabled: true }, policy: { ...DEFAULT_POLICY_CFG }, neoEnv: { enabled: false }, ...over,
});
const hub = { verifyRevision: async () => { throw new Error("unused"); }, freeze: () => { throw new Error("unused"); } } as never;

afterEach(() => setPolicy());

function deploy(cfg: DeployBootConfig, over: Record<string, unknown> = {}) {
  const ledger = openLedger(":memory:");
  const registry = bootRegistry({ cfg, ledger, now: () => NOW, log: () => {} });
  const t = fakeTransport(() => ({ ok: false, error: { kind: "spawn", detail: "fake: no server" } }));
  const dir = mkdtempSync(join(tmpdir(), "w5kh-"));
  const boot = bootDeploy({
    cfg, ledger, registry, hub, now: () => NOW, knownHostsDir: join(dir, "known-hosts"), chatId: () => 1, isAdminId: (id) => id === 5,
    transport: t, ...over,
  });
  return { ledger, registry, boot, t, dir };
}

describe("the registry and its problems", () => {
  test("a dropped entry is one registry_problem item; it resolves once the entry is fixed", () => {
    const ledger = openLedger(":memory:");
    const bad = cfgOf({ hosts: { "prod-1": { ...rawHost, ssh: { ...rawHost.ssh!, hostKey: "garbage" } } } });
    const reg = bootRegistry({ cfg: bad, ledger, now: () => NOW, log: () => {} });
    expect(reg.problems().length).toBeGreaterThan(0);
    const rows = ledger.attentionRows("hosts", "deploy").filter((r) => r.kind === "registry_problem");
    expect(rows.length).toBe(reg.problems().length);
    expect(rows.every((r) => r.resolvedAt === undefined)).toBe(true);
    bootRegistry({ cfg: cfgOf(), ledger, now: () => NOW + 1, log: () => {} });
    expect(ledger.attentionRows("hosts", "deploy").filter((r) => r.kind === "registry_problem" && r.resolvedAt === undefined)).toEqual([]);
  });
  test("an empty config gives an empty registry and no item", () => {
    const ledger = openLedger(":memory:");
    const reg = bootRegistry({ cfg: { workRoot: work, hosts: {}, projects: {} } as never, ledger, now: () => NOW });
    expect(reg.problems()).toEqual([]);
    expect(ledger.attentionRows("hosts", "deploy")).toEqual([]);
  });
});

describe("the policy at boot and after a rule change", () => {
  const sh = (command: string) => decide("Bash", { command }, { folder: join(work, "shop"), outOfFolderWrites: "allow" });
  function boot(cfg: DeployBootConfig) {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg, ledger, now: () => NOW, log: () => {} });
    return { ledger, ...bootPolicy({ cfg, ledger, registry, dataDir: join(work, "data"), now: () => NOW }) };
  }
  // SPEC-REQUIRED BEHAVIOUR CHANGE (spec §2, final review finding 4): this test used to lock "no policy at all" when prodRules and neoEnv
  // are off. The deploy-identity floor is on whenever a remote host with a key exists, and operator rules always apply.
  test("prodRules off and neoEnv off: the floor and the operator rows are installed, the built-in rules stay silent (spec-required change)", () => {
    const b = boot(cfgOf());
    const status = b.recompile();
    expect(status).toEqual({ mode: "off", ok: true });
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true }); // built-ins are off
    expect(sh("ssh neo-deploy@203.0.113.10 ls")).toHaveProperty("deny"); // the deploy-identity floor
    expect(b.ledger.policyRows()).toEqual([]); // no built-in row is stored while everything is off
    expect(sh("rsync-thing --go")).toEqual({ allow: true });
    const add = policyRuleAdder({ ledger: b.ledger, workRoot: work, now: () => NOW, changed: b.recompile });
    expect(add({ folder: join(work, "shop"), tool: "Bash", pattern: "rsync-thing", effect: "deny", createdBy: "proposal:att:1" })).toBeGreaterThan(0);
    const v = sh("rsync-thing --go");
    expect("deny" in v || "escalate" in v).toBe(true); // an operator rule always applies, even in off
  });
  test("enforce: set at boot; a config change plus recompile (what /rules does) takes effect at once", () => {
    const cfg = cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "enforce" } });
    const b = boot(cfg);
    b.recompile();
    expect(sh("docker --context main-ctx ps")).toHaveProperty("escalate");
    expect(b.ledger.policyRows().length).toBeGreaterThan(0); // the built-in rows exist
    cfg.policy = { ...DEFAULT_POLICY_CFG, prodRules: "off" };
    b.recompile();
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true });
  });
  test("an operator rule added through the adder is in force after the recompile it triggers", () => {
    const cfg = cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "enforce" } });
    const b = boot(cfg);
    b.recompile();
    expect(sh("rsync-thing --go")).toEqual({ allow: true });
    const folder = join(work, "shop");
    const add = policyRuleAdder({ ledger: b.ledger, workRoot: work, now: () => NOW, changed: b.recompile });
    expect(add({ folder, tool: "Bash", pattern: "rsync-thing", effect: "deny", createdBy: "proposal:att:1" })).toBeGreaterThan(0);
    const v = sh("rsync-thing --go");
    expect("deny" in v || "escalate" in v).toBe(true);
    expect(() => add({ folder: "/etc", tool: "Bash", pattern: "x", effect: "ask", createdBy: "p" })).toThrow(); // outside the work root
  });
  test("observe: the verdict is unchanged and one policy_match event is recorded", () => {
    const cfg = cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "observe" } });
    const b = boot(cfg);
    b.recompile();
    expect(sh("docker --context main-ctx ps")).toEqual({ allow: true });
    const evs = b.ledger.listEvents({ kind: "policy_match" });
    expect(evs.length).toBe(1);
    expect(JSON.stringify(evs[0])).not.toContain("main-ctx");
  });
});

describe("the policy fails closed when the compile throws", () => {
  const sh = (command: string) => decide("Bash", { command }, { folder: join(work, "shop"), outOfFolderWrites: "allow" });
  const badRow = { ruleKey: "op:bad", origin: "operator", effect: "deny", project: undefined, get matcher(): never { throw new Error("bad operator row"); } };
  function boot(cfg: DeployBootConfig, mode: "operator" | "all") {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg, ledger, now: () => NOW, log: () => {} });
    let bad = true;
    const reg = mode === "all" ? { ...registry, endpoints: () => { if (bad) throw new Error("registry broken"); return registry.endpoints(); }, hosts: () => registry.hosts() } : registry;
    const led = new Proxy(ledger, { get: (t, k) => (k === "policyRows" ? () => (bad ? [...t.policyRows(), badRow] : t.policyRows()) : (t as never)[k]) });
    const b = bootPolicy({ cfg, ledger: led, registry: reg as never, dataDir: join(work, "data"), now: () => NOW });
    return { ledger, ...b, fix: () => { bad = false; } };
  }
  const open = (l: ReturnType<typeof openLedger>) => l.attentionRows("hosts", "deploy").filter((r) => r.kind === "policy_unavailable" && r.resolvedAt === undefined);
  test("a bad operator row: the built-ins still apply, one event, one item; a good recompile resolves it", () => {
    const cfg = cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "enforce" } });
    const b = boot(cfg, "operator");
    b.recompile();
    b.recompile();
    expect(sh("docker --context main-ctx ps")).toHaveProperty("escalate");
    expect(b.ledger.listEvents({ kind: "policy_compile_failed" }).length).toBe(1);
    expect(open(b.ledger).length).toBe(1);
    b.fix();
    b.recompile();
    expect(open(b.ledger)).toEqual([]);
  });
  test("enforce and nothing compiles: the emergency policy denies remote reach and allows plain local work", () => {
    const b = boot(cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "enforce" } }), "all");
    b.recompile();
    for (const c of ["ssh prod-1 ls", "scp a b:/x", "rsync -a a b:/x", "docker --context main-ctx ps", "docker -H ssh://x ps", "kubectl --context prod get pods", "cat ~/.ssh/id_ed25519"]) {
      expect(sh(c)).toHaveProperty("deny");
    }
    expect(sh("ls -la")).toEqual({ allow: true });
    expect(open(b.ledger).length).toBe(1);
    b.fix();
    b.recompile();
    expect(open(b.ledger)).toEqual([]);
    expect(sh("ssh prod-1 ls")).not.toEqual({ allow: true });
  });
  test("observe and nothing compiles: no policy, verdicts unchanged, item raised", () => {
    const b = boot(cfgOf({ policy: { ...DEFAULT_POLICY_CFG, prodRules: "observe" } }), "all");
    b.recompile();
    expect(sh("ssh prod-1 ls")).not.toHaveProperty("deny");
    expect(open(b.ledger).length).toBe(1);
  });
});

describe("the engine-side facts the runner and the tools read", () => {
  test("migration globs: the accepted policy's paths.migration, else whatChanged.migrationGlobs, else the default (one lookup)", () => {
    const ledger = openLedger(":memory:");
    const folder = join(work, "shop");
    const cfg = cfgOf({ whatChanged: { ...DEFAULT_WHAT_CHANGED_CFG, migrationGlobs: ["db/**"] } });
    expect(migrationGlobsFor({ cfg, ledger })(folder)).toEqual(["db/**"]);
    expect(migrationGlobsFor({ cfg: cfgOf(), ledger })(folder)).toEqual([...DEFAULT_WHAT_CHANGED_CFG.migrationGlobs]);
    ledger.savePolicy(folder, "h1", { paths: { migration: ["schema/**"] } }, NOW);
    ledger.acceptPolicy(folder, "h1", "op", NOW);
    expect(migrationGlobsFor({ cfg, ledger })(folder)).toEqual(["schema/**"]);
  });
  test("an issued logs op id is recorded BEFORE the call and found directly, however many calls came after", async () => {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg: cfgOf(), ledger, now: () => NOW, log: () => {} });
    const host = registry.host("prod-1")!;
    let seenDuringCall = false;
    const inner = fakeTransport(() => { seenDuringCall = issuedLogOpsOf(ledger)("prod-1").has("op.first"); return { ok: false, error: { kind: "spawn", detail: "x" } }; });
    const t = recordingTransport(inner, ledger, () => NOW);
    await t.call(host, "logs", { opId: "op.first", project: "shop", service: "api", sinceSec: 60, lines: 5 } as never);
    expect(seenDuringCall).toBe(true);
    for (let i = 0; i < 6000; i++) await t.call(host, "health", { opId: `h.${i}`, project: "shop" } as never);
    const set = issuedLogOpsOf(ledger)("prod-1", 0);
    expect(set.has("op.first")).toBe(true);
    expect(set.has("op.never")).toBe(false);
    expect(issuedLogOpsOf(ledger)("other-host").has("op.first")).toBe(false);
  });
  test("the card context: commits, live-since, passed checks and the start-by window", () => {
    const ledger = openLedger(":memory:");
    ledger.setMeta("deploy-live:shop:prod", { sha: "a".repeat(40), digests: {}, at: NOW - 5000 }, NOW);
    const ctx = cardContextOf({
      ledger, cfg: () => ({ ...DEFAULT_DEPLOY_CFG, startWithinMs: 600_000 }),
      git: { countBetween: (_f: string, a: string, b: string) => (a === "a".repeat(40) && b === "b".repeat(40) ? 12 : undefined) },
    });
    const row = { project: "shop", env: "prod", folder: "/w/shop", state: "proposed", sha: "b".repeat(40), prevSha: "a".repeat(40), manifest: { prevSha: "a".repeat(40) } } as never;
    expect(ctx(row)).toEqual({ commits: 12, liveSince: NOW - 5000, startWithinMs: 600_000 });
    const vid = ledger.recordVerification({
      orderId: "deploy:7", trigger: "revision", workKind: "chore", required: ["checks"], result: "pass", reason: "ok",
      evidence: [{ kind: "test", name: "unit", ok: true }, { kind: "tsc", name: "types", ok: true }, { kind: "lint", name: "lint", ok: false }],
      findings: [], startedAt: 1, endedAt: 500, baseSha: "b", headSha: "b".repeat(40), policyHash: "h1", envId: "e", folder: "/w/shop", project: "shop",
    } as never);
    expect(ctx({ ...(row as object), evidenceId: vid } as never)).toEqual({ commits: 12, liveSince: NOW - 5000, startWithinMs: 600_000, checks: 2 });
    expect(ctx({ ...(row as object), prevSha: undefined, manifest: {} } as never)).toEqual({ liveSince: NOW - 5000, startWithinMs: 600_000 }); // no live sha known, no commit count
  });
});

describe("hosts, the heartbeat steps and the runner", () => {
  test("deploy off, or no remote host: nothing is built, no step, no file, no call", () => {
    const off = deploy(cfgOf({ deploy: { ...DEFAULT_DEPLOY_CFG, enabled: false } }));
    expect(off.boot).toBeUndefined();
    expect(existsSync(join(off.dir, "known-hosts"))).toBe(false);
    const none = deploy(cfgOf({ hosts: {}, projects: {} as never }));
    expect(none.boot).toBeUndefined();
    expect(none.t.calls).toEqual([]);
    const local = deploy(cfgOf({ hosts: { "this-host": { env: "dev", local: true, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64" } }, projects: {} as never }));
    expect(local.boot).toBeUndefined();
  });
  test("with a host: both steps, in order, and the known-hosts file is written 0600", () => {
    const w = deploy(cfgOf());
    expect(w.boot!.steps.map(([n]) => n)).toEqual(["hosts", "deploys"]);
    const file = join(w.dir, "known-hosts", "prod-1");
    expect(readFileSync(file, "utf8")).toContain("ssh-ed25519");
    expect(readFileSync(file, "utf8")).not.toContain("garbage");
  });
  test("the hosts step runs the heartbeat at most once per deploy.heartbeat.everyMs; the deploys step runs every tick", async () => {
    let now = NOW;
    const cfg = cfgOf({ deploy: { ...DEFAULT_DEPLOY_CFG, enabled: true, heartbeat: { everyMs: 1000, unreachableAfter: 3 } } });
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg, ledger, now: () => now, log: () => {} });
    const t = fakeTransport(() => ({ ok: false, error: { kind: "spawn", detail: "fake" } }));
    const boot = bootDeploy({ cfg, ledger, registry, hub, now: () => now, knownHostsDir: join(mkdtempSync(join(tmpdir(), "w5kh-")), "k"), chatId: () => 1, isAdminId: () => false, transport: t })!;
    ledger.ensureHostRow("prod-1", "prod", now); // checked once by the operator: the heartbeat looks at it
    const hosts = boot.steps[0]![1];
    await hosts();
    const first = t.calls.length;
    expect(first).toBeGreaterThan(0);
    now += 500;
    await hosts();
    expect(t.calls.length).toBe(first);
    now += 600;
    await hosts();
    expect(t.calls.length).toBeGreaterThan(first);
    await boot.steps[1]![1](); // the runner tick with nothing to do contacts no host
  });
  test("the boot reconcile is contained and runs on an empty ledger", async () => {
    const w = deploy(cfgOf());
    await expect(w.boot!.reconcileAtBoot()).resolves.toBeUndefined();
  });
  test("the tool deps carry the runner, the registry and the same transport; prod logs follow observability", () => {
    const w = deploy(cfgOf(), { prodTelemetry: () => "redacted" });
    expect(w.boot!.tools.runner).toBe(w.boot!.runner);
    expect(w.boot!.tools.prodTelemetry?.()).toBe("redacted");
    expect(w.boot!.tools.cfg().enabled).toBe(true);
  });
  test("the tools may contact a host only after the operator's first check made its row", () => {
    const w = deploy(cfgOf());
    expect(w.boot!.tools.hostChecked("prod-1")).toBe(false);
    w.ledger.ensureHostRow("prod-1", "prod", NOW);
    expect(w.boot!.tools.hostChecked("prod-1")).toBe(true);
  });
});

describe("what the surfaces get", () => {
  test("without a runner: no commands, no attention taps; the rules hook, the audit and the targets are still there", () => {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg: cfgOf(), ledger, now: () => NOW, log: () => {} });
    let changed = 0;
    const f = frontendDepsOf({ rulesChanged: () => void changed++, audit: () => [], registry });
    expect(f.commands).toBeUndefined();
    expect(f.attention).toBeUndefined();
    f.rulesChanged!();
    expect(changed).toBe(1);
    expect(f.targets!("shop").map((t) => t.env)).toEqual(["prod"]);
  });
  test("with a runner: /deploy and /hosts get it, and Adopt and Acknowledge call the runner and the heartbeat", () => {
    const w = deploy(cfgOf());
    const f = frontendDepsOf({ deploy: w.boot, rulesChanged: () => {}, audit: () => [], registry: w.registry });
    expect(f.commands?.runner).toBe(w.boot!.runner);
    expect(f.commands?.heartbeat).toBe(w.boot!.heartbeat);
    expect(typeof f.attention!.adopt("shop", "prod", "me").text).toBe("string");
    expect(typeof f.attention!.acknowledge("prod-1", "me")).toBe("string");
  });
  test("/audit runs the checks over the registry and shows no secret", () => {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg: cfgOf(), ledger, now: () => NOW, log: () => {} });
    const checks = auditOf({ cfg: cfgOf(), ledger, registry, neoFolder: work, home: work, uid: 0 })();
    expect(checks.length).toBeGreaterThan(3);
    expect(JSON.stringify(checks)).not.toContain(HK);
  });
  test("/audit reports domain ambiguity without printing the configured names", () => {
    const ledger = openLedger(":memory:");
    const cfg = cfgOf({ projects: {
      shop: { environments: { prod: { ...rawEnv, domains: ["*.sensitive.example", "unique.example"] } } },
      another: { environments: { prod: { ...rawEnv, domains: ["crossed.sensitive.example"] } } },
    } });
    const registry = bootRegistry({ cfg, ledger, now: () => NOW, log: () => {} });
    const check = auditOf({ cfg, ledger, registry, neoFolder: work, home: work, uid: 0 })()
      .find(row => row.id === "domain-bindings");
    expect(check).toMatchObject({ status: "warn", detail: "2 unique domain probes, 1 ambiguous." });
    expect(JSON.stringify(check)).not.toMatch(/sensitive\.example|unique\.example|prod-1/);
  });
});

describe("daemon.ts wires it", () => {
  test("the registry, the policy, the runner, the cards and the steps", () => {
    expect(daemon).toContain("bootRegistry({ cfg, ledger");
    expect(daemon).toContain("cfg.localEnv = projectRegistry.localEnv()");
    expect(daemon).toContain("policyBoot.recompile()");
    expect(daemon).toContain("rulesChanged: policyBoot.recompile");
    expect(daemon).toContain("deployTargets: (p) => projectRegistry.targets(p)");
    expect(daemon.indexOf("...(deployBoot?.steps ?? [])")).toBeGreaterThan(0);
    expect(daemon.indexOf("...(deployBoot?.steps ?? [])")).toBeLessThan(daemon.indexOf('["scheduler"'));
    expect(daemon.match(/reconcileAtBoot\(\)/g)?.length).toBe(1);
  });
  test("rule proposals reach the rule store and its recompile; the old refusal is gone", () => {
    expect(daemon).toContain("policyRules: true");
    expect(daemon).toContain("addPolicyRule: policyRuleAdder({ ledger, workRoot: cfg.workRoot, now: Date.now, changed: policyBoot.recompile })");
    expect(daemon).not.toContain("policyRules: false");
  });
  test("both surfaces get the deploy bag and the tools", () => {
    expect((daemon.match(/deployFront/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(daemon).toContain("deployTools: deployBoot.tools");
    expect(daemon).toContain("deploy: deployBoot.tools");
  });
});
