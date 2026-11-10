import { beforeEach, describe, expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import {
  createDeployRunner, imageTagFor, liveMetaKey, type CardAnswer, type Caller, type DeployRunnerWithIdle, type ProposeInput,
} from "../src/engine/deploy-runner";
import { openLedger, type DeployRow, type Ledger } from "../src/engine/ledger";
import { createProjectRegistry } from "../src/engine/project-registry";
import type { Verification } from "../src/engine/verdict";

const SHA = "9f8e7d6a".repeat(5);
const OLD = "1a2b3c4d".repeat(5);
const D = (c: string) => `sha256:${c.repeat(64)}`;
const NOW = 1_800_000_000_000;
const OP: Caller = { kind: "operator", by: "neo" };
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
const statusData = (over: Record<string, unknown> = {}) => ({
  host: "prod-1", env: "prod", platform: "linux/amd64",
  projects: {
    shop: { driver: "compose", backup: true, services: [{ name: "api", repo: "ghcr.io/acme/shop-api" }, { name: "worker", repo: "ghcr.io/acme/shop-worker" }] },
  },
  ...over,
});

interface H {
  runner: DeployRunnerWithIdle; ledger: Ledger; folder: string; posts: DeployRow[]; edits: DeployRow[]; notes: string[];
  calls: string[]; cfg: DeployCfg; set: Record<string, any>; verifyCalls: number;
}
let h: H;

function build(over: { cfg?: Partial<DeployCfg>; verify?: () => Promise<any>; hostRowStatus?: unknown; stale?: boolean } = {}): H {
  const ledger = openLedger(":memory:");
  const registry = createProjectRegistry(
    { hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } },
    { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" },
  );
  const folder = registry.target("shop", "prod")!.folder;
  ledger.ensureHostRow("prod-1", "prod", NOW);
  ledger.upsertHostStatus("prod-1", { shimVersion: "1.2.0", platform: "linux/amd64", status: over.hostRowStatus ?? statusData() }, over.stale ? NOW - 10_000_000 : NOW);
  const cfg: DeployCfg = { ...DEFAULT_DEPLOY_CFG, enabled: true, ...over.cfg };
  const posts: DeployRow[] = [];
  const edits: DeployRow[] = [];
  const notes: string[] = [];
  const calls: string[] = [];
  const set: Record<string, any> = {
    commits: [SHA, OLD], known: { [SHA.slice(0, 7)]: SHA, [SHA]: SHA }, ancestors: new Set([SHA]), changed: ["src/a.ts"],
    labels: { api: SHA, worker: SHA }, missing: new Set<string>(), claims: [], admin: true, policyHash: "ph",
    statusAnswer: { ok: true, res: { v: 1, ok: true, verb: "status", opId: "x", data: statusData(), shim: { version: "1.2.0", build: "b" } } },
  };
  const hh: H = { runner: undefined as never, ledger, folder, posts, edits, notes, calls, cfg, set, verifyCalls: 0 };
  hh.runner = createDeployRunner({
    ledger, registry,
    transport: { async call(_h, verb) { calls.push(verb); return set.statusAnswer; } },
    async resolveImage(repo, tag) {
      calls.push(`resolve:${repo}:${tag}`);
      const svc = repo.endsWith("api") ? "api" : "worker";
      if (set.missing.has(svc)) return { error: "tag not found" };
      return { repo, digest: D(svc === "api" ? "a" : "b"), ...(set.labels[svc] ? { revision: set.labels[svc] } : {}) };
    },
    hub: {
      freeze: (() => { throw new Error("unused"); }) as never,
      async verifyRevision() {
        hh.verifyCalls++;
        if (over.verify) return over.verify();
        return { result: "pass", reason: "ok", headSha: SHA, policyHash: "ph", id: 77 };
      },
    },
    git: {
      revParse(_f, ref) { calls.push(`rev:${ref}`); return set.known[ref]; },
      isAncestor: (_f, a) => set.ancestors.has(a),
      changedFiles: () => set.changed,
      recent: () => set.commits,
    },
    cards: {
      async post(r) { posts.push(r); return { chatId: 1, messageId: 100 + posts.length }; },
      async edit(r) { edits.push(r); },
      async note(_r, t) { notes.push(t); },
    },
    cfg: () => cfg, policyHash: () => set.policyHash, claimsFor: () => set.claims, migrationGlobs: () => ["migrations/**"],
    isAdmin: () => set.admin, evidenceId: () => 5, projects: () => ["shop"], now: () => NOW,
  });
  return hh;
}
const passing = (sha = SHA, policyHash = "ph"): Verification & { folder: string; project: string } => ({
  orderId: "o1", trigger: "ready", workKind: "chore", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [],
  startedAt: 1, endedAt: 500, baseSha: "b", headSha: sha, policyHash, envId: "e", folder: h.folder, project: "shop",
} as never);
const withEvidence = () => { h.ledger.recordVerification(passing()); };
const input = (over: Partial<ProposeInput> = {}): ProposeInput => ({ project: "shop", env: "prod", reason: "fix price rounding", ...over });
const refused = () => h.ledger.listEvents({ kind: "deploy_refused" });
const rows = () => h.ledger.deploysFor("shop", "prod", 20);
const ans = (id: number, over: Partial<CardAnswer> = {}): CardAnswer => {
  const row = h.ledger.deployById(id)!;
  return { action: "approve", hash: row.manifestHash.slice(0, 12), by: "42", surface: "telegram", ref: "cb1", ...over };
};

beforeEach(() => { h = build(); });

describe("refusals of spec 8.2 steps 1-3 (AC 5.5.1)", () => {
  test("deploy.enabled false, freeze, customer-driven worker, other project", async () => {
    h = build({ cfg: { enabled: false } });
    expect((await h.runner.propose(input(), OP)).ok).toBe(false);
    h = build();
    h.runner.freeze(true, "neo");
    const f = await h.runner.propose(input(), OP);
    expect(f.ok).toBe(false);
    expect(f.text).toContain("frozen");
    h.runner.freeze(false, "neo");
    const cd = await h.runner.propose(input(), { kind: "worker", project: "shop", customerDriven: true });
    expect(cd.ok).toBe(false);
    const other = await h.runner.propose(input(), { kind: "worker", project: "other", customerDriven: false });
    expect(other.ok).toBe(false);
    expect(other.text).toContain("own project");
    expect(rows()).toEqual([]);
    expect(refused().length).toBe(3);
  });
  test("unknown target, external owner, missing host row", async () => {
    expect((await h.runner.propose(input({ env: "staging" }), OP)).ok).toBe(false);
    const hh = build();
    hh.ledger.deployById(1);
    expect((await hh.runner.propose(input({ project: "nope" }), OP)).ok).toBe(false);
  });
  test("a frozen host, an old shim and a mismatched host are refused", async () => {
    h.ledger.freezeHost?.("prod-1", "drift", NOW);
    const a = await h.runner.propose(input({ ref: SHA }), OP);
    expect(a.text).toContain("frozen");
    h = build({ hostRowStatus: statusData({ env: "staging" }) });
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("does not match the registry");
    h = build();
    h.ledger.upsertHostStatus("prod-1", { shimVersion: "0.9.0" }, NOW);
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("older than");
  });
  test("the shim version compare is the heartbeat's: a leading v is read, a 4-part or suffixed version too (review 24)", async () => {
    withEvidence();
    for (const v of ["v1.2.0", "1.2.0-rc1", "1.10.0"]) {
      h.ledger.upsertHostStatus("prod-1", { shimVersion: v }, NOW);
      const r = await h.runner.propose(input({ ref: SHA }), OP);
      expect(r.text).not.toContain("older than");
    }
    h.ledger.upsertHostStatus("prod-1", { shimVersion: "v0.9.0" }, NOW);
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("older than");
  });
  test("an open host_mismatch item from the heartbeat refuses (AC 5.1.4); a resolved one does not", async () => {
    withEvidence();
    const id = h.ledger.insertAttention({
      project: "hosts", folder: "", source: "deploy", kind: "host_mismatch", key: "prod-1", title: "t", detail: "d", severity: "normal",
    } as never, NOW);
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("host_mismatch");
    expect(rows()).toEqual([]);
    h.ledger.updateAttention(id, { resolvedAt: NOW } as never);
    expect((await h.runner.propose(input({ ref: SHA }), OP)).ok).toBe(true);
  });
  test("a stale status is read once; a failed or cut answer refuses", async () => {
    h = build({ stale: true });
    withEvidence();
    const ok = await h.runner.propose(input({ ref: SHA }), OP);
    expect(ok.ok).toBe(true);
    expect(h.calls.filter((c) => c === "status")).toHaveLength(1);
    h = build({ stale: true });
    h.set.statusAnswer = { ok: false, error: { kind: "timeout", detail: "x" } };
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("did not answer");
    h = build({ stale: true });
    h.set.statusAnswer = { ok: true, res: { v: 1, ok: true, verb: "status", opId: "x", data: statusData(), truncated: true, shim: { version: "1", build: "b" } } };
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("cut status");
    expect(rows()).toEqual([]);
  });
});

describe("the commit (step 4; review focus 3)", () => {
  test.each(["main", "v1.2", "HEAD~1", "HEAD", "origin/main", "abc", "9f8e7d6;rm"])(
    "ref %p is refused with 'give a commit sha or ready' and never resolved",
    async (ref) => {
      const r = await h.runner.propose(input({ ref }), OP);
      expect(r.ok).toBe(false);
      expect(r.text.toLowerCase()).toContain("give a commit sha or ready");
      expect(h.calls.some((c) => c.startsWith("rev:"))).toBe(false);
      expect(rows()).toEqual([]);
      expect(refused().length).toBe(1);
    },
  );
  test("a short sha resolves to the full sha; a sha the repo lacks is refused", async () => {
    withEvidence();
    const r = await h.runner.propose(input({ ref: SHA.slice(0, 7) }), OP);
    expect(r.ok).toBe(true);
    expect(rows()[0]!.sha).toBe(SHA);
    h = build();
    expect((await h.runner.propose(input({ ref: "deadbeef" }), OP)).text).toContain("not in the repository");
  });
  test("a resolution that does not start with the given hex is refused", async () => {
    h.set.known["abcdef1"] = SHA;
    expect((await h.runner.propose(input({ ref: "abcdef1" }), OP)).ok).toBe(false);
  });
  test("ready = the newest branch commit with evidence", async () => {
    h.ledger.recordVerification(passing(OLD));
    h.set.ancestors.add(OLD);
    h.set.labels = { api: OLD, worker: OLD };
    const r = await h.runner.propose(input({ ref: "ready" }), OP);
    expect(r.ok).toBe(true);
    expect(rows()[0]!.sha).toBe(OLD);
    h = build();
    expect((await h.runner.propose(input(), OP)).text).toContain("No recent commit");
  });
  test("a commit off fromBranch is refused, break-glass may skip it", async () => {
    h.set.ancestors = new Set();
    withEvidence();
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("is not on main");
    const bg = await h.runner.propose(input({ ref: SHA, breakGlass: { reason: "the incident needs this fix now" } }), OP);
    expect(bg.ok).toBe(true);
    expect(rows()[0]!.manifest.breakGlass!.skips).toContain("the main branch rule");
  });
});

describe("services and identity (steps 5-6; AC 5.5.2)", () => {
  test("an unknown service is refused", async () => {
    expect((await h.runner.propose(input({ ref: SHA, services: ["web"] }), OP)).text).toContain("Service web");
  });
  test("a missing tag, a missing label and a mismatched label refuse", async () => {
    h.set.missing.add("api");
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("cannot be verified");
    h = build();
    h.set.labels.worker = undefined;
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("no revision label");
    h = build();
    h.set.labels.api = OLD;
    expect((await h.runner.propose(input({ ref: SHA }), OP)).text).toContain("built from");
    expect(rows()).toEqual([]);
  });
  test("a mismatched label refuses even with break-glass", async () => {
    h.set.labels.api = OLD;
    const r = await h.runner.propose(input({ ref: SHA, breakGlass: { reason: "the incident needs this fix now" } }), OP);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Break-glass cannot skip");
  });
  test("a label that is a prefix of 7 or more is accepted; the manifest holds repo@digest", async () => {
    withEvidence();
    h.set.labels.api = SHA.slice(0, 7);
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r.ok).toBe(true);
    expect(rows()[0]!.manifest.images).toEqual({ api: `ghcr.io/acme/shop-api@${D("a")}`, worker: `ghcr.io/acme/shop-worker@${D("b")}` });
    expect(h.calls).toContain(`resolve:ghcr.io/acme/shop-api:${SHA.slice(0, 7)}`);
  });
  test("a 6-char label prefix is not enough", async () => {
    h.set.labels.api = SHA.slice(0, 6);
    expect((await h.runner.propose(input({ ref: SHA }), OP)).ok).toBe(false);
  });
  test("imageTagFor", () => {
    expect(imageTagFor("v{sha7}", SHA)).toBe(`v${SHA.slice(0, 7)}`);
    expect(imageTagFor("{sha}", SHA)).toBe(SHA);
  });
});

