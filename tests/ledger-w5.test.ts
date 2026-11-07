import { test, expect } from "bun:test";
import { openLedger, type Ledger, type NewDeploy, type DeployRow } from "../src/engine/ledger";
import type { MachineRow } from "../src/engine/deploy-machine";
import type { DeployManifest } from "../src/engine/deploy-types";

const mem = (): Ledger => openLedger(":memory:");

const manifest = (over: Partial<DeployManifest> = {}): DeployManifest => ({
  v: 1, kind: "deploy", project: "p", env: "prod", host: "h1", services: ["web"], images: { web: "r/web@sha256:" + "a".repeat(64) },
  sha: "s1", migrations: [], compat: "none", backup: false, autoRollback: true, evidence: { pending: "revision_check" },
  verify: { windows: 2, windowMs: 1000, sampleMs: 100 }, prodConfigChanged: [], firstNeoDeploy: false, reason: "r", ...over,
});
const nd = (over: Partial<NewDeploy> = {}): NewDeploy => ({
  project: "p", folder: "/f", env: "prod", host: "h1", kind: "deploy", breakGlass: false, manifest: manifest(), manifestHash: "mh1", proposalKey: "k1",
  sha: "s1", digests: { web: "sha256:" + "a".repeat(64) }, migrationCompat: "none", proposedBy: "operator", ...over,
});

// ---- deploys ----
test("insertProposal inserts, then returns existing for the same key", () => {
  const led = mem();
  const a = led.insertProposal(nd(), 10);
  if (!("row" in a)) throw new Error("expected row");
  expect(a.row.state).toBe("checking");
  expect(a.row.createdAt).toBe(10);
  expect(a.supersededIds).toEqual([]);
  const b = led.insertProposal(nd(), 20);
  expect("existing" in b && b.existing.id).toBe(a.row.id);
  expect(led.deploysFor("p", "prod", 10)).toHaveLength(1);
});

test("insertProposal supersedes the open row for another key", () => {
  const led = mem();
  const a = led.insertProposal(nd(), 10) as { row: DeployRow };
  const b = led.insertProposal(nd({ proposalKey: "k2", sha: "s2" }), 20);
  if (!("row" in b)) throw new Error("expected row");
  expect(b.supersededIds).toEqual([a.row.id]);
  expect(led.deployById(a.row.id)?.state).toBe("superseded");
  expect(led.openDeploy("p", "prod")?.id).toBe(b.row.id);
});

test("a thrown insert leaves the old row open (one transaction)", () => {
  const led = mem();
  const a = led.insertProposal(nd(), 10) as { row: DeployRow };
  const bad = nd({ proposalKey: "k2", digests: { x: 1n as unknown as string } });
  expect(() => led.insertProposal(bad, 20)).toThrow();
  expect(led.deployById(a.row.id)?.state).toBe("checking");
});

test("open rows are per project and env", () => {
  const led = mem();
  led.insertProposal(nd(), 1);
  const o = led.insertProposal(nd({ env: "dev", host: "h0" }), 2);
  expect("row" in o && o.supersededIds).toEqual([]);
});

test("transitionDeploy is a compare-and-set", () => {
  const led = mem();
  const id = (led.insertProposal(nd(), 1) as { row: DeployRow }).row.id;
  expect(led.transitionDeploy(id, ["checking"], "proposed", {}, 2)).toBe(true);
  expect(led.transitionDeploy(id, ["checking"], "proposed", {}, 3)).toBe(false); // concurrent move
  const r = led.deployById(id)!;
  expect(r.state).toBe("proposed");
  expect(r.updatedAt).toBe(2);
  expect(led.transitionDeploy(999, ["checking"], "proposed", {}, 3)).toBe(false);
  expect(led.transitionDeploy(id, [], "approved", {}, 3)).toBe(false);
});

test("transitionDeploy applies the patch, skips undefined and keeps JSON columns", () => {
  const led = mem();
  const id = (led.insertProposal(nd(), 1) as { row: DeployRow }).row.id;
  led.transitionDeploy(id, ["checking"], "proposed", {}, 2);
  expect(led.transitionDeploy(id, ["proposed"], "approved", {
    approvedBy: "op", approvedAt: 5, ops: ["d1.pull.0"], baseline: { a: 1 }, step: undefined, breakGlass: true, hostJob: "j",
  }, 5)).toBe(true);
  const r = led.deployById(id)!;
  expect(r).toMatchObject({ approvedBy: "op", approvedAt: 5, ops: ["d1.pull.0"], baseline: { a: 1 }, breakGlass: true, hostJob: "j" });
  expect(r.step).toBeUndefined();
  expect(r.manifest.sha).toBe("s1");
  expect(r.digests.web).toContain("sha256:");
});

