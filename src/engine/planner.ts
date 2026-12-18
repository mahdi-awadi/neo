// Operator-only manual records. No provider, payment, notification or worker integration.
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { z } from "zod";
import { openSqlite } from "./sqlite";
import { workspaceInput } from "./workspace-input";

const entry = { action:z.literal("add"), id:z.uuid(), title:z.string().trim().min(1).max(120),
  due:z.iso.date() };
const amount = z.string().regex(/^(0|[1-9][0-9]{0,7})([.][0-9]{1,2})?$/)
  .transform(raw => {
    const [whole, fraction = ""] = raw.split(".");
    return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  }).refine(cents => cents > 0);
export const plannerCommand = z.union([
  z.strictObject({...entry, kind:z.literal("reminder")}),
  z.strictObject({...entry, kind:z.enum(["payable","receivable"]), amount, currency:z.enum(["USD","EUR","GBP"])}),
  z.strictObject({ action:z.literal("complete"), id:z.uuid() }),
]);
type Command = z.infer<typeof plannerCommand>;
type Item = { id:string; title:string; due:string; kind:"reminder"|"payable"|"receivable"; cents:number|null; currency:string|null };
export type PlannerView = { items:Item[]; totals:Record<string,{payable:number;receivable:number}> };
export type Planner = ReturnType<typeof openPlanner>;

export function openPlanner(path:string) {
  // SQLite derives WAL permissions from the main file. Set them before opening either.
  if (path !== ":memory:") {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) {
        throw new Error("Planner requires a private database owned by the daemon user.");
      }
    } finally { closeSync(fd); }
  }
  const db = openSqlite(path);
  db.run(`CREATE TABLE IF NOT EXISTS planner(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT NOT NULL, kind TEXT NOT NULL,
    cents INTEGER, currency TEXT, completed INTEGER
  )`);
  db.run("CREATE INDEX IF NOT EXISTS planner_active ON planner(due,id) WHERE completed IS NULL");
  const apply = db.transaction((op:Command) => {
    if (op.action === "complete") {
      return db.run("UPDATE planner SET completed=? WHERE id=? AND completed IS NULL", [Date.now(),op.id]).changes === 1;
    }
    const cents = op.kind === "reminder" ? null : op.amount;
    const currency = op.kind === "reminder" ? null : op.currency;
    const prior = db.query<Item & {completed:number|null},[string]>("SELECT * FROM planner WHERE id=?").get(op.id);
    if (prior) return prior.completed === null && prior.kind === op.kind && prior.title === op.title &&
      prior.due === op.due && prior.cents === cents && prior.currency === currency;
    if (db.query<{n:number},[]>("SELECT count(*) AS n FROM planner WHERE completed IS NULL").get()!.n >= 500) return false;
    db.run("INSERT INTO planner(id,title,due,kind,cents,currency) VALUES(?,?,?,?,?,?)",
      [op.id,op.title,op.due,op.kind,cents,currency]);
    return true;
  });
  return {
    close: () => db.close(),
    apply: (command:Command) => apply.immediate(command),
    list():PlannerView {
      const items = db.query<Item,[]>("SELECT id,title,due,kind,cents,currency FROM planner WHERE completed IS NULL ORDER BY due,id").all();
      const totals:PlannerView["totals"] = {};
      for (const row of items) {
        if (row.kind === "reminder" || !row.currency || row.cents === null) continue;
        const bucket = totals[row.currency] ??= {payable:0,receivable:0};
        bucket[row.kind] += row.cents;
      }
      return {items,totals};
    },
  };
}

export async function plannerRequest(req:Request, planner:Planner, authorized:()=>boolean) {
  const send = (status:number, body:object = {}) => Response.json(body,{status,headers:{
    "cache-control":"private, no-store","cross-origin-resource-policy":"same-origin","x-content-type-options":"nosniff",
  }});
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return send(403);
  try {
    if (req.method === "GET") return send(200,planner.list());
    if (req.method !== "POST") return send(405);
    const command = plannerCommand.safeParse(await workspaceInput(req));
    if (!command.success) return send(400);
    if (!authorized()) return send(403);
    if (!planner.apply(command.data)) return send(409);
    return send(200,planner.list());
  } catch (e) { return send(e === 413 ? 413 : 503); }
}