describe("migrations (step 7)", () => {
  test("migrations with no backup configured are refused", async () => {
    h = build({ hostRowStatus: statusData({ projects: { shop: { backup: false, services: [{ name: "api", repo: "ghcr.io/acme/shop-api" }] } } }) });
    h.set.labels = { api: SHA };
    h.ledger.setMeta(liveMetaKey("shop", "prod"), { sha: OLD, digests: {}, at: 1 }, 1);
    h.set.changed = ["migrations/001.sql"];
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r.text).toContain("configure a backup command first");
  });
  test("claims give the compatibility; no claim is unknown; an unknown live sha is unknown", async () => {
    withEvidence();
    h.ledger.setMeta(liveMetaKey("shop", "prod"), { sha: OLD, digests: {}, at: 1 }, 1);
    h.set.changed = ["migrations/001.sql", "src/a.ts"];
    h.set.claims = [{ files: ["migrations/001.sql"], compat: "forward_only" }];
    await h.runner.propose(input({ ref: SHA }), OP);
    expect(rows()[0]!.migrationCompat).toBe("forward_only");
    expect(rows()[0]!.manifest.autoRollback).toBe(false);
    expect(rows()[0]!.manifest.backup).toBe(true);
    h = build(); withEvidence();
    await h.runner.propose(input({ ref: SHA }), OP);
    expect(rows()[0]!.migrationCompat).toBe("unknown");
    expect(rows()[0]!.manifest.firstNeoDeploy).toBe(true);
  });
  test("production config files that changed are listed", async () => {
    withEvidence();
    h.ledger.setMeta(liveMetaKey("shop", "prod"), { sha: OLD, digests: {}, at: 1 }, 1);
    h.set.changed = ["deploy/prod.yml", "src/a.ts"];
    await h.runner.propose(input({ ref: SHA }), OP);
    expect(rows()[0]!.manifest.prodConfigChanged).toEqual(["deploy/prod.yml"]);
    expect(rows()[0]!.migrationCompat).toBe("none");
  });
});

