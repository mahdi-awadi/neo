import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { operationsDigest, type ArtifactSubject } from "../src/engine/operations-inputs";
import { candidateTree, migrationReadiness } from "../src/engine/operations-migration";

test("migration review compares the protected inventory to the exact base and candidate diff", () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
  function git(...args: string[]) {
    const run = Bun.spawnSync(["git", "-C", folder, ...args]);
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  }
  try {
    git("init", "--template=");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(folder, "README"), "fixture");
    git("add", ".");
    git("commit", "-m", "Seed fixture");
    const previous = git("rev-parse", "HEAD");
    const file = "migrations/001.sql";
    mkdirSync(join(folder, "migrations"));
    writeFileSync(join(folder, file), "ALTER TABLE parcel ADD COLUMN label TEXT;");
    git("add", ".");
    git("commit", "-m", "Add migration");
    const sha = git("rev-parse", "HEAD");
    const tree = candidateTree(folder, sha)!;
    const digest = "f".repeat(64);
    const now = 1_800_000_000_000;
    const subject: ArtifactSubject = { project: "parcel", checkout: digest, environment: "dev", host: "fixture", sha,
      tree, manifest: digest, images: { app: "fixture.invalid/app@sha256:" + digest } };
    const globs = ["migrations/**"];
    const input = {
      subject, folder, previous, globs, listed: [file], declared: "backward" as const, now, maxAgeMs: 1_000,
    };
    const receipt = { subject, base: previous, globs: operationsDigest(JSON.stringify(globs)), checkedAt: now,
      files: [file], claims: [{ files: [file], compat: "backward" }] };
    expect(migrationReadiness(input, receipt)).toEqual({ compatibility: "backward", rollback: "image-compatible" });
    expect(migrationReadiness({ ...input, declared: "forward_only" }, { ...receipt, claims: [{ files: [file], compat: "forward_only" }] }))
      .toEqual({ compatibility: "forward_only", rollback: "forward-fix-or-approved-restore" });
    expect(migrationReadiness(input, { ...receipt, files: [] }).compatibility).toBe("unknown");
    expect(migrationReadiness(input, { ...receipt, claims: [] }).compatibility).toBe("unknown");
    expect(migrationReadiness(input, { ...receipt, base: sha }).compatibility).toBe("unknown");
    expect(migrationReadiness({ ...input, globs: ["migrations/["] }, receipt).compatibility).toBe("unknown");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
