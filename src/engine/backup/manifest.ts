// The scheduler and restore drill read the same versioned snapshot metadata.
import { createHash } from "node:crypto";
import { z } from "zod";
import { parseSnapshotName } from "./rotate";

export const checkedFile = z.object({
  name: z.string(), file: z.string(), counts: z.record(z.string(), z.int().nonnegative()),
});

const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const snapshotManifest = checkedFile.extend({
  version: z.literal(1), source: z.string().min(1), userVersion: z.int(),
  at: z.int().nonnegative(), createdAt: z.string(), compressed: z.boolean(),
  bytes: z.int().positive(), rawBytes: z.int().positive(), ms: z.int().nonnegative(),
  integrity: z.literal("ok"), sha256: digest, schema: digest.optional(),
}).refine(m => {
  // File names have second precision. The manifest retains milliseconds.
  const parsed = parseSnapshotName(m.file);
  return parsed?.name === m.name && parsed.compressed === m.compressed &&
    parsed.at === m.at - (m.at % 1000) &&
    Number.isFinite(new Date(m.at).getTime()) && new Date(m.at).toISOString() === m.createdAt;
});

export type Manifest = z.infer<typeof snapshotManifest>;

const binding = z.object({
  name: z.string(), file: z.string(), source: z.string().min(1), at: z.int().positive(),
  sha256: digest, schema: digest, data: digest, rawBytes: z.int().positive(),
});

export const snapshotBindingSchema = binding;
export const restoreBindingSchema = binding.extend({
  checkedAt: z.int().positive(), restoredSha256: digest, integrity: z.literal("ok"),
});
export type SnapshotBinding = z.infer<typeof snapshotBindingSchema>;
export type RestoreBinding = z.infer<typeof restoreBindingSchema>;

export function snapshotBinding(m: Manifest): SnapshotBinding | undefined {
  if (!m.schema) return;
  const counts = Object.entries(m.counts).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
  const data = createHash("sha256").update(JSON.stringify([m.schema, m.userVersion, counts])).digest("hex");
  return { name: m.name, file: m.file, source: m.source, at: m.at, sha256: m.sha256, schema: m.schema, data, rawBytes: m.rawBytes };
}
