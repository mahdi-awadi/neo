/**
 * The deploy shim protocol (W5, ADR-0095; spec §3.2, §5.5). Pure and zod-only: the engine and the compiled host
 * shim bundle this one file, so both sides parse the same wire. Everything that crosses the wire is hostile input:
 * strict objects, named size limits, and every refusal fails closed.
 */
import { z } from "zod";

export const PROTOCOL = "neo-deploy/1";
export const VERBS = ["version", "status", "health", "logs", "pull", "backup", "migrate", "up", "job"] as const;
export type Verb = (typeof VERBS)[number];
export const JOB_VERBS: readonly Verb[] = ["pull", "backup", "migrate", "up"];

export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/; // project and service names
/** Not ending in ".req": the shim stores the request of op X as X.req.json, which would be the record file of op "X.req". */
/** The shim's release version: stamped by tools/deploy/build-shim.ts; `deploy.minShimVersion` starts at this version. */
export const SHIM_RELEASE = "1.0.0";

export const OP_ID_RE = /^(?!.*\.req$)[A-Za-z0-9._-]{8,80}$/;
export const IMAGE_RE = /^[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;

/** A request's decoded JSON is at most this many bytes (a protocol constant, not a tunable). */
export const MAX_REQUEST_BYTES = 16384;
/** Most services one request may name (a host runs a handful; this bounds hostile input). */
export const MAX_REQUEST_SERVICES = 64;
/** Hard protocol ceilings for the logs verb; the host config may only lower them. */
export const MAX_LOGS_LINES = 10_000;
export const MAX_LOGS_SINCE_SEC = 7 * 24 * 3600;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type ErrorCode = "bad_request" | "config" | "forbidden" | "unknown_project" | "unknown_service"
  | "repo_mismatch" | "busy" | "not_found" | "failed" | "internal";
export const ERROR_CODES: readonly ErrorCode[] = ["bad_request", "config", "forbidden", "unknown_project",
  "unknown_service", "repo_mismatch", "busy", "not_found", "failed", "internal"];

export interface ShimResponse<T = unknown> {
  v: 1; ok: boolean; verb: Verb; opId: string; data?: T;
  error?: { code: ErrorCode; message: string }; shim: { version: string; build: string }; truncated?: true;
}

const opId = z.string().regex(OP_ID_RE);
const name = z.string().regex(NAME_RE);
const image = z.string().regex(IMAGE_RE);
const names = z.array(name).max(MAX_REQUEST_SERVICES);
const nonEmptyNames = names.min(1);
const images = z.record(name, image).refine((r) => {
  const n = Object.keys(r).length;
  return n >= 1 && n <= MAX_REQUEST_SERVICES;
}, "images: 1 to MAX_REQUEST_SERVICES entries");

const base = { opId };
export const REQUEST_SCHEMAS = {
  version: z.strictObject({ ...base }),
  status: z.strictObject({ ...base, project: name.optional() }),
  health: z.strictObject({ ...base, project: name, services: names.optional() }),
  logs: z.strictObject({
    ...base, project: name, service: name,
    sinceSec: z.number().int().min(0).max(MAX_LOGS_SINCE_SEC),
    lines: z.number().int().min(1).max(MAX_LOGS_LINES),
  }),
  pull: z.strictObject({ ...base, project: name, images }),
  backup: z.strictObject({ ...base, project: name }),
  migrate: z.strictObject({ ...base, project: name, images }),
  up: z.strictObject({ ...base, project: name, images, services: nonEmptyNames }),
  job: z.strictObject({ ...base, job: opId }),
} as const satisfies Record<Verb, z.ZodType>;

export type RequestOf<V extends Verb> = z.infer<(typeof REQUEST_SCHEMAS)[V]>;
export const REQUESTS: { [V in Verb]: z.ZodType<RequestOf<V>> } = REQUEST_SCHEMAS;

const badRequest = (message: string) => ({ error: { code: "bad_request" as const, message } });
const isVerb = (s: string): s is Verb => (VERBS as readonly string[]).includes(s);

/** "neo-deploy/1 <verb> <base64url JSON>". Throws on a request that does not match its schema (a caller bug). */
export function encodeCommand<V extends Verb>(verb: V, req: RequestOf<V>): string {
  const checked = REQUESTS[verb].parse(req);
  const json = JSON.stringify(checked);
  if (Buffer.byteLength(json) > MAX_REQUEST_BYTES) throw new Error(`request over ${MAX_REQUEST_BYTES} bytes`);
  return `${PROTOCOL} ${verb} ${Buffer.from(json).toString("base64url")}`;
}

/** Parses the forced command's original text (SSH_ORIGINAL_COMMAND). Never throws; never echoes hostile text. */
export function decodeCommand(original: string, maxBytes: number):
  { verb: Verb; req: unknown } | { error: { code: "bad_request"; message: string } } {
  if (typeof original !== "string") return badRequest("command is not text");
  const maxToken = Math.ceil(maxBytes / 3) * 4;
  if (original.length > maxToken + 64) return badRequest("command too long");
  const parts = original.split(" ");
  if (parts.length !== 3) return badRequest("expected three tokens");
  const [proto, verb, payload] = parts as [string, string, string];
  if (proto !== PROTOCOL) return badRequest("wrong protocol");
  if (!isVerb(verb)) return badRequest("unknown verb");
  if (payload.length === 0 || payload.length > maxToken) return badRequest("payload size");
  if (!BASE64URL_RE.test(payload)) return badRequest("payload is not base64url");
  const bytes = Buffer.from(payload, "base64url");
  if (bytes.length > maxBytes) return badRequest("payload too large");
  if (bytes.toString("base64url") !== payload) return badRequest("payload is not canonical base64url");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return badRequest("payload is not JSON");
  }
  const parsed = REQUESTS[verb].safeParse(json);
  if (!parsed.success) return badRequest(`invalid ${verb} request`);
  return { verb, req: parsed.data };
}

const responseSchema = z.strictObject({
  v: z.literal(1),
  ok: z.boolean(),
  verb: z.enum(VERBS),
  opId,
  data: z.unknown().optional(),
  error: z.strictObject({ code: z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]), message: z.string() }).optional(),
  shim: z.strictObject({ version: z.string(), build: z.string() }),
  truncated: z.literal(true).optional(),
}).refine((r) => (r.ok ? r.error === undefined : r.error !== undefined), "ok and error disagree");

/** Parses a shim answer. An error answer from the shim is a parsed answer; only a malformed one is `ok: false`. */
export function parseResponse(stdout: string, verb: Verb, expectedOpId: string, maxChars: number):
  { ok: true; res: ShimResponse } | { ok: false; error: string } {
  if (typeof stdout !== "string") return { ok: false, error: "output is not text" };
  if (stdout.length > maxChars) return { ok: false, error: "output over the cap" };
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return { ok: false, error: "output is not JSON" };
  }
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) return { ok: false, error: "output is not a shim answer" };
  if (parsed.data.verb !== verb) return { ok: false, error: "answer is for another verb" };
  if (parsed.data.opId !== expectedOpId) return { ok: false, error: "answer is for another op id" };
  return { ok: true, res: parsed.data as ShimResponse };
}
