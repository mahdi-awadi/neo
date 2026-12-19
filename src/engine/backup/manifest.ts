// The scheduler and restore drill read the same versioned snapshot metadata.
import { z } from "zod";
import { parseSnapshotName } from "./rotate";

export const checkedFile = z.object({
  name: z.string(), file: z.string(), counts: z.record(z.string(), z.int().nonnegative()),
});

export const snapshotManifest = checkedFile.extend({
  version: z.literal(1), source: z.string().min(1), userVersion: z.int(),
  at: z.int().nonnegative(), createdAt: z.string(), compressed: z.boolean(),
  bytes: z.int().positive(), rawBytes: z.int().positive(), ms: z.int().nonnegative(),
  integrity: z.literal("ok"), sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(m => {
  // File names have second precision. The manifest retains milliseconds.
  const parsed = parseSnapshotName(m.file);
  return parsed?.name === m.name && parsed.compressed === m.compressed &&
    parsed.at === m.at - (m.at % 1000) &&
    new Date(m.at).toISOString() === m.createdAt;
});

export type Manifest = z.infer<typeof snapshotManifest>;
