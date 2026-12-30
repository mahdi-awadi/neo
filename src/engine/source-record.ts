// N29. An opt-in local fact about one property of a versioned package schema. Only the
// installed manifest and approved schema bytes enter this boundary. No URL is opened
// here. Prose, examples and instructions never enter the ledger or the worker brief.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Ledger } from "./ledger";

const stamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const version = z.string().max(96).regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/);
const propertyType = z.enum(["string", "integer", "number", "boolean", "array", "object", "null"]);
const identity = z.object({
  project: z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  packageName: z.string().max(214).regex(/^(?:@[\w-]+\/)?[\w-][\w.-]*$/),
  field: z.string().max(128).regex(/^[a-zA-Z_][\w-]*$/),
  url: z.string().max(512).regex(/^repo:\/(?:[\w@-][\w.-]*\/)*[\w-][\w.-]*$/),
});
const receipt = identity.extend({
  version, retrievedAt: stamp, expiresAt: stamp, evidenceHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const stored = z.strictObject({ record: receipt, type: propertyType, conflict: z.boolean(), pinned: z.boolean().optional() });
type SourceRecord = z.infer<typeof receipt>;
export type SchemaFact =
  | { status: "known"; type: z.infer<typeof propertyType>; record: SourceRecord }
  | { status: "unknown"; reason: "missing" | "expired" | "version" | "conflict" | "invalid"; record?: SourceRecord };

type Query = z.infer<typeof identity> & {
  manifest: string; now: number; maxAgeMs: number;
  /** The official schema supplied by a trusted local adapter. Checked before cache use. */
  localSchema?: string;
};
interface SourceDeps {
  ledger: Pick<Ledger, "getMeta" | "setMeta">;
  /** Check an explicitly changed local document even within its freshness window. */
  refresh?: boolean;
  /** Independent, approved digest for schemas that omit package identity. */
  pin?: { version: string; sha256: string };
  /** Optional, caller-approved read of the pinned repository resource. Absent by default. */
  readApproved?: (url: string, installedVersion: string) => string | undefined;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function json(s: string) {
  try { return s.length <= 1_048_576 ? JSON.parse(s) : undefined; }
  catch { return undefined; }
}

export function resolveSchemaFact(q: Query, d: SourceDeps): SchemaFact {
  const scope = identity.safeParse(q);
  const installed = z.object({ name: z.string(), version }).safeParse(json(q.manifest));
  if (!scope.success || !installed.success || installed.data.name !== q.packageName
    || !stamp.safeParse(q.now).success || !stamp.safeParse(q.now + q.maxAgeMs).success || !(q.maxAgeMs > 0)) {
    return { status: "unknown", reason: "invalid" };
  }
  const current = installed.data.version;
  const key = "source:schema:" + hash(JSON.stringify(scope.data));
  const parsed = stored.safeParse(d.ledger.getMeta(key)?.value);
  const prior = parsed.success && Object.entries(scope.data).every(([k, v]) => parsed.data.record[k as keyof typeof scope.data] === v)
    ? parsed.data : undefined;
  const record = prior?.record;
  const wrongPin = d.pin ? d.pin.version !== current || d.pin.sha256 !== record?.evidenceHash : prior?.pinned;
  const reason = !record ? "missing" : prior?.conflict || wrongPin ? "conflict" : record.version !== current ? "version"
    : q.now < record.retrievedAt || q.now >= Math.min(record.expiresAt, record.retrievedAt + q.maxAgeMs) ? "expired" : undefined;
  let raw = q.localSchema;
  if (raw === undefined) {
    if (!reason && prior && !d.refresh) return { status: "known", type: prior.type, record: prior.record };
    try { raw = d.readApproved?.(q.url, current); }
    catch { /* The previous receipt remains useful as dated provenance only. */ }
    if (raw === undefined) return { status: "unknown", reason: reason ?? "missing", ...(record && { record }) };
  }
  const page = json(raw);
  const type = propertyType.safeParse(page?.properties?.[q.field]?.type);
  const evidenceHash = hash(raw);
  const matches = d.pin ? d.pin.version === current && d.pin.sha256 === evidenceHash
    && (page?.name === undefined || page.name === q.packageName) && (page?.version === undefined || page.version === current)
    : page?.name === q.packageName && page.version === current;
  if (!type.success || !matches
    || (prior && prior.record.version === current && prior.type !== type.data)) {
    if (prior && !prior.conflict) d.ledger.setMeta(key, { ...prior, conflict: true }, q.now);
    return { status: "unknown", reason: "conflict", ...(record && { record }) };
  }
  if (!reason && record?.evidenceHash === evidenceHash) return { status: "known", type: type.data, record };
  const next = { ...scope.data, version: current, retrievedAt: q.now, expiresAt: q.now + q.maxAgeMs, evidenceHash };
  d.ledger.setMeta(key, { record: next, type: type.data, conflict: false, pinned: !!d.pin }, q.now);
  return { status: "known", type: type.data, record: next };
}

/** Print the narrow fact and dated provenance, never the source document or a stale value. */
export function schemaFactLine(project: string, fact: SchemaFact): string[] {
  const r = fact.record;
  if (!r || r.project !== project) return [];
  const value = fact.status === "known" ? fact.type : `unknown (${fact.reason})`;
  return [`- ${r.packageName}@${r.version} ${r.field} = ${value} (${r.url}, ${new Date(r.retrievedAt).toISOString()}, sha256 ${r.evidenceHash})`];
}