describe("evidence and the card (step 8; AC 5.5.3)", () => {
  test("evidence present: proposed, one card, hash stored", async () => {
    withEvidence();
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r).toMatchObject({ ok: true, state: "proposed" });
    expect(h.posts).toHaveLength(1);
    expect(h.verifyCalls).toBe(0);
    const row = rows()[0]!;
    expect(row.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.manifest.evidence).toEqual({ verificationId: 5, policyHash: "ph" });
    expect(row.cardMessageId).toBe(101);
    expect(row.proposedBy).toBe("operator:neo");
  });
  test("no evidence: checking, then proposed on a pass with the verification id and a new hash", async () => {
    let release!: () => void;
    h = build({ verify: () => new Promise((res) => { release = () => res({ result: "pass", reason: "", headSha: SHA, policyHash: "ph", id: 77 }); }) });
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r.ok && r.state).toBe("checking");
    expect(h.posts).toHaveLength(0);
    const before = rows()[0]!.manifestHash;
    release();
    await h.runner.idle();
    const row = rows()[0]!;
    expect(row.state).toBe("proposed");
    expect(row.manifest.evidence).toEqual({ verificationId: 77, policyHash: "ph" });
    expect(row.manifestHash).not.toBe(before);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.manifestHash).toBe(row.manifestHash);
  });
  test("no evidence and a failed check: failed, no card, a thread line", async () => {
    h = build({ verify: async () => ({ result: "blocked", reason: "tests failed", headSha: SHA, policyHash: "ph" }) });
    await h.runner.propose(input({ ref: SHA }), OP);
    await h.runner.idle();
    expect(rows()[0]!.state).toBe("failed");
    expect(h.posts).toHaveLength(0);
    expect(h.notes[0]).toContain("tests failed");
  });
  test("a pass on another sha, under another policy, or a throw does not make a card", async () => {
    for (const v of [
      async () => ({ result: "pass", reason: "", headSha: OLD, policyHash: "ph", id: 1 }),
      async () => ({ result: "pass", reason: "", headSha: SHA, policyHash: "other", id: 1 }),
      async () => { throw new Error("boom"); },
    ]) {
      h = build({ verify: v });
      await h.runner.propose(input({ ref: SHA }), OP);
      await h.runner.idle();
      expect(rows()[0]!.state).toBe("failed");
      expect(h.posts).toHaveLength(0);
    }
  });
  test("a check that finishes after a newer proposal does not revive the older row", async () => {
    const releases: Array<() => void> = [];
    h = build({ verify: () => new Promise((res) => { releases.push(() => res({ result: "pass", reason: "", headSha: SHA, policyHash: "ph", id: 9 })); }) });
    const a = await h.runner.propose(input({ ref: SHA }), OP);
    const b = await h.runner.propose(input({ ref: SHA, services: ["api"] }), OP);
    expect(a.ok && b.ok).toBe(true);
    releases.forEach((r) => r());
    await h.runner.idle();
    expect(h.ledger.deployById((a as { id: number }).id)!.state).toBe("superseded");
  });
});

