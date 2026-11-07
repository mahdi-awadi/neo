/**
 * Migration compatibility (W5 T8, spec §3.7, §8.2 step 7, §8.6). Pure: no I/O.
 * Unknown stays unknown: nothing here turns a missing fact into "backward" or "none".
 */
import type { MigrationCompat } from "./deploy-types";

export interface CompatClaim { files: string[]; compat: "backward" | "forward_only" }

/** The changed files that match any migration glob, in input order, without duplicates. An invalid glob matches nothing. */
export function migrationFiles(changed: string[], globs: string[]): string[] {
  const matchers: Bun.Glob[] = [];
  for (const g of globs) {
    try { matchers.push(new Bun.Glob(g)); } catch { /* an invalid glob matches nothing */ }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of changed) {
    if (seen.has(f)) continue;
    if (matchers.some((m) => m.match(f))) { seen.add(f); out.push(f); }
  }
  return out;
}

/**
 * No migrations -> none. Live sha unknown, or a file with no claim -> unknown (checked first, so a mix of
 * unknown and forward_only is unknown). Any forward_only claim on a file -> forward_only. Else backward.
 */
export function compatFor(i: { migrations: string[]; claims: CompatClaim[]; liveKnown: boolean }): MigrationCompat {
  if (i.migrations.length === 0) return "none";
  if (!i.liveKnown) return "unknown";
  const compatOf = new Map<string, "backward" | "forward_only">();
  for (const c of i.claims) {
    for (const f of c.files) {
      if (c.compat === "forward_only" || !compatOf.has(f)) compatOf.set(f, c.compat);
    }
  }
  let forwardOnly = false;
  for (const f of i.migrations) {
    const c = compatOf.get(f);
    if (c === undefined) return "unknown";
    if (c === "forward_only") forwardOnly = true;
  }
  return forwardOnly ? "forward_only" : "backward";
}

/** Automatic rollback is allowed only when the schema is untouched or backward compatible. */
export function autoRollbackAllowed(c: MigrationCompat): boolean {
  return c === "none" || c === "backward";
}
