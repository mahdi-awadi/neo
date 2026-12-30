// Read-only local export after /native take. No loadConfig(), .env, chat or SDK access.
import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { LEDGER_PATH } from "../src/engine/ledger";
import { requireCheckout } from "../src/engine/native-handoff";
import { nativeLeases, type NativeBrief } from "../src/engine/native-lock";

export function readNativeBrief(dbPath: string, folder: string, now: number): NativeBrief {
  const db = new Database(dbPath, { readonly: true });
  try {
    const root = realpathSync(folder);
    const leases = nativeLeases({ getMeta: key => {
      const row = db.query("SELECT value, updated_at FROM meta WHERE key = ?").get(key) as { value: string; updated_at: number } | null;
      return row ? { value: JSON.parse(row.value), updatedAt: row.updated_at } : undefined;
    } });
    const l = leases.find(item => item.folder === root);
    if (!l || l.inspected || requireCheckout(l, now) !== l.brief.revision) throw Error("No current handoff for this checkout");
    const { project, provider, revision, scope, task, failingChecks, nextStep, expiresAt } = l.brief;
    return { project, provider, revision, scope, task, failingChecks, nextStep, expiresAt };
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error();
    const file = resolve(import.meta.dir, "..", LEDGER_PATH);
    console.log(JSON.stringify(readNativeBrief(file, process.argv[2]!, Date.now()), null, 2));
  } catch {
    console.error("No current handoff. Use /native take in Neo, then bun --no-env-file tools/native-handoff.ts <clean project root>.");
    process.exitCode = 1;
  }
}