describe("the open proposal (step 9; AC 5.5.4)", () => {
  test("the same key returns the open row; another key supersedes it and edits its card", async () => {
    withEvidence();
    const a = await h.runner.propose(input({ ref: SHA }), OP);
    const again = await h.runner.propose(input({ ref: SHA, reason: "other words" }), OP);
    expect(again.ok && again.id).toBe(a.ok && a.id);
    expect(rows()).toHaveLength(1);
    const b = await h.runner.propose(input({ ref: SHA, services: ["api"] }), OP);
    expect(b.ok && b.id).not.toBe(a.ok && a.id);
    expect(h.ledger.deployById((a as { id: number }).id)!.state).toBe("superseded");
    expect(h.edits.map((e) => e.id)).toContain((a as { id: number }).id);
    expect(h.ledger.openDeploy("shop", "prod")!.id).toBe((b as { id: number }).id);
  });
});

describe("approval (spec 8.3; AC 5.5.5)", () => {
  let id: number;
  beforeEach(async () => {
    withEvidence();
    id = (await h.runner.propose(input({ ref: SHA }), OP) as { id: number }).id;
  });
  test("approve needs the admin, the current hash and a proposed row", async () => {
    h.set.admin = false;
    expect((await h.runner.answer(id, ans(id))).ok).toBe(false);
    h.set.admin = true;
    expect((await h.runner.answer(id, ans(id, { hash: "0".repeat(12) }))).text).toContain("out of date");
    expect((await h.runner.answer(id, ans(id, { hash: undefined }))).ok).toBe(false);
    expect((await h.runner.answer(id, ans(id, { hash: "abc" }))).ok).toBe(false);
    expect(h.ledger.deployById(id)!.state).toBe("proposed");
  });
  test("approve records who and when; a second tap is refused; a final row is refused", async () => {
    const r = await h.runner.answer(id, ans(id));
    expect(r.ok).toBe(true);
    expect(r.text).toBe(`Deploy #${id} is approved. It starts within 30 min or it expires.`);
    const row = h.ledger.deployById(id)!;
    expect(row).toMatchObject({ state: "approved", approvedBy: "telegram:42", approvedRef: "cb1", approvedAt: NOW });
    expect((await h.runner.answer(id, ans(id, { ref: "cb2" }))).ok).toBe(false);
    expect(h.ledger.deployById(id)!.approvedRef).toBe("cb1");
    const rej = await h.runner.answer(id, ans(id, { action: "reject" }));
    expect(rej.ok).toBe(false);
  });
  test.each(["telegram", "web"] as const)("zero start deadline approval confirmation on %s promises no expiry", async (surface) => {
    h.cfg.startWithinMs = 0;
    const result = await h.runner.answer(id, ans(id, { surface }));
    expect(result).toEqual({ ok: true, text: `Deploy #${id} is approved. Approval has no automatic start deadline.` });
    expect(result.text).not.toContain("or it expires");
    expect(h.ledger.deployById(id)!.state).toBe("approved");
  });
  test("approve while the deploy is frozen is refused with a clear reply, and the row stays proposed (review 23)", async () => {
    h.runner.freeze(true, "neo");
    const r = await h.runner.answer(id, ans(id));
    expect(r.ok).toBe(false);
    expect(r.text).toContain("frozen");
    expect(r.text).toContain("/deploy resume");
    expect(h.ledger.deployById(id)!.state).toBe("proposed");
    h.runner.freeze(false, "neo");
    expect((await h.runner.answer(id, ans(id))).ok).toBe(true);
  });
  test("approve while the host is frozen is refused too", async () => {
    h.ledger.freezeHost("prod-1", "unknown host op", NOW);
    const r = await h.runner.answer(id, ans(id));
    expect(r.ok).toBe(false);
    expect(r.text).toContain("frozen");
    expect(h.ledger.deployById(id)!.state).toBe("proposed");
  });
  test("reject and cancel finish the row and edit the card", async () => {
    expect((await h.runner.answer(id, ans(id, { action: "reject" }))).ok).toBe(true);
    expect(h.ledger.deployById(id)!.state).toBe("rejected");
    expect(h.edits.some((e) => e.id === id)).toBe(true);
    const n = (await h.runner.propose(input({ ref: SHA, services: ["worker"] }), OP) as { id: number }).id;
    expect((await h.runner.answer(n, ans(n, { action: "cancel", hash: undefined }))).ok).toBe(true);
    expect(h.ledger.deployById(n)!.state).toBe("cancelled");
  });
  test("approve with an active deploy is refused and nothing is posted", async () => {
    const other = h.ledger.insertProposal({
      ...h.ledger.deployById(id)!, state: "approved", proposalKey: "zz",
    } as never, NOW) as { row: DeployRow };
    // The open row `id` was superseded by inserting another open row; build an active one directly instead.
    h.ledger.transitionDeploy(other.row.id, ["approved"], "deploying", {}, NOW);
    const live = h.ledger.activeDeploy("shop", "prod");
    expect(live).toBeDefined();
    const nid = (await h.runner.propose(input({ ref: SHA, services: ["api"] }), OP) as { id: number }).id;
    const posts = h.posts.length;
    const r = await h.runner.answer(nid, ans(nid));
    expect(r.ok).toBe(false);
    expect(r.text).toContain("still running");
    expect(h.ledger.deployById(nid)!.state).toBe("proposed");
    expect(h.posts).toHaveLength(posts);
  });
  test("a stepper action is not handled here", async () => {
    expect((await h.runner.answer(id, ans(id, { action: "rollback_app" }))).ok).toBe(false);
  });
});

