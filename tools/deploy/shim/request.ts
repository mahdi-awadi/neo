/** Request-mode helpers: the answer envelope, exit codes, and a safe op id for an answer to a refused command. */
import { OP_ID_RE, SHIM_RELEASE, VERBS, type ErrorCode, type ShimResponse, type Verb } from "../../../src/engine/deploy-protocol";

/** Set by `bun build --define` in tools/deploy/build-shim.ts; an unbuilt run (tests, `bun run`) reports the fallbacks. */
declare const NEO_SHIM_VERSION: string | undefined;
declare const NEO_SHIM_BUILD: string | undefined;
export const SHIM_VERSION: string = typeof NEO_SHIM_VERSION === "string" ? NEO_SHIM_VERSION : SHIM_RELEASE;
export const SHIM_BUILD: string = typeof NEO_SHIM_BUILD === "string" ? NEO_SHIM_BUILD : "dev";
/** Used when a refused command carried no usable op id: it still matches OP_ID_RE, and never matches a real one. */
export const NO_OP_ID = "unknown-op";

export type Outcome = { ok: true; data?: unknown } | { ok: false; code: ErrorCode; message: string };

export function buildResponse(verb: Verb, opId: string, o: Outcome): ShimResponse {
  const shim = { version: SHIM_VERSION, build: SHIM_BUILD };
  return o.ok
    ? { v: 1, ok: true, verb, opId, ...(o.data === undefined ? {} : { data: o.data }), shim }
    : { v: 1, ok: false, verb, opId, error: { code: o.code, message: o.message }, shim };
}

/** sysexits-style: 0 ok, 64 bad request, 78 config, 70 internal, 1 any other refusal. */
export function exitFor(o: Outcome): number {
  if (o.ok) return 0;
  return o.code === "bad_request" ? 64 : o.code === "config" ? 78 : o.code === "internal" ? 70 : 1;
}

/** Best effort for the envelope of a refused command: a real verb and op id only if they are well formed. */
export function salvage(original: unknown): { verb: Verb; opId: string } {
  const fallback = { verb: "version" as Verb, opId: NO_OP_ID };
  if (typeof original !== "string" || original.length > 32_768) return fallback;
  const [, verb, payload] = original.split(" ");
  const v = (VERBS as readonly string[]).includes(verb ?? "") ? (verb as Verb) : fallback.verb;
  try {
    const j = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as { opId?: unknown };
    if (typeof j.opId === "string" && OP_ID_RE.test(j.opId)) return { verb: v, opId: j.opId };
  } catch { /* no usable op id */ }
  return { verb: v, opId: fallback.opId };
}
