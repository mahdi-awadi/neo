// W5 T4 (AC F.4 reader half, review focus 5): hosts, environments, deploy, policy and neoEnv readers.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_DEPLOY_CFG, DEFAULT_POLICY_CFG, readDeployCfg, readEnvironmentsCfg, readHostsCfg, readNeoEnvCfg, readPolicyCfg,
} from "../src/engine/deploy-cfg";

const collect = () => { const w: string[] = []; return { w, warn: (m: string) => w.push(m) }; };

test("undefined gives every default of spec 13, everything off", () => {
  const { w, warn } = collect();
  const d = readDeployCfg(undefined, warn);
  expect(d).toEqual(DEFAULT_DEPLOY_CFG);
  expect(d.enabled).toBe(false);
  expect(d).toMatchObject({
    startWithinMs: 1_800_000, proposalTtlMs: 0, statusFreshMs: 600_000, jobPollMs: 10_000, slowStepNoticeMs: 1_800_000,
    unreachableNoticeMs: 900_000, minFreeDiskMb: 2048, minShimVersion: "1.0.0", workerBreakGlass: true,
    breakGlassMinReason: 20, breakGlassConfirmMs: 300_000, healthMinIntervalMs: 30_000, undeployedNoticeHours: 72, samplesKeep: 200,
    ssh: { connectTimeoutSec: 10, serverAliveSec: 15, callTimeoutMs: 120_000, maxResponseChars: 1_000_000 },
    heartbeat: { everyMs: 300_000, unreachableAfter: 3 },
    verify: { windows: 2, windowMs: 300_000, sampleMs: 30_000, severeConsecutive: 2, restartDelta: 1, errorRateFactor: 2, minRequests: 50, absErrorRate: 0.02, rollbackWindowMs: 300_000, sampleGapRestart: 3 },
    logs: { maxLines: 200, maxChars: 20_000 }, oci: { timeoutMs: 20_000, maxManifestBytes: 4_194_304, maxConfigBytes: 4_194_304 },
    imageAuth: {}, audit: { scanProjectEnvFiles: true, maxEnvFileBytes: 65_536 },
  });
  expect(readPolicyCfg(undefined, warn)).toEqual(DEFAULT_POLICY_CFG);
  expect(DEFAULT_POLICY_CFG).toEqual({
    prodRules: "off", prodShellFolders: [], observeEventEveryMs: 3_600_000, prodReach: { hosts: [], keys: [], exemptFolders: [], sshIdentities: false },
    browserTools: ["mcp__playwright__browser_navigate", "mcp__playwright__browser_tabs", "mcp__chrome__navigate_page", "mcp__chrome__new_page"],
  });
  expect(readNeoEnvCfg(undefined)).toEqual({ enabled: false });
  expect(w).toEqual([]);
});

test("good values are kept; 0 is allowed where it means off", () => {
  const { w, warn } = collect();
  const d = readDeployCfg({ enabled: true, slowStepNoticeMs: 0, undeployedNoticeHours: 0, ssh: { callTimeoutMs: 5000 }, verify: { absErrorRate: 0.5 }, imageAuth: { "ghcr.io": { usernameEnv: "U", tokenEnv: "T" } } }, warn);
  expect(d.enabled).toBe(true);
  expect(d.slowStepNoticeMs).toBe(0);
  expect(d.undeployedNoticeHours).toBe(0);
  expect(d.ssh).toEqual({ ...DEFAULT_DEPLOY_CFG.ssh, callTimeoutMs: 5000 });
  expect(d.verify.absErrorRate).toBe(0.5);
  expect(d.imageAuth).toEqual({ "ghcr.io": { usernameEnv: "U", tokenEnv: "T" } });
  expect(w).toEqual([]);
});

test("each bad value keeps its default with one warning", () => {
  const { w, warn } = collect();
  const d = readDeployCfg({ enabled: "yes", startWithinMs: -5, jobPollMs: 1.5, minShimVersion: 3, ssh: { connectTimeoutSec: "x" }, verify: { absErrorRate: 7 }, imageAuth: { r: { usernameEnv: "U" } } }, warn);
  expect(d).toEqual(DEFAULT_DEPLOY_CFG);
  expect(w.length).toBe(7);
  expect(w.some((m) => m.includes("deploy.startWithinMs"))).toBe(true);
});

test("startWithinMs 0 disables the approved-row expiry without a warning", () => {
  const { w, warn } = collect();
  expect(readDeployCfg({ startWithinMs: 0 }, warn).startWithinMs).toBe(0);
  expect(w).toEqual([]);
});