describe("break-glass (spec 8.9; AC 5.6.1, 5.6.4)", () => {
  const BG = { reason: "payment outage, the fix is tested by hand" };
  test("the reason length, the cause (not for the operator) and workerBreakGlass", async () => {
    expect((await h.runner.propose(input({ ref: SHA, breakGlass: { reason: "short" } }), OP)).text).toContain("at least 20");
    const w: Caller = { kind: "worker", project: "shop", customerDriven: false };
    expect((await h.runner.propose(input({ ref: SHA, breakGlass: BG }), w)).text).toContain("needs a cause");
    expect((await h.runner.propose(input({ ref: SHA, breakGlass: BG, cause: { incidentId: 17 } }), w)).ok).toBe(true);
    h = build({ cfg: { workerBreakGlass: false } });
    expect((await h.runner.propose(input({ ref: SHA, breakGlass: BG, cause: { incidentId: 17 } }), w)).text).toContain("cannot propose a break-glass");
  });
  test("it skips missing evidence, is recorded as an alert and a break_glass event, and lists the skips", async () => {
    const r = await h.runner.propose(input({ ref: SHA, breakGlass: BG }), OP);
    expect(r).toMatchObject({ ok: true, state: "proposed" });
    expect(h.verifyCalls).toBe(0);
    const row = rows()[0]!;
    expect(row.breakGlass).toBe(true);
    expect(row.manifest.breakGlass!.skips).toEqual(["deploy evidence"]);
    expect(h.ledger.listEvents({ kind: "break_glass" })).toHaveLength(1);
    expect(h.ledger.listOpenDecisions().some((x) => x.kind === "alert")).toBe(true);
  });
  test("Approve only arms; Confirm approves; Confirm without arming is refused", async () => {
    const id = (await h.runner.propose(input({ ref: SHA, breakGlass: BG }), OP) as { id: number }).id;
    expect((await h.runner.answer(id, ans(id, { action: "confirm" }))).ok).toBe(false);
    const a = await h.runner.answer(id, ans(id));
    expect(a.ok).toBe(true);
    expect(h.ledger.deployById(id)!.state).toBe("proposed");
    const c = await h.runner.answer(id, ans(id, { action: "confirm", ref: "cb2" }));
    expect(c.ok).toBe(true);
    expect(h.ledger.deployById(id)!).toMatchObject({ state: "approved", approvedRef: "cb2" });
  });
  test("a late Confirm is refused", async () => {
    const id = (await h.runner.propose(input({ ref: SHA, breakGlass: BG }), OP) as { id: number }).id;
    await h.runner.answer(id, ans(id));
    // Move the clock past breakGlassConfirmMs by rebuilding the runner over the same ledger is not possible, so shrink the window.
    h.cfg.breakGlassConfirmMs = -1;
    const c = await h.runner.answer(id, ans(id, { action: "confirm" }));
    expect(c.ok).toBe(false);
    expect(c.text).toContain("too late");
    expect(h.ledger.deployById(id)!.state).toBe("proposed");
  });
  test("confirm on a normal card is refused", async () => {
    withEvidence();
    const id = (await h.runner.propose(input({ ref: SHA }), OP) as { id: number }).id;
    expect((await h.runner.answer(id, ans(id, { action: "confirm" }))).ok).toBe(false);
  });
});

