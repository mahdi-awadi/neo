import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceFixture } from "./workspace-fixture";
import { openConnectionStore } from "../src/engine/connection-store";

const path = "/api/workspace/operations";
const descriptor = { name:"runs", project:"shop-api", environment:"dev" as const, provider:"github", account:"private-account",
  endpoint:"https://api.example.com", credentialRef:"SHOP_RUNS", version:"1.0", scopes:["runs:read"],
  actions:[{ name:"summary", path:"/v1/checks", scope:"runs:read", method:"GET", schemaHash:"c".repeat(64), costMicros:0 }],
  maxCallsPerMinute: 2, maxCostMicros:0 };
const base = { project:"shop-api", environment:"dev" };
function fixture() {
  const f = workspaceFixture();
  const root = mkdtempSync(join(tmpdir(), "neo-operations-"));
  const storeDir = join(root, "services");
  f.deps.serviceDirectory = storeDir;
  const get = (project = "shop-api", environment = "dev") => f.request(path + "?project=" + project + "&environment=" + environment);
  const post = (data:unknown, headers: Record<string,string> = {}) => f.app.fetch(new Request("https://console.invalid" + path, {
    method:"POST", headers:{"content-type":"application/json",cookie:"neo_session=" + f.token,
      "x-neo-csrf":f.deps.sessions.csrf(f.token),...headers}, body:JSON.stringify(data) }));
  return { ...f, root, storeDir, get, post, close:()=>{f.stop();rmSync(root,{force:true,recursive:true});} };
}
const create = { kind:"create", ...base, descriptor };
const revoke = { kind:"revoke", ...base, name:descriptor.name, revision:1 };
test("workspace connections need a second opt-in, dev scope, exact project, CSRF and bounded free reads", async () => {
  const f = fixture();
  try {
    expect((await f.request(path, {cookie:""})).status).toBe(401);
    expect((await f.request(path, {"sec-fetch-site":"cross-site"})).status).toBe(403);
    expect((await f.get("no-such-project")).status).toBe(404);
    expect((await f.get()).status).toBe(200);
    expect((await f.post(create)).status).toBe(403);
    f.deps.workspaceConnections = true;
    expect((await f.post(create,{"x-neo-csrf":"wrong"})).status).toBe(403);
    expect((await f.post(create,{"sec-fetch-site":"same-site"})).status).toBe(403);
    expect((await f.post({...create,project:"elsewhere"})).ok).toBe(false);
    for (const patch of [{environment:"production"},{project:"shop-web"},{credential:"secret"},{maxCostMicros:1},
      {endpoint:"stdio:sha256:"+"a".repeat(64)},{actions:[{...descriptor.actions[0],method:"POST"}]}])
      expect((await f.post({...create,descriptor:{...descriptor,...patch}})).ok).toBe(false);
    expect((await f.post({...create,padding:"x".repeat(33000)})).status).toBe(413);
    expect((await f.post(create)).status).toBe(201);
    expect((await f.post(create)).status).toBe(409);
    const resp = await f.get();
    expect(resp.headers.get("cache-control")).toContain("no-store");
    const result = await resp.text();
    expect(result).not.toMatch(/SHOP_RUNS|private-account|raw task|api.example.com|\/v1\/checks/);
    expect(JSON.parse(result).connections.rows).toMatchObject([{name:"runs",revision:1,provider:"github",rate:2}]);
    for(const r of [await f.get("shop-web"),await f.get("shop-api","staging")])
      expect((await r.json() as any).connections.rows).toEqual([]);
    const store = openConnectionStore(f.storeDir);
    try {
      expect(store.configure(descriptor).ok).toBe(true);
      expect((await f.post(revoke)).status).toBe(409);
      expect(store.get(descriptor)?.revision).toBe(2);
      expect((await f.post({...revoke,revision:2})).status).toBe(200);
      expect(store.get(descriptor)).toBeUndefined();
      const long = {...descriptor,name:"a".repeat(128)};
      expect(store.configure(long).ok).toBe(true);
      expect((await f.post({...revoke,name:long.name})).status).toBe(200);
      expect(store.get(long)).toBeUndefined();
    } finally { store.close(); }
  } finally { f.close(); }
});

test("local trial snapshots hide account details, reject extra fields and expire", async () => {
  const f = fixture();
  try {
    const directory = join(f.root, "observations");
    const command = (action:string) => Bun.spawnSync([process.execPath,"--no-env-file","tools/pilot/trial.ts",action,directory]);
    expect(command("init").exitCode).toBe(0);
    expect(command("snapshot").exitCode).toBe(0);
    const file = join(directory,"summary.json");
    f.deps.trialSummary = file;
    const value = JSON.parse(readFileSync(file,"utf8"));
    expect(value).toMatchObject({v:1,pairs:0,savings:null,decision:"pending"});
    const panel = async () => (await (await f.get()).json() as any).trial;
    expect(await panel()).toMatchObject({pairs:0,savings:null,decision:"pending"});
    for (const patch of [{account:"private"},{at:f.now-400_000},{at:f.now+86400_000},{decision:"publish"},{pairs:1,verified:2}]) {
      writeFileSync(file, JSON.stringify({...value,...patch}));
      expect(await panel()).toBeNull();
    }
    for (const patch of [{}, {operatingIncluded:false}, {operatingIncluded:true, release:"revert"}]) {
      writeFileSync(file,JSON.stringify({...value,decision:"proceed",savings:15,...patch}));
      expect(await panel()).toBeNull();
    }
    for (const release of ["expand","review"]) {
      const current = {...value, decision:"proceed", release, at:Date.now()-4000};
      for (const releaseUntil of [undefined, Date.now()-1, current.at+300_002]) {
        writeFileSync(file,JSON.stringify({...current,releaseUntil}));
        expect(await panel()).toBeNull();
      }
      writeFileSync(file,JSON.stringify({...current,releaseUntil:Date.now()+60_000}));
      expect(await panel()).toMatchObject({release});
    }
    writeFileSync(file, JSON.stringify(value));
    chmodSync(file,0o644);
    expect(await panel()).toBeNull();
  } finally { f.close(); }
});
