// A scheduled gate reads the current fire row created by preFire. No worker, network
// call or ledger write is needed to skip a busy, blocked or completed project.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { z } from "zod";
import backlog from "../../docs/superpowers/plans/neo-solo-backlog.json";

const name = "neo-solo-continue";
const tracker = z.object({
  continuation: z.enum(["active", "waiting"]).default("active"),
  states: z.record(z.string(), z.object({ status: z.string(), note: z.string().trim().min(1) })),
});

export function planState(raw: unknown) {
  const { states, continuation } = tracker.parse(raw);
  if (!backlog.tickets.length || backlog.tickets.some(t => !Object.hasOwn(states, t.id))) throw Error("Incomplete Solo tracker");
  return backlog.tickets.every(t => states[t.id]!.status === "Verified") ? "complete" : continuation;
}

export function canContinue(db: Database, folder: string): boolean {
  const route = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='worker_sdk_provider'").get();
  if (!route || !["subscription", "codex"].includes(JSON.parse(route.value))) return false;
  const fire = db.query<{ id: number; observe: number }, [string, string]>(
    "SELECT id, observe FROM loop_runs WHERE loop=? AND folder=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1"
  ).get(name, folder);
  if (!fire) return false;
  // A read-only observation cannot advance the plan. Report once until the operator enables edits.
  if (fire.observe && db.query("SELECT 1 FROM loop_runs WHERE loop=? AND observe=1 AND gate='fire' LIMIT 1").get(name)) return false;
  if (db.query("SELECT 1 FROM project_todos WHERE folder=? AND status='running' LIMIT 1").get(folder)) return false;
  // preFire records a provisional error for a successful gate while its worker runs.
  // Ignore orphan rows from earlier daemon boots. Completed errors carry a detail.
  return !db.query(`SELECT 1 FROM loop_runs WHERE folder=? AND mode='worker' AND id<>?
    AND started_at >= COALESCE((SELECT MAX(at) FROM engine_boots),0)
    AND (ended_at IS NULL OR (gate='fire' AND outcome='error' AND detail IS NULL)) LIMIT 1`).get(folder, fire.id);
}

if (import.meta.main) {
  try {
    const state = planState(JSON.parse(readFileSync("docs/superpowers/plans/neo-solo-progress.json", "utf8")));
    if (process.argv[2] === "goal") process.exitCode = state === "complete" ? 0 : 1;
    else if (process.argv[2] !== "gate") process.exitCode = 2;
    else if (state === "active") {
      const db = new Database("data/ledger.db", { readonly: true });
      try {
        if (canContinue(db, process.cwd())) console.log("Continue the outstanding Neo Solo work from the latest verified checkpoint.");
      } finally { db.close(); }
    }
  } catch {
    console.error("Unable to validate the Solo tracker or read the scheduler state.");
    process.exitCode = 2;
  }
}
