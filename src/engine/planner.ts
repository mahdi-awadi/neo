// Private operator Planner. Separate from the ledger, worker context and public projections.
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { plannerCommand, type LegacyPlannerCommand, type PlannerCommand } from "./planner-command";
import { openPlannerRecords, PLANNER_ACTIVE_LIMIT, plannerFacts, type PlannerOptions } from "./planner-records";
import type { PlannerContext, PlannerFacts, PlannerItem, PlannerView } from "./planner-types";
import { openSqlite } from "./sqlite";
import { workspaceInput } from "./workspace-input";

export { plannerCommand };
export type { PlannerView };
export type Planner = ReturnType<typeof openPlanner>;

function requirePrivateFile(path: string, create = false) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0), 0o600);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) {
      throw new Error("Planner requires a private database owned by the daemon user.");
    }
  } finally { closeSync(fd); }
}

const defaultContext = (): PlannerContext => ({ now: Date.now(), scopes: [] });

export function openPlanner(path: string, options: PlannerOptions = {}) {
  // SQLite derives WAL permissions from the main file. Check existing sidecars before attaching.
  if (path !== ":memory:") {
    for (const suffix of ["-wal", "-shm", "-journal"]) requirePrivateFile(path + suffix);
    requirePrivateFile(path, true);
  }
  const db = openSqlite(path, { busyTimeoutMs: options.busyTimeoutMs });
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS planner(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT NOT NULL, kind TEXT NOT NULL,
        cents INTEGER, currency TEXT, completed INTEGER
      );
      CREATE INDEX IF NOT EXISTS planner_active ON planner(due,id) WHERE completed IS NULL
    `);
    const records = openPlannerRecords(db, options);
    const applyLegacy = db.transaction((op: LegacyPlannerCommand, now: number) => {
      if (op.action === "complete") {
        return db.run("UPDATE planner SET completed=? WHERE id=? AND completed IS NULL", [now, op.id]).changes === 1;
      }
      const cents = op.kind === "reminder" ? null : op.amount;
      const currency = op.kind === "reminder" ? null : op.currency;
      const prior = db.query<PlannerItem & { completed: number | null }, [string]>("SELECT * FROM planner WHERE id=?").get(op.id);
      if (prior) return prior.completed === null && prior.kind === op.kind && prior.title === op.title &&
        prior.due === op.due && prior.cents === cents && prior.currency === currency;
      if (records.activeCount() >= PLANNER_ACTIVE_LIMIT) return false;
      db.run("INSERT INTO planner(id,title,due,kind,cents,currency) VALUES(?,?,?,?,?,?)",
        [op.id, op.title, op.due, op.kind, cents, currency]);
      return true;
    });

    const list = db.transaction((context: PlannerContext): PlannerView => {
      const items = db.query<PlannerItem, []>("SELECT id,title,due,kind,cents,currency FROM planner WHERE completed IS NULL ORDER BY due,id").all();
      const totals: PlannerView["totals"] = {};
      for (const row of items) {
        if (row.kind === "reminder" || !row.currency || row.cents === null) continue;
        const bucket = totals[row.currency] ??= { payable: 0, receivable: 0 };
        bucket[row.kind] += row.cents;
      }
      return { items, totals, ...records.read(context) };
    });

    return {
      close: () => db.close(),
      apply: (command: PlannerCommand, context = defaultContext()) => command.action === "add" || command.action === "complete"
        ? applyLegacy.immediate(command, context.now) : records.apply(command, context),
      list: (context = defaultContext()) => list(context),
      facts: (context = defaultContext()): PlannerFacts => plannerFacts(records.read(context)),
      tick: records.tick,
      hasDueFollowups: records.hasDueFollowups,
      deliverNotices: records.deliverNotices,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export const PLANNER_PRIVATE_HEADERS = {
  "cache-control": "private, no-store", "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff",
};

export async function plannerRequest(req: Request, planner: Planner, authorized: () => boolean, options: {
  context?: () => PlannerContext;
  dashboard?: (facts: PlannerFacts) => unknown;
  https?: boolean;
} = {}) {
  const send = (status: number, body: object = {}) => Response.json(body, { status, headers: PLANNER_PRIVATE_HEADERS });
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const current = new URL(req.url);
  if (options.https) current.protocol = "https:";
  if ((site && site !== "same-origin" && site !== "none") || (origin && origin !== current.origin)) return send(403);
  try {
    if (req.method !== "GET" && req.method !== "POST") return send(405);
    if (!authorized()) return send(403);
    const command = req.method === "POST" ? plannerCommand.safeParse(await workspaceInput(req)) : undefined;
    if (command && !command.success) return send(400);
    if (!authorized()) return send(403);
    const context = options.context?.() ?? defaultContext();
    if (!authorized()) return send(403);
    if (command && !planner.apply(command.data, context)) return send(409);
    const view = planner.list(context);
    try {
      if (options.dashboard) view.dashboard = options.dashboard(plannerFacts(view));
    } catch { /* The private Planner remains usable if optional dashboard evidence is unavailable. */ }
    if (!authorized()) return send(403);
    return send(200, view);
  } catch (error) { return send(error === 413 ? 413 : 503); }
}
