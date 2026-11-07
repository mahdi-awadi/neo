/**
 * Deploy manifest helpers (W5 T8, spec §3.7, ADR-0096). Pure: no I/O.
 * `manifestHash` is what the deploy card's buttons carry; any single changed field changes it.
 */
import { createHash } from "node:crypto";
import type { DeployManifest } from "./deploy-types";

/** Canonical JSON: object keys sorted (by code unit), no spaces, array order kept. Throws on a cycle or bigint (fail closed). */
export function canonicalJson(x: unknown): string {
  return walk(x, new Set());
}

function walk(x: unknown, seen: Set<object>): string {
  if (x === null) return "null";
  if (typeof x === "number") {
    if (!Number.isFinite(x)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(x);
  }
  if (typeof x === "string" || typeof x === "boolean") return JSON.stringify(x);
  if (typeof x !== "object") throw new Error(`canonicalJson: unsupported ${typeof x}`);
  if (seen.has(x)) throw new Error("canonicalJson: cycle");
  seen.add(x);
  let out: string;
  if (Array.isArray(x)) {
    out = `[${x.map((v) => (v === undefined || typeof v === "function" ? "null" : walk(v, seen))).join(",")}]`;
  } else {
    const o = x as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(o).sort()) {
      const v = o[k];
      if (v === undefined || typeof v === "function") continue; // like JSON: an absent field and an undefined one hash the same
      parts.push(`${JSON.stringify(k)}:${walk(v, seen)}`);
    }
    out = `{${parts.join(",")}}`;
  }
  seen.delete(x);
  return out;
}

/** sha256 hex of the canonical JSON of the manifest. */
export function manifestHash(m: DeployManifest): string {
  return createHash("sha256").update(canonicalJson(m)).digest("hex");
}

/** The identity of a proposal: kind, sha, services (order ignored) and break-glass. `reason` and the rest are not part of it. */
export function proposalKey(m: Pick<DeployManifest, "kind" | "sha" | "services" | "breakGlass">): string {
  return canonicalJson({
    kind: m.kind,
    sha: m.sha,
    services: [...m.services].sort(),
    breakGlass: m.breakGlass !== undefined,
  });
}