test("a transition into a held target returns false instead of throwing", () => {
  const led = mem();
  const a = (led.insertProposal(nd(), 1) as { row: DeployRow }).row.id;
  led.transitionDeploy(a, ["checking"], "proposed", {}, 2);
  led.transitionDeploy(a, ["proposed"], "approved", {}, 3);
  const b = (led.insertProposal(nd({ proposalKey: "k2" }), 4) as { row: DeployRow }).row.id;
  led.transitionDeploy(b, ["checking"], "proposed", {}, 5);
  expect(led.transitionDeploy(b, ["proposed"], "approved", {}, 6)).toBe(false);
  expect(led.deployById(b)?.state).toBe("proposed");
});

test("patchDeploy needs the state to match and keeps it", () => {
  const led = mem();
  const id = (led.insertProposal(nd(), 1) as { row: DeployRow }).row.id;
  expect(led.patchDeploy(id, "proposed", { outcome: "x" }, 2)).toBe(false);
  expect(led.patchDeploy(id, "checking", { outcome: "x", attempt: 2 }, 3)).toBe(true);
  expect(led.deployById(id)).toMatchObject({ state: "checking", outcome: "x", attempt: 2, updatedAt: 3 });
});

test("activeDeploy, deploysInStates, deploysFor and metrics", () => {
  const led = mem();
  const a = (led.insertProposal(nd(), 1) as { row: DeployRow }).row.id;
  expect(led.activeDeploy("p", "prod")).toBeUndefined();
  led.transitionDeploy(a, ["checking"], "proposed", {}, 2);
  led.transitionDeploy(a, ["proposed"], "approved", {}, 3);
  expect(led.activeDeploy("p", "prod")?.id).toBe(a);
  expect(led.openDeploy("p", "prod")).toBeUndefined();
  expect(led.deploysInStates(["approved"]).map((r) => r.id)).toEqual([a]);
  expect(led.deploysInStates([])).toEqual([]);
  const b = (led.insertProposal(nd({ proposalKey: "k2" }), 9) as { row: DeployRow }).row.id;
  expect(led.deploysFor("p", "prod", 10).map((r) => r.id)).toEqual([b, a]);
  expect(led.deploysFor("p", "prod", 1).map((r) => r.id)).toEqual([b]);
  expect(led.deployMetrics(5).map((r) => r.id)).toEqual([b]);
  expect(led.deployMetrics(0).map((r) => r.id)).toEqual([a, b]);
});

test("DeployRow satisfies MachineRow", () => {
  const led = mem();
  const r = (led.insertProposal(nd(), 1) as { row: DeployRow }).row;
  const m: MachineRow = r;
  expect(m.manifest.kind).toBe("deploy");
});

// ---- hosts ----
test("hosts: first check, status, failures, freeze, ack", () => {
  const led = mem();
  expect(led.hostRow("h1")).toBeUndefined();
  led.ensureHostRow("h1", "prod", 1);
  led.ensureHostRow("h1", "dev", 2); // does not overwrite
  expect(led.hostRow("h1")).toMatchObject({ name: "h1", env: "prod", fails: 0, frozen: false, updatedAt: 1 });
  expect(led.recordHostFailure("h1", "timeout", 3)).toBe(1);
  expect(led.recordHostFailure("h1", "timeout", 4)).toBe(2);
  expect(led.hostRow("h1")).toMatchObject({ reachable: false, lastError: "timeout", lastErrorAt: 4, fails: 2 });
  led.upsertHostStatus("h1", { shimVersion: "1.0", protocol: 1, diskFreeMb: 500, status: { p: { web: "up" } } }, 5);
  expect(led.hostRow("h1")).toMatchObject({
    reachable: true, fails: 0, lastOkAt: 5, shimVersion: "1.0", protocol: 1, diskFreeMb: 500, status: { p: { web: "up" } },
  });
  led.freezeHost("h1", "unknown op", 6);
  expect(led.hostRow("h1")).toMatchObject({ frozen: true, frozenReason: "unknown op", frozenAt: 6 });
  led.ackHost("h1", "op", 7);
  expect(led.hostRow("h1")).toMatchObject({ frozen: false, ackedBy: "op", ackedAt: 7 });
  expect(led.hostRows().map((h) => h.name)).toEqual(["h1"]);
  expect(led.recordHostFailure("nope", "x", 8)).toBe(0);
});

