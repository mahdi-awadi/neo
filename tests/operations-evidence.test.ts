import { expect, test } from "bun:test";
import { reviewArtifact, type ScanInput } from "../src/engine/operations-security";
import { restoreReadiness } from "../src/engine/operations-backup";
import { operationsDigest, type ArtifactSubject } from "../src/engine/operations-inputs";

const sha = "a".repeat(40);
const digest = "b".repeat(64);
const now = 1_800_000_000_000;
const image = "registry.invalid/parcel@sha256:" + digest;
const subject: ArtifactSubject = {
  project: "parcel", checkout: digest, environment: "dev", host: "fixture",
  sha, tree: "c".repeat(40), manifest: digest, images: { app: image },
};

function scanFixture() {
  const raw = {
    semgrep: { results: [], errors: [] },
    gitleaks: [],
    osv: { results: [{ source: { path: "bun.lock" }, packages: [{ package: { name: "parcel-kit", version: "1.0.0", ecosystem: "npm" }, groups: [] }] }] },
    trivy: { ArtifactType: "container_image", Metadata: { RepoDigests: [image] }, Results: [{ Target: "package-lock.json", Class: "lang-pkgs", Type: "npm" }] },
  };
  const expected: ScanInput["expected"] = (["semgrep", "gitleaks", "osv", "trivy"] as const).map(tool => ({
    tool, ...(tool === "trivy" && { service: "app" }), executable: "sha256:" + digest, coverage: ["fixture"],
  }));
  const files = Object.fromEntries(Object.entries(raw).map(([tool, data]) => [tool + ".json", JSON.stringify(data)]));
  const scans = expected.map(pin => ({ ...pin, file: pin.tool + ".json", digest: operationsDigest(files[pin.tool + ".json"]!),
    completedAt: now - 100, dbAt: now - 200, complete: true, skipped: [] }));
  const baseline = JSON.stringify({ fingerprints: [], incomplete: [] });
  const receipt = { subject, scans, baseline: { file: "baseline.json", digest: operationsDigest(baseline) } };
  const cfg: ScanInput = { subject, expected, baselineDigest: receipt.baseline.digest, now, maxAgeMs: 1_000, maxDbAgeMs: 1_000,
    read: file => file === "baseline.json" ? baseline : files[file] };
  return { cfg, receipt, raw, files };
}

test("independent security receipts bind a complete scan of the exact source and every image", () => {
  const { cfg, receipt } = scanFixture();
  expect(reviewArtifact(cfg, receipt).state).toBe("clear");
  expect(reviewArtifact(cfg, { ...receipt, subject: { ...subject, tree: sha } }).state).toBe("unknown");
  expect(reviewArtifact(cfg, { ...receipt, scans: receipt.scans.slice(1) }).state).toBe("unknown");
  expect(reviewArtifact(cfg, { ...receipt, scans: receipt.scans.map(scan => ({ ...scan, coverage: [] })) }).state).toBe("unknown");
  expect(reviewArtifact({ ...cfg, baselineDigest: digest }, receipt).state).toBe("unknown");
  expect(reviewArtifact({ ...cfg, maxDbAgeMs: 150 }, receipt).state).toBe("unknown");
});

test("scanner byte substitution and malformed dependency rows fail closed and findings withhold raw material", () => {
  const { cfg, receipt, files } = scanFixture();
  const raw = [{ RuleID: "test-secret", File: "config.txt", Secret: "PRIVATE_CANARY_VALUE" }];
  files["gitleaks.json"] = JSON.stringify(raw);
  expect(reviewArtifact(cfg, receipt).state).toBe("unknown");
  receipt.scans.find(scan => scan.tool === "gitleaks")!.digest = operationsDigest(files["gitleaks.json"]!);
  const review = reviewArtifact(cfg, receipt);
  expect(review.state).toBe("blocked");
  expect(review.findings.map(f => [f.tool, f.severity, f.subject])).toEqual([["gitleaks", "critical", subject.tree]]);
  expect(JSON.stringify(review)).not.toContain("PRIVATE_CANARY_VALUE");
  files["osv.json"] = JSON.stringify({ results: [{ source: { path: "bun.lock" }, packages: [{}] }] });
  receipt.scans.find(scan => scan.tool === "osv")!.digest = operationsDigest(files["osv.json"]!);
  expect(reviewArtifact(cfg, receipt).state).toBe("unknown");
});

test("restore requires the newest independent receipt for every configured store", () => {
  const store = { name: "app", source: "/data/app.db" };
  const current = { ...store, file: "app-20270115T075959Z.db", at: now - 1_000, sha256: digest, schema: digest, data: digest, rawBytes: 1024 };
  const result = { ...current, checkedAt: now - 100, restoredSha256: digest, integrity: "ok" };
  const receipt = { subject, snapshots: [current], drills: [result], failures: [] as Array<{ name: string; at: number }> };
  const config = { subject, stores: [store], now, maxAgeMs: 5_000 };
  expect(restoreReadiness(config, receipt).state).toBe("ready");
  expect(restoreReadiness({ ...config, stores: [...config.stores, { name: "other", source: "/data/other.db" }] }, receipt).state).toBe("unknown");
  expect(restoreReadiness(config, { ...receipt, drills: [{ ...result, sha256: operationsDigest("other") }] }).state).toBe("unknown");
  expect(restoreReadiness(config, { ...receipt, drills: [{ ...result, at: result.at - 1_000 }] }).state).toBe("unknown");
  expect(restoreReadiness(config, { ...receipt, failures: [{ name: "app", at: now - 50 }] }).state).toBe("unknown");
});

test("dependency findings block readiness independently of a security scan and its baseline", () => {
  const { cfg, receipt, raw, files } = scanFixture();
  const report = raw.osv.results[0]!.packages[0]!;
  files["osv.json"] = JSON.stringify({ results: [{ ...raw.osv.results[0], packages: [
    { ...report, groups: [{ ids: ["TEST-DEPENDENCY"], max_severity: "9.8" }] },
  ] }] });
  receipt.scans.find(scan => scan.tool === "osv")!.digest = operationsDigest(files["osv.json"]!);
  const review = reviewArtifact(cfg, receipt);
  expect(review.state).toBe("blocked");
  expect(review.findings.map(f => [f.tool, f.severity])).toEqual([["osv", "critical"]]);
  const baseline = JSON.stringify({ fingerprints: [review.findings[0]!.fingerprint], incomplete: [] });
  const base = { file: "baseline.json", digest: operationsDigest(baseline) };
  const again = reviewArtifact({ ...cfg, baselineDigest: base.digest,
    read: file => file === base.file ? baseline : files[file] }, { ...receipt, baseline: base });
  expect(again.state).toBe("blocked");
  expect(again.findings[0]?.baseline).toBe(true);
});

test("conflicting duplicate scanner rows preserve the higher severity", () => {
  const { cfg, receipt, files } = scanFixture();
  const match = { check_id: "duplicate-rule", path: "src/app.ts", start: { line: 1, col: 1 } };
  files["semgrep.json"] = JSON.stringify({ errors: [], results: [
    { ...match, extra: { severity: "ERROR" } }, { ...match, extra: { severity: "INFO" } },
  ] });
  receipt.scans.find(scan => scan.tool === "semgrep")!.digest = operationsDigest(files["semgrep.json"]!);
  expect(reviewArtifact(cfg, receipt).findings.map(f => f.severity)).toEqual(["high"]);
});
