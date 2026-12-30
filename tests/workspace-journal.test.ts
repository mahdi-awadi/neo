import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { workspaceFixture } from "./workspace-fixture";
import { createWebApp } from "../src/frontends/web";
import { createWorkspaceJournal } from "../src/engine/workspace-journal";
import { sessionFacts } from "../src/engine/workspace-activity";
import type { WorkspaceView } from "../src/engine/workspace";

test("the Workspace reader agrees with the direct view, sees new writes and never copies live command text", async () => {
  const f = workspaceFixture("en",true,true,true);
  const { cfg, registry } = f.deps.engine;
  const now = Math.floor(f.now/1000)*1000;
  const dir = f.folder("empty-services");
  const reader = createWorkspaceJournal({path:f.path, cfg, neoFolder:f.folder("shop-api"), serviceDirectory:dir,
    companion:true, registry, now:() => now});
  const direct = createWebApp({...f.deps, serviceDirectory:dir, now:()=>now/1000});
  const app = createWebApp({...f.deps, serviceDirectory:dir, now:()=>now/1000, readWorkspace:reader.read});
  const read = async (server:typeof app, env:string) => {
    const response = await server.fetch(new Request("https://console.invalid/api/workspace?environment="+env,
      {headers:{cookie:"neo_session="+f.token}}));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const text = await response.text();
    expect(text).not.toMatch(/private|internal-runner|neo-workspace-/);
    return JSON.parse(text) as WorkspaceView;
  };
  try {
    mkdirSync(join(f.folder("atlas"),".git"));
    const session = registry.add({source:"neo",folder:f.folder("atlas"),id:"private-session",
      chatId:1,task:"private work",createdAt:now-50_000},now-50_000);
    registry.noteActivity(session.id, "Bash: private", now-10_000);
    let active = true;
    registry.attachControl(session.id,{active:()=>active,followUp(){},queued:()=>0,interrupt:async()=>{},
      tools:{provider:"claude",running:()=>[{tool:"Bash",toolUseId:"private-id",summary:"private shell",since:now-5000}],
        background:async()=>({ok:false}),stop:async()=>({ok:false})}});
    const secondary = registry.add({source:"neo",id:"private-lane",folder:f.folder("side-copy"),chatId:1,
      createdAt:now-3000,task:"private second" },now-3000,{lane:{kind:"read-only",projectFolder:f.folder("reports")}});
    registry.noteBlocked(secondary.id,{kind:"approval",label:"private approval",since:now-25});
    const json = JSON.stringify(sessionFacts(registry,now));
    expect(json).not.toMatch(/private|toolUseId|taskId|chatId|summary|label/);
    const warm = reader.warm();
    const [dev,prod] = await Promise.all([read(app,"dev"), read(app,"prod")]);
    await warm;
    expect(dev).toEqual(await read(direct,"dev"));
    expect(prod).toEqual(await read(direct,"prod"));
    expect(dev.projects[0]).toMatchObject({name:"atlas",canCompose:true,activity:{active:true,operation:{kind:"command"}}});
    expect(dev.projects.find(p=>p.name==="reports")?.activity.needsInput).toBe(true);
    active=false;
    const project="calendar", folder=f.folder(project);
    f.ledger.addTodo({project,folder,brief:"private task",createdBy:"operator",workClass:"interactive"}, now);
    const next = await read(app,"dev");
    expect(next).toEqual(await read(direct,"dev"));
    expect(next.projects.find(p=>p.name==="calendar")?.queued).toBe(1);
    expect(next.projects.find(p=>p.name==="atlas")?.activity.active).toBe(false);
    expect(f.workerStarts()).toBe(0);
    expect(existsSync(dir)).toBe(false);
  } finally { reader.close(); f.stop(); }
},60_000);

test("only pending reads in the same environment can share a snapshot, never a read already in flight", async () => {
  const f = workspaceFixture("en",true,false,true);
  const { cfg, registry } = f.deps.engine;
  const captured:number[] = [];
  const reader = createWorkspaceJournal({path:f.path, cfg, registry, companion:false, neoFolder:f.folder("shop-api"),
    serviceDirectory:f.folder("empty-services"), now:() => { const at=f.now+captured.length; captured.push(at); return at; }});
  try {
    await reader.warm();
    const first = reader.read("dev");
    await Promise.resolve();
    expect(captured).toHaveLength(1);
    const next = reader.read("dev");
    const prod = reader.read("prod");
    expect(next).not.toBe(first);
    for (let i=0;i<50;i++) expect(reader.read("dev")).toBe(next);
    expect(captured).toHaveLength(1);
    const results = await Promise.all([first,next,prod]);
    expect(results.map(x => x.environment)).toEqual(["dev","dev","prod"]);
    expect(results.map(x => x.at)).toEqual([f.now,f.now+1,f.now+2]);
    expect(captured).toHaveLength(3);
    reader.close();
    await expect(reader.read("dev")).rejects.toThrow();
  } finally { reader.close(); f.stop(); }
},60_000);

test("a missing Workspace database is never created and a closed reader cannot serve old data", async () => {
  const f = workspaceFixture();
  const {cfg,registry} = f.deps.engine;
  const path=f.folder("missing.db");
  const reader=createWorkspaceJournal({path,cfg,registry,companion:false});
  try {
    await expect(reader.read("dev")).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    reader.close();
    await expect(reader.read("dev")).rejects.toThrow();
  } finally { reader.close(); f.stop(); }
},60_000);
