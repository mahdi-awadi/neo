// Auth and CSRF checks are the same as for /api/card-action. These endpoints
// cannot rotate a credential, grant SDK access, launch a process or call a provider.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { connectionDirectory, openConnectionStore } from "./connection-store";
import { connectionIdentity, connectionSettings } from "./connections";
import { readPilotSnapshot, type PilotSnapshot } from "./pilot-summary";
import { queueReport } from "./queue-health";
import type { Ledger } from "./ledger";
import type { SoloConfig } from "./solo";
import { currentUtcExpiry } from "./solo";

const id = connectionIdentity.shape.project;
const scope = z.strictObject({ project: id, environment:z.enum(["dev","staging","prod"]) });
const command = z.discriminatedUnion("kind", [
  scope.extend({kind:z.literal("create"),descriptor:connectionSettings}),
  scope.extend({kind:z.literal("revoke"),name:connectionIdentity.shape.name,revision:z.number().int().positive()}),
]);
type Settings = {
  ledger: Ledger; now: () => number; solo?: SoloConfig; directory?: string; trial?: string; enabled: boolean;
  hasProject(name: string): boolean; authorized(): boolean;
};
interface Entry { name:string; provider:string; revision:number; methods:string[]; rate:number; }
export type Operations = {
  project:string; environment:string; queue:ReturnType<typeof queueReport>; trial:PilotSnapshot | null;
  connections:{status:"disabled"|"unavailable"|"configured";rows:Entry[]};
  solo:boolean; subscription:boolean; codex:boolean;
};
const send = (status:number, body:object = {}) => Response.json(body,{status,headers:{
  "cache-control":"private, no-store", "cross-origin-resource-policy":"same-origin","x-content-type-options":"nosniff",
}});
function entries(d:Settings, target:z.infer<typeof scope>):Operations["connections"] {
  if (!d.enabled) return {status:"disabled",rows:[]};
  try {
    const dir = d.directory ?? connectionDirectory();
    if (!existsSync(join(dir,"connections.sqlite"))) return {status:"configured",rows:[]};
    const store = openConnectionStore(dir,{readOnly:true});
    try {
      const env = target.environment === "prod" ? "production" : target.environment;
      return { status:"configured", rows: store.list().filter(({connection:c}) =>
        c.project === target.project && c.environment === env).map(({revision,connection:c}) =>
          ({name:c.name, provider:c.provider, rate:c.maxCallsPerMinute, revision, methods:[...new Set(c.actions.map(a => a.method))]})) };
    } finally {store.close();}
  } catch {return {status:"unavailable",rows:[]};}
}
async function input(req:Request) {
  const reader = req.body?.getReader();
  if (!reader) return;
  const buf = new Uint8Array(32768);
  let size = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) break;
    if (size + value.length > buf.length) { void reader.cancel().catch(() => {}); throw 413; }
    buf.set(value,size);
    size += value.length;
  }
  try { return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(buf.subarray(0,size))); }
  catch { return; }
}
export async function workspaceOperations(req:Request,d:Settings):Promise<Response> {
  const url = new URL(req.url), site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return send(403);
  try {
    if (req.method === "GET") {
      const target = scope.safeParse(Object.fromEntries(url.searchParams)).data;
      if (!target || url.searchParams.size !== 2) return send(400);
      if (!d.hasProject(target.project)) return send(404);
      const now = d.now(), solo = !!d.solo?.enabled;
      const confirmed = (p:"subscription"|"codex") => {
        const date = d.solo?.overageDisabledUntil?.[p];
        return !!date && solo && currentUtcExpiry(date,now);
      };
      return send(200, {...target,solo,subscription:confirmed("subscription"),codex:confirmed("codex"),
        trial:readPilotSnapshot(d.trial,now),connections:entries(d,target),
        queue:queueReport(d.ledger,{now,maxQueued:10,maxAgeMs:900_000})} satisfies Operations);
    }
    if (req.method !== "POST") return send(405);
    if (!d.enabled) return send(403);
    const op = command.safeParse(await input(req)).data;
    if (!op || url.search) return send(400);
    if (op.environment !== "dev" || !d.authorized() || !d.hasProject(op.project)) return send(403);
    if (op.kind === "create") {
      const c = op.descriptor;
      if (c.project !== op.project || c.environment !== "dev" || !c.endpoint.startsWith("https://")
        || c.maxCostMicros !== 0 || c.maxCallsPerMinute > 60 || c.actions.length !== 1
        || !c.actions.every(a => a.method === "GET" || (a.method === "MCP" && a.access === "read"))) return send(400);
    }
    const store = openConnectionStore(d.directory);
    try {
      const result = op.kind === "create" ? store.create(op.descriptor) :
        store.revoke({name:op.name,project:op.project,environment:"dev"}, op.revision);
      if (!result.ok) return send(result.reason === "invalid" ? 400 : 409);
      return send(op.kind === "create" ? 201 : 200, {revision:result.revision});
    } finally {store.close();}
  } catch (e) {return send(e === 413 ? 413 : 503);}
}
