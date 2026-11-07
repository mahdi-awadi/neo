import { describe, expect, test } from "bun:test";
import { findEvidence } from "../src/engine/deploy-evidence";
import { openLedger } from "../src/engine/ledger";
import type { Verification } from "../src/engine/verdict";

const v = (over: Partial<Verification>): Verification & { folder: string; project: string } => ({
  orderId: "deploy:7", trigger: "revision", workKind: "chore", required: ["checks"], result: "pass", reason: "ok",
  evidence: [], findings: [], startedAt: 1, endedAt: 500, baseSha: "b", headSha: "s1", policyHash: "h1", envId: "e",
  folder: "/f", project: "p", ...over,
} as never);

describe("findEvidence", () => {
  const l = openLedger(":memory:");
  l.recordVerification(v({}));
  l.recordVerification(v({ headSha: "s2", result: "blocked" }));
  test("a pass at the exact sha and policy hash is found", () => {
    expect(findEvidence(l, "/f", "s1", "h1")).toEqual({ at: 500 });
  });
  test("another sha, another hash, another folder or a blocked row is not evidence", () => {
    expect(findEvidence(l, "/f", "s3", "h1")).toBeUndefined();
    expect(findEvidence(l, "/f", "s1", "h2")).toBeUndefined();
    expect(findEvidence(l, "/g", "s1", "h1")).toBeUndefined();
    expect(findEvidence(l, "/f", "s2", "h1")).toBeUndefined();
  });
  test("a missing hash or a throwing read is no evidence", () => {
    expect(findEvidence(l, "/f", "s1", "")).toBeUndefined();
    expect(findEvidence({ passingVerificationAt: () => { throw new Error("db"); } }, "/f", "s1", "h1")).toBeUndefined();
  });
});
