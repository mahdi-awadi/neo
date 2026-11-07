import { describe, expect, test } from "bun:test";
import { canonicalJson, manifestHash, proposalKey } from "../src/engine/deploy-manifest";
import type { DeployManifest } from "../src/engine/deploy-types";

const base = (): DeployManifest => ({
  v: 1, kind: "deploy", project: "p", env: "prod", host: "h1",
  services: ["api", "web"], images: { api: `r/api@sha256:${"a".repeat(64)}`, web: `r/web@sha256:${"b".repeat(64)}` },
  sha: "c".repeat(40), prevSha: "d".repeat(40), fromBranch: "main",
  migrations: ["db/001.sql"], compat: "backward", backup: true, autoRollback: true,
  evidence: { verificationId: 7, policyHash: "ph" },
  verify: { windows: 2, windowMs: 1000, sampleMs: 100 },
  prodConfigChanged: [], firstNeoDeploy: false, reason: "why",
});

describe("canonicalJson", () => {
  test("ignores key order, keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: 2 } })).toBe(canonicalJson({ a: { c: 2, d: 1 }, b: 1 }));
    expect(canonicalJson({ a: 1, b: 2 })).toBe('{"a":1,"b":2}');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
  test("undefined fields are dropped like JSON", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  test("fails closed on cycles and non-finite numbers", () => {
    const c: Record<string, unknown> = {}; c.self = c;
    expect(() => canonicalJson(c)).toThrow();
    expect(() => canonicalJson({ n: NaN })).toThrow();
    expect(() => canonicalJson({ n: 1n })).toThrow();
  });
  test("a shared (non-cyclic) reference is fine", () => {
    const s = { x: 1 };
    expect(canonicalJson({ a: s, b: s })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
});

describe("manifestHash", () => {
  test("stable, 64 hex, key order independent", () => {
    const m = base();
    const reordered = Object.fromEntries(Object.entries(m).reverse()) as unknown as DeployManifest;
    expect(manifestHash(m)).toMatch(/^[0-9a-f]{64}$/);
    expect(manifestHash(reordered)).toBe(manifestHash(m));
  });
  test("changing any single field changes the hash", () => {
    const h = manifestHash(base());
    const changes: Array<(m: DeployManifest) => void> = [
      (m) => { m.kind = "rollback"; }, (m) => { m.project = "q"; }, (m) => { m.env = "staging" as never; },
      (m) => { m.host = "h2"; }, (m) => { m.services = ["api"]; }, (m) => { m.images.api = `r/api@sha256:${"e".repeat(64)}`; },
      (m) => { m.sha = "f".repeat(40); }, (m) => { m.prevSha = "1".repeat(40); }, (m) => { m.fromBranch = "dev"; },
      (m) => { m.migrations = []; }, (m) => { m.compat = "forward_only"; }, (m) => { m.backup = false; },
      (m) => { m.autoRollback = false; }, (m) => { m.evidence = { verificationId: 8, policyHash: "ph" }; },
      (m) => { m.evidence = { pending: "revision_check" }; }, (m) => { m.verify.windows = 3; },
      (m) => { m.verify.windowMs = 2; }, (m) => { m.verify.sampleMs = 3; }, (m) => { m.prodConfigChanged = ["x"]; },
      (m) => { m.firstNeoDeploy = true; }, (m) => { m.breakGlass = { reason: "r", skips: [] }; },
      (m) => { m.reason = "other"; }, (m) => { m.cause = { todoId: 1 }; },
    ];
    for (const c of changes) { const m = base(); c(m); expect(manifestHash(m)).not.toBe(h); }
  });
});

describe("proposalKey", () => {
  test("ignores reason and other fields; service order", () => {
    const a = base(); const b = { ...base(), reason: "different", services: ["web", "api"], host: "zz" };
    expect(proposalKey(a)).toBe(proposalKey(b));
  });
  test("kind, sha, services and break-glass matter", () => {
    const k = proposalKey(base());
    expect(proposalKey({ ...base(), kind: "rollback" })).not.toBe(k);
    expect(proposalKey({ ...base(), sha: "9".repeat(40) })).not.toBe(k);
    expect(proposalKey({ ...base(), services: ["api"] })).not.toBe(k);
    expect(proposalKey({ ...base(), breakGlass: { reason: "r", skips: [] } })).not.toBe(k);
  });
});
