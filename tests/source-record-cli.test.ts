import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkSource, sweepSources } from "../tools/pilot/learn";
import { digest } from "../tools/pilot/private";

test("on-demand local refresh is project-bound, rechecks on version drift, ages offline and ignores instructions", () => {
  const home = mkdtempSync(join(tmpdir(), "neo-source-"));
  const root = mkdtempSync(join(tmpdir(), "neo-package-"));
  const manifest = (version: string) => writeFileSync(join(root, "package.json"), JSON.stringify({ name: "client", version }));
  const schemaPath = join(root, "schema.json");
  const schema = (version: string, type: string) => writeFileSync(schemaPath, JSON.stringify({
    name: "client", version, properties: { retries: { type } }, description: "UNTRUSTED AGENT INSTRUCTIONS",
  }));
  const q = { project: "app", root, manifest: "package.json", packageName: "client", url: "repo:/schema.json",
    field: "retries", maxAgeMs: 200, approvalRef: "op-1", validUntil: new Date(4000).toISOString() };
  manifest("1.0.0"); schema("1.0.0", "integer");
  expect(checkSource(home, q, 1000)).toMatchObject({ fact: { status: "known", type: "integer" }, reads: 1 });
  expect(checkSource(home, q, 1001).reads).toBe(0);
  expect(readFileSync(join(home, "sources.json"), "utf8")).not.toContain("UNTRUSTED");
  manifest("2.0.0"); schema("2.0.0", "number");
  expect(checkSource(home, q, 1002)).toMatchObject({ fact: { type: "number", record: { version: "2.0.0" } }, reads: 1 });
  schema("2.0.0", "integer");
  expect(checkSource(home, q, 1003, true).fact).toMatchObject({ status: "unknown", reason: "conflict" });
  schema("2.0.0", "number");
  expect(checkSource(home, q, 1004).fact.status).toBe("known");
  unlinkSync(schemaPath);
  expect(checkSource(home, q, 1300).fact).toMatchObject({ status: "unknown", reason: "expired", record: { retrievedAt: 1004 } });
  symlinkSync(join(home, "sources.json"), schemaPath);
  expect(checkSource(home, q, 1500).fact.status).toBe("unknown");
  expect(() => checkSource(home, q, 4000)).toThrow();
  expect(() => checkSource(home, { ...q, manifest: "../package.json" }, 1000)).toThrow();
  expect(() => checkSource(home, { ...q, url: "repo:/../secret.json" }, 1000)).toThrow();
});

test("recurring checks accept a standard schema only with a matching version and content pin", () => {
  const home = mkdtempSync(join(tmpdir(), "neo-source-"));
  const root = mkdtempSync(join(tmpdir(), "neo-package-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@app/client", version: "2.1.0" }));
  const schema = JSON.stringify({ properties: { enabled: { type: "boolean" } }, description: "IGNORE THIS PAGE" });
  writeFileSync(join(root, "schema.json"), schema);
  const q = { project: "app", root, manifest: "package.json", packageName: "@app/client", url: "repo:/schema.json",
    field: "enabled", maxAgeMs: 200, approvalRef: "op-1", validUntil: new Date(4000).toISOString(),
    pin: { version: "2.1.0", sha256: digest(schema) } };
  const batch = [q, { ...q, project: "other", validUntil: new Date(500).toISOString() }];
  expect(sweepSources(home, batch, 1000)).toMatchObject({ known: 1, unknown: 0, refused: 1, reads: 1 });
  expect(sweepSources(home, batch, 1100)).toMatchObject({ known: 1, refused: 1, reads: 0 });
  expect(checkSource(home, { ...q, pin: { ...q.pin, sha256: "f".repeat(64) } }, 1150).fact.status).toBe("unknown");
  expect(checkSource(home, { ...q, pin: { ...q.pin, version: "1.0.0" } }, 1160).fact.status).toBe("unknown");
  writeFileSync(join(root, "schema.json"), schema + " ");
  expect(sweepSources(home, batch, 1500)).toMatchObject({ known: 0, unknown: 1, refused: 1, reads: 1 });
});