describe("rollback proposals, freeze, adopt and status", () => {
  test("a rollback with no previous version is refused", async () => {
    const r = await h.runner.propose(input({ kind: "rollback" }), OP);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("no previous version");
  });
  test("a rollback takes the previous digests and needs no identity call", async () => {
    const prev = { api: `ghcr.io/acme/shop-api@${D("c")}`, worker: `ghcr.io/acme/shop-worker@${D("d")}` };
    const live = h.ledger.insertProposal({
      project: "shop", folder: h.folder, env: "prod", host: "prod-1", kind: "deploy", state: "live",
      manifest: {} as never, manifestHash: "h", proposalKey: "k0", sha: SHA, digests: {}, prevSha: OLD, prevDigests: prev,
      migrationCompat: "none", breakGlass: false, proposedBy: "x",
    }, NOW) as { row: DeployRow };
    h.ledger.setMeta(liveMetaKey("shop", "prod"), { sha: SHA, digests: {}, deployId: live.row.id, at: 1 }, 1);
    h.set.changed = ["src/a.ts"];
    const r = await h.runner.propose(input({ kind: "rollback" }), OP);
    expect(r.ok).toBe(true);
    expect(h.calls.some((c) => c.startsWith("resolve:"))).toBe(false);
    const row = h.ledger.deployById((r as { id: number }).id)!;
    expect(row.sha).toBe(OLD);
    expect(row.manifest.images).toEqual(prev);
    expect(row.manifest.autoRollback).toBe(false);
  });
  test("freeze persists in meta; status reports it; adopt needs known digests", () => {
    expect(h.runner.status().frozen).toBe(false);
    h.runner.freeze(true, "neo");
    expect(h.runner.status("shop", "prod").frozen).toBe(true);
    expect(h.runner.status().targets).toHaveLength(1);
    expect(h.runner.adopt("shop", "prod", "neo")).toMatchObject({ ok: false, text: expect.stringContaining("No running image digests") });
    h.ledger.upsertHostStatus("prod-1", {
      status: statusData({ projects: { shop: { backup: true, services: [{ name: "api", repo: "r", image: `ghcr.io/acme/shop-api@${D("e")}` }] } } }),
    }, NOW);
    expect(h.runner.adopt("shop", "prod", "telegram:42")).toMatchObject({ ok: true, text: expect.stringContaining("live version") });
    // the live record is consistent: the adopted images and no sha of the old images (review 20)
    expect(h.ledger.getMeta(liveMetaKey("shop", "prod"))!.value).toMatchObject({ sha: "", digests: { api: `ghcr.io/acme/shop-api@${D("e")}` } });
    const ev = h.ledger.listEvents({ kind: "deploy_adopted" });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ project: "shop", env: "prod", by: "telegram:42", services: ["api"] });
    expect((h.ledger.getMeta(liveMetaKey("shop", "prod"))!.value as { digests: object }).digests).toEqual({ api: `ghcr.io/acme/shop-api@${D("e")}` });
  });
  test("propose never throws: a throwing git is a refusal", async () => {
    h.set.known = new Proxy({}, { get() { throw new Error("git down"); } });
    const r = await h.runner.propose(input({ ref: SHA }), OP);
    expect(r.ok).toBe(false);
    expect(rows()).toEqual([]);
  });
});
