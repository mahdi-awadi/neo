import { statSync } from "node:fs";
import { expect, test } from "bun:test";
import { openPlanner, plannerCommand } from "../src/engine/planner";
import { createWebApp } from "../src/frontends/web";
import { workspaceFixture } from "./workspace-fixture";

const bill = { action:"add", id:crypto.randomUUID(), kind:"payable", title:"Hosting", due:"2026-03-01", amount:"12.30", currency:"USD" };

test("planner validates calendar days and amounts without rounding, includes no payment action", () => {
  for (const patch of [{due:"2025-02-29"},{amount:"0"},{amount:"1.009"},{amount:"-1"},{amount:"1e5"},
    {amount:"0001"}, {currency:"unknown"}, {action:"pay"}, {title:" "}, {kind:"reminder"}, {extra:"field"}]) {
    expect(plannerCommand.safeParse({...bill,...patch}).success).toBe(false);
  }
  expect(plannerCommand.safeParse({...bill,due:"2028-02-29"}).success).toBe(true);
});

test("persistent reminders and separate currency totals survive reopen and duplicate submits", () => {
  const f = workspaceFixture();
  const path = f.folder("planner.sqlite");
  let store = openPlanner(path);
  try {
    const put = (b:object) => store.apply(plannerCommand.parse(b));
    expect(put(bill)).toBe(true);
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(statSync(path+"-wal").mode & 0o077).toBe(0);
    expect(put(bill)).toBe(true);
    expect(put({...bill,title:"Changed"})).toBe(false);
    for (const currency of ["USD","EUR"]) put({...bill,id:crypto.randomUUID(),currency,amount:"0.10",kind:"receivable"});
    put({id:crypto.randomUUID(),action:"add",kind:"reminder",title:"Renew",due:"2026-02-28"});
    store.close();
    store = openPlanner(path);
    const data = store.list();
    expect(data.items).toHaveLength(4);
    expect(data.items[0]?.title).toBe("Renew");
    expect(data.totals).toEqual({USD:{payable:1230,receivable:10},EUR:{payable:0,receivable:10}});
    expect(put({action:"complete",id:bill.id})).toBe(true);
    expect(put({action:"complete",id:bill.id})).toBe(false);
    expect(put(bill)).toBe(false);
    expect(store.list().totals.USD?.payable).toBe(0);
  } finally {store.close(); f.stop();}
});

test("planner is opt-in and admin-only, checks CSRF and rejects malformed commands", async () => {
  const f = workspaceFixture();
  const planner = openPlanner(":memory:");
  try {
    const path = "/api/workspace/planner";
    expect((await f.request(path)).status).toBe(404);
    const app = createWebApp({...f.deps,planner});
    const call = (body?:object, headers:Record<string,string>={}) => app.fetch(new Request("https://console.invalid"+path,{
      headers:{cookie:"neo_session="+f.token, "content-type":"application/json","x-neo-csrf":f.deps.sessions.csrf(f.token),...headers},
      method:body?"POST":"GET", body:body?JSON.stringify(body):undefined }));
    expect((await call(undefined,{cookie:""})).status).toBe(401);
    expect((await call(undefined,{"sec-fetch-site":"same-site"})).status).toBe(403);
    expect((await call(bill,{"x-neo-csrf":""})).status).toBe(403);
    expect((await call({...bill,amount:"9.999"})).status).toBe(400);
    expect((await call({...bill,title:"x".repeat(40000)})).status).toBe(413);
    expect((await call(bill)).status).toBe(200);
    expect((await call({...bill,title:"other"})).status).toBe(409);
    const list = await call();
    expect(list.headers.get("cache-control")).toContain("no-store");
    expect((await list.json() as any).items).toHaveLength(1);
    expect(await (await app.fetch(new Request("https://console.invalid/api/workspace",{headers:{cookie:"neo_session="+f.token}}))).text()).not.toContain("Hosting");
  } finally {planner.close();f.stop();}
});