test.each([-1, 1.5, NaN, Infinity, "0", null])("invalid startWithinMs %p keeps the default with one field warning", (startWithinMs) => {
  const { w, warn } = collect();
  expect(readDeployCfg({ startWithinMs }, warn).startWithinMs).toBe(1_800_000);
  expect(w).toHaveLength(1);
  expect(w[0]).toContain("deploy.startWithinMs");
});

test("policy: unknown enum and non-array list keep defaults with one warning each", () => {
  const { w, warn } = collect();
  const p = readPolicyCfg({ prodRules: "maybe", prodShellFolders: "/srv", browserTools: [1], observeEventEveryMs: -1 }, warn);
  expect(p).toEqual(DEFAULT_POLICY_CFG);
  expect(w.length).toBe(4);
  expect(readPolicyCfg({ prodRules: "enforce", prodShellFolders: ["/srv/prod"] }, warn)).toMatchObject({ prodRules: "enforce", prodShellFolders: ["/srv/prod"] });
});

test("neoEnv: only a boolean true turns it on", () => {
  expect(readNeoEnvCfg({ enabled: true })).toEqual({ enabled: true });
  expect(readNeoEnvCfg({ enabled: "true" })).toEqual({ enabled: false });
});

test("environments parse with defaults; bad values keep defaults", () => {
  const { w, warn } = collect();
  const e = readEnvironmentsCfg({ prod: { host: "h1" }, dev: { host: "this", domains: ["a.example.com"], primary: true } }, warn);
  expect(e.prod).toMatchObject({ host: "h1", owner: "external", imageTag: "{sha}", identity: "label", deployedVersionPath: "version", domains: [] });
  expect(e.prod!.prodConfigGlobs).toContain("deploy/**");
  expect(e.dev).toMatchObject({ domains: ["a.example.com"], primary: true });
  expect(w).toEqual([]);
  const bad = readEnvironmentsCfg({ prod: { host: "h1", owner: "robot", identity: "x", domains: "a", imageTag: 4 }, nope: { host: "h" }, qa: 3 }, warn);
  expect(bad.prod).toMatchObject({ owner: "external", identity: "label", domains: [], imageTag: "{sha}" });
  expect(Object.keys(bad)).toEqual(["prod"]);
  expect(w.length).toBe(6);
});

test("hosts: a remote and a local host parse; defaults for port, user, platform", () => {
  const { w, warn } = collect();
  const h = readHostsCfg({
    "prod-1": { env: "prod", ssh: { address: "203.0.113.10", key: "/root/.ssh/neo-deploy-a", hostKey: "ssh-ed25519 AAAA" }, addresses: ["2001:db8::10"] },
    "this-host": { env: "dev", local: true },
  }, warn);
  expect(h["prod-1"]).toMatchObject({ env: "prod", local: false, ssh: { port: 22, user: "neo-deploy", key: "/root/.ssh/neo-deploy-a" }, platform: "linux/amd64", addresses: ["2001:db8::10"] });
  expect(h["this-host"]).toMatchObject({ env: "dev", local: true });
  expect(h["this-host"]!.ssh).toBeUndefined();
  expect(w).toEqual([]);
});

test("review focus 5: a key with ~, .., or a relative path is refused with a plain reason", () => {
  for (const key of ["~/.ssh/neo-a", "/root/.ssh/../neo-a", "keys/neo-a", ""]) {
    const { w, warn } = collect();
    const h = readHostsCfg({ h: { env: "prod", ssh: { address: "a", key, hostKey: "ssh-ed25519 AAAA" } } }, warn);
    expect(h.h).toBeUndefined();
    expect(w.length).toBe(1);
    expect(w[0]).toContain("hosts.h.ssh.key");
  }
});

test("review focus 5: a key that is a symlink out of .ssh is refused; one inside .ssh is kept", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-key-"));
  mkdirSync(join(root, ".ssh")); mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere", "real"), "x"); writeFileSync(join(root, ".ssh", "real"), "x");
  symlinkSync(join(root, "elsewhere", "real"), join(root, ".ssh", "out"));
  symlinkSync(join(root, ".ssh", "real"), join(root, ".ssh", "in"));
  const host = (key: string) => ({ h: { env: "prod", ssh: { address: "a", key, hostKey: "ssh-ed25519 AAAA" } } });
  const a = collect();
  expect(readHostsCfg(host(join(root, ".ssh", "out")), a.warn).h).toBeUndefined();
  expect(a.w.length).toBe(1);
  const b = collect();
  expect(readHostsCfg(host(join(root, ".ssh", "in")), b.warn).h).toBeDefined();
  expect(b.w).toEqual([]);
});

test("hosts: a non-object host or section is dropped with one warning", () => {
  const { w, warn } = collect();
  expect(readHostsCfg({ a: 3 }, warn)).toEqual({});
  expect(readHostsCfg("x", warn)).toEqual({});
  expect(w.length).toBe(2);
});