// ---- rules ----
test("ensureBuiltinRules twice keeps an effect changed in between", () => {
  const led = mem();
  const rows = [{ ruleKey: "b1", matcher: { kind: "program", name: "docker" }, effect: "ask" as const, note: "n" }];
  led.ensureBuiltinRules(rows, 1);
  expect(led.setRuleEffect("b1", "deny", "op", 2)).toBe(true);
  led.ensureBuiltinRules(rows, 3);
  expect(led.policyRows()).toHaveLength(1);
  expect(led.policyRows()[0]).toMatchObject({ ruleKey: "b1", origin: "builtin", effect: "deny", updatedBy: "op", matcher: { kind: "program", name: "docker" } });
  expect(led.setRuleEffect("zzz", "off", "op", 4)).toBe(false);
});

test("operator rules: add gets op-<n>, remove only removes operator rules", () => {
  const led = mem();
  led.ensureBuiltinRules([{ ruleKey: "b1", matcher: {}, effect: "ask" }], 1);
  const k1 = led.addOperatorRule({ matcher: { kind: "tool", name: "x" }, effect: "deny", project: "p", createdBy: "op" }, 2);
  const k2 = led.addOperatorRule({ matcher: { kind: "tool", name: "y" }, effect: "ask", createdBy: "op" }, 3);
  expect(k1).toMatch(/^op-\d+$/);
  expect(k2).not.toBe(k1);
  expect(led.removeOperatorRule("b1")).toBe(false);
  expect(led.removeOperatorRule(k1)).toBe(true);
  expect(led.removeOperatorRule(k1)).toBe(false);
  expect(led.policyRows().map((r) => r.ruleKey)).toEqual(["b1", k2]);
});

// ---- W1 / W2 ----
test("passingVerificationAt returns the newest passing end time for the exact sha and policy", () => {
  const led = mem();
  const v = (result: string, headSha: string, policyHash: string | undefined, endedAt: number) =>
    led.recordVerification({
      orderId: "o", folder: "/f", project: "p", trigger: "t", workKind: "code", required: [], headSha, policyHash, envId: "e",
      result, reason: "", evidence: [], findings: [], startedAt: 1, endedAt,
    } as never);
  v("pass", "s1", "h", 10);
  v("pass", "s1", "h", 30);
  v("fail", "s1", "h", 40);
  v("pass", "s2", "h", 50);
  v("pass", "s1", "other", 60);
  expect(led.passingVerificationAt("/f", "s1", "h")).toBe(30);
  expect(led.passingVerificationAt("/f", "s3", "h")).toBeUndefined();
  expect(led.passingVerificationAt("/g", "s1", "h")).toBeUndefined();
});

test("deployHistory by env: that env plus env-less rows; no env is today's query", () => {
  const led = mem();
  led.recordDeploySeen("p", "/f", undefined, "a", 1);
  led.recordDeploySeen("p", "/f", "a", "b", 2, "main", { env: "dev" });
  led.recordDeploySeen("p", "/f", "b", "c", 3, undefined, { env: "prod", by: "neo", deployId: 7, digests: { web: "sha256:x" } });
  led.recordDeploySeen("p", "/f", "c", "d", 4, undefined, { env: "dev", by: "probe" });
  expect(led.deployHistory("p", 5, "prod").map((h) => h.to)).toEqual(["c", "a"]);
  expect(led.deployHistory("p", 5).map((h) => h.to)).toEqual(["d", "c", "b", "a"]);
  expect(led.deployHistory("p", 5)[0]).toEqual({ from: "c", to: "d", at: 4 });
  const ev = led.eventsInWindow({ kinds: ["deploy_seen"], project: "p", since: 3, until: 4, limit: 5 })[0];
  expect(ev?.data).toMatchObject({ env: "prod", by: "neo", deployId: 7, digests: { web: "sha256:x" } });
});

test("recordDeploySeen without extra writes the old payload", () => {
  const led = mem();
  led.recordDeploySeen("p", "/f", undefined, "a", 1, "main");
  const ev = led.eventsInWindow({ kinds: ["deploy_seen"], since: 0, until: 9, limit: 5 })[0];
  expect(ev?.data).toEqual({ project: "p", to: "a", branch: "main" });
});
