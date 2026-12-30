/** Only the current protected snapshot/restore pair for every configured store can satisfy readiness. */
import { z } from "zod";
import { restoreBindingSchema, snapshotBindingSchema } from "./backup/manifest";
import { parseSnapshotName } from "./backup/rotate";
import { exactArtifact, exactStrings, freshOperations, opsArtifact, opsTime, type ArtifactSubject } from "./operations-inputs";

export const opsStore = z.strictObject({ name: z.string().regex(/^[a-z0-9][a-z0-9_]*$/), source: z.string().startsWith("/") });
const restoreReceipt = z.strictObject({
  subject: opsArtifact, snapshots: z.array(snapshotBindingSchema.strict()).max(64), drills: z.array(restoreBindingSchema.strict()).max(64),
  failures: z.array(z.strictObject({ name: opsStore.shape.name, at: opsTime })).max(64),
});

interface RestoreInput {
  subject: ArtifactSubject;
  stores: Array<z.infer<typeof opsStore>>;
  now: number;
  maxAgeMs: number;
}

export function restoreReadiness(config: RestoreInput, raw: unknown) {
  const unknown = { state: "unknown" as const, stores: [] };
  const receipt = restoreReceipt.safeParse(raw).data;
  if (!receipt || !exactArtifact(receipt.subject, config.subject)) return unknown;
  const names = config.stores.map(store => store.name);
  if (!names.length || !exactStrings(names, receipt.snapshots.map(s => s.name)) ||
      !exactStrings(names, receipt.drills.map(s => s.name)) ||
      receipt.failures.some(f => !names.includes(f.name) || f.at > config.now)) return unknown;
  const stores = [];
  for (const [index, store] of config.stores.entries()) {
    const snapshot = receipt.snapshots.find(s => s.name === store.name)!;
    const drill = receipt.drills.find(d => d.name === store.name)!;
    const file = parseSnapshotName(snapshot.file);
    if (!file || file.name !== store.name || file.at !== snapshot.at - snapshot.at % 1000 ||
        snapshot.source !== store.source || Object.entries(snapshot).some(([field, value]) => drill[field as keyof typeof snapshot] !== value) ||
        (!file.compressed && drill.restoredSha256 !== snapshot.sha256) ||
        drill.checkedAt < snapshot.at || !freshOperations(snapshot.at, config.now, config.maxAgeMs) ||
        !freshOperations(drill.checkedAt, config.now, config.maxAgeMs) ||
        receipt.failures.some(f => f.name === store.name && f.at >= snapshot.at)) return unknown;
    stores.push({ store: index + 1, captureAt: snapshot.at, checkedAt: drill.checkedAt, snapshot: snapshot.sha256, schema: snapshot.schema,
      data: snapshot.data, restored: drill.restoredSha256 });
  }
  return { state: "ready" as const, stores };
}
