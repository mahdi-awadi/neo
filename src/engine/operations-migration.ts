import { z } from "zod";
import { autoRollbackAllowed, compatFor, migrationFiles } from "./deploy-compat";
import type { MigrationCompat } from "./deploy-types";
import { git } from "./git-read";
import { exactArtifact, exactStrings, freshOperations, operationsDigest, opsArtifact, opsCommit, opsHash, opsTime, type ArtifactSubject } from "./operations-inputs";

const migrationPath = z.string().min(1).max(1024).refine(file =>
  !file.startsWith("/") && !file.split("/").some(part => part === "." || part === "..") && !/[\x00-\x1f\x7f]/.test(file));
const migrationReceipt = z.strictObject({
  subject: opsArtifact, base: opsCommit, globs: opsHash, checkedAt: opsTime,
  files: z.array(migrationPath).max(512),
  claims: z.array(z.strictObject({ files: z.array(migrationPath).min(1).max(512), compat: z.enum(["backward", "forward_only"]) })).max(512),
});
const gitLimit = 1024 * 1024;

export function candidateTree(folder: string, revision: string) {
  if (!opsCommit.safeParse(revision).success) return;
  const output = git(folder, ["--no-replace-objects", "rev-parse", "--verify", revision + "^{tree}"])?.trim();
  return opsCommit.safeParse(output).data;
}

export function exactMigrationFiles(folder: string, base: string, head: string, globs: string[]) {
  if (!opsCommit.safeParse(base).success || !opsCommit.safeParse(head).success || base === head ||
      !globs.length || new Set(globs).size !== globs.length ||
      globs.some(glob => !migrationPath.safeParse(glob).success || /[\[\]{}\\]/.test(glob))) return;
  const output = git(folder, ["--no-replace-objects", "diff", "--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", base, head, "--"], undefined, gitLimit);
  if (output === undefined || !output.endsWith("\0")) return;
  const paths = output.slice(0, -1).split("\0");
  if (paths.some(path => !migrationPath.safeParse(path).success)) return;
  return migrationFiles(paths, globs);
}

export function migrationReadiness(input: {
  subject: ArtifactSubject; folder: string; previous: string; globs: string[]; listed: string[]; declared: MigrationCompat;
  now: number; maxAgeMs: number;
}, raw: unknown) {
  const unknown = { compatibility: "unknown" as const, rollback: "forward-fix-or-approved-restore" as const };
  const receipt = migrationReceipt.safeParse(raw).data;
  if (!receipt || !exactArtifact(receipt.subject, input.subject) || receipt.base !== input.previous ||
      receipt.globs !== operationsDigest(JSON.stringify(input.globs)) || !freshOperations(receipt.checkedAt, input.now, input.maxAgeMs)) return unknown;
  const files = exactMigrationFiles(input.folder, input.previous, input.subject.sha, input.globs);
  if (!files || !exactStrings(files, receipt.files) || !exactStrings(files, input.listed) ||
      !exactStrings(files, receipt.claims.flatMap(claim => claim.files))) return unknown;
  const compatibility = compatFor({ migrations: files, claims: receipt.claims, liveKnown: true });
  if (compatibility !== input.declared) return unknown;
  return { compatibility, rollback: autoRollbackAllowed(compatibility) ? "image-compatible" as const : "forward-fix-or-approved-restore" as const };
}
