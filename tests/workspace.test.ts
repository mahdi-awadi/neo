import { expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { manifestHash } from "../src/engine/deploy-manifest";
import type { DeployManifest } from "../src/engine/deploy-types";
import { revision, workspaceFixture } from "./workspace-fixture";
import type { ChangesetPlan } from "../src/engine/changeset-types";
import type { WorkspaceView } from "../src/engine/workspace";
import { noteTodoWait } from "../src/engine/todo-wait";

test("the Workspace read stays behind the admin gate, rechecks expiry and leaves the console free while waiting", async () => {
  const f = workspaceFixture();
  try {
    const snapshot = await (await f.request("/api/workspace")).json() as WorkspaceView;
    let pending!: () => void;
    const gate = new Promise<void>(resolve => { pending = resolve; });
    let reads = 0;
    f.deps.readWorkspace = async env => { reads++; await gate; return {...snapshot,environment:env}; };
    expect((await f.request("/api/workspace",{cookie:""})).status).toBe(401);
    expect((await f.request("/api/workspace",{"sec-fetch-site":"cross-site"})).status).toBe(403);
    expect((await f.request("/api/workspace?environment=unknown")).status).toBe(400);
    expect(reads).toBe(0);
    const inFlight = f.request("/api/workspace");
    try {
      expect((await f.request("/api/state")).status).toBe(200);
      const sent = await f.app.fetch(new Request("https://console.invalid/msg", {
        method:"POST", headers:{cookie:"neo_session="+f.token, "content-type":"application/json",
          "x-neo-csrf":f.deps.sessions.csrf(f.token)}, body:JSON.stringify({text:"/help"}),
      }));
      expect(await sent.json()).toEqual({ok:true});
      expect(reads).toBe(1);
      f.deps.sessions.verify = () => undefined;
    } finally { pending(); }
    const refused = await inFlight;
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain("shop-api");
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("a failed or mismatched background read cannot fall back to blocking the command thread", async () => {
  const f = workspaceFixture();
  try {
    const snap = await (await f.request("/api/workspace")).json() as WorkspaceView;
    let inline = 0;
    const facts=f.ledger.workspaceFacts;
    f.ledger.workspaceFacts = (...args) => { inline++; return facts(...args); };
    for (const fail of [true,false]) {
      f.deps.readWorkspace = async () => {
        if (fail) throw Error("private database failure");
        return snap;
      };
      const response = await f.request("/api/workspace?environment=prod");
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).not.toMatch(/private|shop-api/);
    }
    expect(inline).toBe(0);
  } finally { f.stop(); }
});

test("workspace separates live work, parked sessions and queued tasks without disclosing task contents", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry;
    const project = "shop-web", folder = f.folder(project);
    const row = f.ledger.addTodo({ project, folder, workClass: "interactive", createdBy: "operator", workKind: "bug",
      brief: "private raw task", summary: "private summary" }, f.now - 90_000);
    f.ledger.updateTodo(row.id, { status: "running", startedAt: f.now - 80_000 });
    const s = r.add({ id: "private-session", source: "neo", folder, task: "private session", chatId: 1, createdAt: f.now }, f.now - 80_000);
    r.noteActivity(s.id, "Bash: private raw command", f.now - 1_000);
    let active = true;
    let background = false;
    let tool = "Bash";
    r.attachControl(s.id, { active: () => active, followUp() {}, queued: () => 0, interrupt: async () => {},
      tools: { provider: "claude",
        running: () => [{ toolUseId:"private-tool", summary:"private command", since:f.now - 4_000, tool }],
        liveBackground: () => background ? [{ taskId: "private-id", toolUseId: "private-tool" }] : [],
        stop: async () => ({ ok: false }), background: async () => ({ ok: false }) } });
    const queued = f.ledger.listTodos({folder, statuses:["queued"]})[0]!;
    noteTodoWait(f.ledger, queued.id, "host_capacity", "private wait", f.now - 4000);
    const snapshot = async () => {
      const raw = await (await f.request("/api/workspace")).text();
      expect(raw).not.toMatch(/private|internal-runner|Bash:|neo-workspace-/);
      return (JSON.parse(raw) as WorkspaceView).projects.find(p => p.name === project)!;
    };
    const p = await snapshot();
    expect(p.queued).toBe(1);
    expect(p.activity.operation).toEqual({kind:"command", since:f.now - 4_000});
    expect(p.activity.worker).toBe("claude");
    tool = "private-tool";
    expect((await snapshot()).activity.operation).toBeUndefined();
    tool = "Edit";
    expect((await snapshot()).activity.operation?.kind).toBe("edit");
    expect(p.activity).toMatchObject({ state: "working", running: 1, lastActivityAt: f.now - 1_000, total: 2 });
    expect(p.activity.tasks).toEqual([
      { id: row.id, kind: "bug", status: "running", since: f.now - 80_000 },
      { id: queued.id, kind: "feature", status: "queued", since: queued.createdAt, hold: "capacity" },
    ]);
    active = false;
    background = true;
    expect((await snapshot()).activity.operation).toBeUndefined();
    expect((await snapshot()).activity).toMatchObject({ state: "background", background: 1 });
    background = false;
    f.ledger.updateTodo(row.id, { status: "done", endedAt: f.now });
    expect((await snapshot()).activity.state).toBe("queued");
    f.ledger.setTodoPaused(folder, "private reason");
    expect((await snapshot()).activity.state).toBe("paused");
    f.ledger.updateTodo(queued.id, { status: "cancelled" });
    expect((await snapshot()).activity.state).toBe("idle");
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("workspace shows direct and side work, excludes customer details and bounds the task preview", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry;
    for (const project of ["reports", "atlas", "calendar", "market-web"]) {
      const direct = project !== "atlas";
      const s = r.add({ id: "run-" + project, source: project === "calendar" ? "customer" : "neo",
        folder: f.folder(direct ? project : "side-copy"), task: "private source", chatId: 1, createdAt: f.now }, f.now - 1_500,
        direct ? {} : {lane: {kind: "read-only", projectFolder: f.folder(project)}} );
      r.attachControl(s.id, { active: () => true, followUp() {}, queued: () => 0, interrupt: async () => {} });
      if (project === "market-web") r.noteBlocked(s.id, { kind: "approval", since: f.now - 1000, label: "private authorization" });
    }
    for (let i=0;i<8;i++) {
      const project = "directory", folder = f.folder(project);
      const task = f.ledger.addTodo({project,folder,brief:"private brief",createdBy:i===0?"customer":"operator",workClass:"background",
        workKind: i===0 ? "migration" : "chore"}, f.now - 50 + i);
      noteTodoWait(f.ledger, task.id, "private-wait", "private", f.now);
    }
    const raw = await (await f.request("/api/workspace")).text();
    expect(raw).not.toMatch(/private|run-calendar|migration/);
    const projects = (JSON.parse(raw) as WorkspaceView).projects;
    const activity = (name:string) => projects.find(p=>p.name===name)!.activity;
    expect(activity("reports").state).toBe("working");
    expect(activity("atlas").state).toBe("working");
    expect(projects.some(p => p.name === "side-copy")).toBe(false);
    expect(activity("calendar").state).toBe("idle");
    expect(activity("market-web").state).toBe("awaiting-operator");
    expect(activity("market-web").operation?.kind).toBe("approval");
    expect(activity("market-web").active).toBe(false);
    expect(activity("directory")).toMatchObject({ state:"queued", total:7 });
    expect(activity("directory").tasks).toHaveLength(5);
    expect(activity("directory").tasks[0]).not.toHaveProperty("hold");
  } finally { f.stop(); }
});

test("first side session appears on its project even without a previous order, and a same-folder lane cannot hide a project", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry;
    for (const [project, copy, customer] of [
      ["brand-new","temporary",false], ["studio-only","temporary-client",true], ["reports","reports",true],
    ] as const) {
      const session = r.add({id:copy,folder:f.folder(copy),source:"neo",task:"private",chatId:1,createdAt:f.now}, f.now,
        {lane:{kind:"read-only",projectFolder:f.folder(project),...(customer ? {customer:true} : {})}});
      r.attachControl(session.id, {followUp(){},queued:()=>0,active:()=>true,interrupt:async()=>{}});
    }
    const result = await (await f.request("/api/workspace")).json() as WorkspaceView;
    expect(result.projects.find(p => p.name === "brand-new")?.activity.state).toBe("working");
    expect(result.projects.find(p => p.name === "reports")?.activity.state).toBe("idle");
    expect(result.projects.map(p => p.name).join(" ")).not.toMatch(/temporary|studio-only/);
    expect(result.total).toBe(11);
  } finally { f.stop(); }
});

test("a broken live tools view keeps the project, worker state and other projects available", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry;
    const s = r.add({id:"atlas",folder:f.folder("atlas"),source:"neo",task:"private",chatId:1,createdAt:f.now});
    r.attachControl(s.id, {followUp(){},queued:()=>0,active:()=>true,interrupt:async()=>{},
      tools:{provider:"claude", liveTasks:() => { throw Error("tool view closed"); },
        running:() => { throw Error("tool view closing"); },
        stop:async()=>({ok:false}),background:async()=>({ok:false})}});
    const response = await f.request("/api/workspace");
    expect(response.status).toBe(200);
    const result = await response.json() as WorkspaceView;
    expect(result.projects).toHaveLength(10);
    expect(result.projects[0]).toMatchObject({name:"atlas",activity:{state:"working",active:true}});
    expect(result.projects[0]?.activity.operation).toBeUndefined();
  } finally { f.stop(); }
});

test("workspace keeps the queue head and review visible with concurrent tasks", async () => {
  const f = workspaceFixture();
  try {
    const project = "calendar", folder = f.folder(project);
    const add = () => f.ledger.addTodo({project, folder, brief:"private", createdBy:"operator", workClass:"interactive"});
    for (let i=0; i<7; i++) f.ledger.updateTodo(add().id, {status:"running", startedAt:f.now - 4000});
    const review = add(), queued = add();
    f.ledger.updateTodo(review.id, {status:"awaiting-acceptance", endedAt:f.now - 1000});
    noteTodoWait(f.ledger, queued.id, "plan_held", "private plan", f.now);
    const data = await (await f.request("/api/workspace")).json() as WorkspaceView;
    const activity = data.projects.find(p => p.name === project)!.activity;
    expect(activity).toMatchObject({state:"running",active:true,running:7,needsInput:true,total:9});
    expect(activity.tasks).toHaveLength(5);
    expect(activity.tasks.map(j => j.status)).toEqual(["running","running","running","awaiting-acceptance","queued"]);
    expect(activity.tasks.at(-1)).toMatchObject({id:queued.id,hold:"plan"});
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("workspace activity never pairs one worker's command with another worker or a customer checkout", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry, folder = f.folder("atlas");
    for (const [id, provider, at] of [["editor","claude",50_000],["review","codex",2_000],["customer","claude",500]] as const) {
      const session = r.add({ id, source:"neo", folder:id === "editor" ? folder : f.folder("side-" + id), task:"private", chatId:1, createdAt:f.now - at },
        f.now - at, id === "editor" ? {} : {lane:{kind:"read-only",projectFolder:folder,...(id === "customer" ? {customer:true} : {})}});
      r.attachControl(session.id, {active:() => true,followUp(){},queued:() => 0,interrupt:async()=>{},
        tools:{provider,running:() => [{tool:id === "editor" ? "Edit" : "Read", toolUseId:id,summary:"private",since:f.now-at}],
          background:async()=>({ok:false}),stop:async()=>({ok:false})}});
      if (id === "review") r.noteBlocked(id, {kind:"approval",label:"private",since:f.now - 1000});
    }
    const snapshot = await (await f.request("/api/workspace")).json() as WorkspaceView;
    const activity = snapshot.projects.find(p => p.name === "atlas")!.activity;
    expect(activity).toMatchObject({ state:"working", active:true, needsInput:true, worker:"claude", operation:{kind:"edit"} });
    expect(snapshot.projects.some(p => p.name.startsWith("side-"))).toBe(false);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("workspace prioritizes live projects before applying the page limit", async () => {
  const f = workspaceFixture();
  try {
    for (let i = 0; i < 110; i++) {
      const project = "example-" + i;
      f.ledger.addTodo({project, folder:f.folder(project), brief:"private", createdBy:"operator", workClass:"interactive"});
    }
    f.deps.engine.registry.add({id:"starting",source:"neo",folder:f.folder("zulu"),task:"private",chatId:1,createdAt:f.now});
    const data = await (await f.request("/api/workspace")).json() as WorkspaceView;
    expect(data.total).toBeGreaterThan(data.projects.length);
    expect(data.projects[0]).toMatchObject({name:"zulu",activity:{state:"starting"}});
  } finally { f.stop(); }
});

test("workspace separates an agent consultation from an operator hold and omits completed and fenced sessions", async () => {
  const f = workspaceFixture();
  try {
    const r = f.deps.engine.registry;
    for (const project of ["reports", "directory", "calendar"]) {
      const session = r.add({id:project,folder:f.folder(project),source:"neo",task:"private",chatId:1,createdAt:f.now});
      r.attachControl(session.id, {followUp(){},queued:()=>0,active:()=>true,interrupt:async()=>{}});
      if (project === "reports") r.noteBlocked(project, {kind:"agent",since:f.now-3000,label:"private question"});
      if (project === "calendar") session.customerDriven = true;
      if (project === "directory") session.status = "done";
    }
    const response = await (await f.request("/api/workspace")).text();
    expect(response).not.toContain("private");
    const rows = (JSON.parse(response) as WorkspaceView).projects;
    expect(rows.find(p => p.name === "reports")!.activity).toMatchObject({
      state:"consulting", active:true, needsInput:false, operation:{kind:"agent",since:f.now-3000},
    });
    for (const name of ["calendar", "directory"]) {
      const p = rows.find(p => p.name === name)!;
      expect(p.activity).toMatchObject({state:"idle",active:false});
      expect(p.activity.lastActivityAt).toBeUndefined();
    }
  } finally { f.stop(); }
});

test("recent Workspace runs are bounded, ordered and safe when the current request has no revision", async () => {
  const f = workspaceFixture();
  try {
    const project = "atlas", folder = f.folder(project);
    const add = (i: number, status: string, origin?: "operator" | "customer", source: "neo" | "customer" = "neo") => {
      const id = "private-" + i, at = f.now - i * 10_000;
      const task = origin && f.ledger.addTodo({project,folder,createdBy:origin,brief:"private",workClass:"interactive"});
      if (task) f.ledger.updateTodo(task.id,{status:"done",orderId:id,startedAt:at,endedAt:at+6000});
      f.ledger.recordOrder({id,source,folder,task:"private",chatId:1,createdAt:at});
      f.ledger.setOrderStart(id, {todoId:task?.id,workKind:task ? "investigate" : undefined});
      if (status) f.ledger.recordOutcome(id,status,"private command and result",at+6000);
      return task?.id;
    };
    add(8,"done");
    add(7,"interrupted");
    add(6,"error");
    const id = add(5,"done","operator");
    add(4,"private status");
    add(3,"error","customer");
    add(2,"done",undefined,"customer");
    add(1,"");
    const raw = await (await f.request("/api/workspace")).text();
    expect(raw).not.toContain("private");
    const p = (JSON.parse(raw) as WorkspaceView).projects.find(p => p.name === project)!;
    expect(p.revision).toBeUndefined();
    expect(p.tests).toEqual([]);
    expect(p.recent).toEqual([
      {todoId:id, kind:"investigate", status:"done", startedAt:f.now - 50_000, endedAt:f.now - 44_000},
      {status:"failed", startedAt:f.now - 60_000, endedAt:f.now - 54_000},
      {status:"interrupted", startedAt:f.now - 70_000, endedAt:f.now - 64_000},
    ]);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("workspace pages and assets require the feature flag and a current admin session", async () => {
  for (const enabled of [false, true]) {
    const f = workspaceFixture("en", enabled);
    try {
      expect((await (await f.request("/")).text()).includes('href="/workspace"')).toBe(enabled);
      if (enabled) expect(await (await f.request("/", { cookie: "neo_session=" + f.token + "; neo_lang=ar" })).text()).toContain(">مساحة العمل</a>");
      for (const path of ["/workspace", "/workspace/app.js", "/workspace/style.css", "/api/workspace"]) {
        expect((await f.request(path, { cookie: "" })).status).toBe(401);
        const stranger = f.deps.sessions.issue(991, Math.floor(f.now / 1000));
        expect((await f.request(path, { cookie: "neo_session=" + stranger })).status).toBe(403);
        const res = await f.request(path);
        expect(res.status).toBe(enabled ? 200 : 404);
        if (enabled) expect(res.headers.get("cache-control")).toContain("no-store");
      }
      expect((await f.request("/api/workspace", {}, "POST")).status).toBe(403);
      if (enabled) {
        expect((await f.request("/api/workspace", { "sec-fetch-site": "same-site" })).status).toBe(403);
        const page = await f.request("/workspace");
        expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(await page.text()).toContain(f.deps.sessions.csrf(f.token));
        const secondToken = f.deps.sessions.issue(555, Math.floor(f.now / 1000) - 1);
        const second = await (await f.request("/workspace", { cookie: "neo_session=" + secondToken + "; neo_lang=ar" })).text();
        expect(second).toContain('lang="ar" dir="rtl"');
        expect(second).toContain(f.deps.sessions.csrf(secondToken));
        expect(second).not.toContain(f.deps.sessions.csrf(f.token));
      }
    } finally { f.stop(); }
  }
});

test("latest exact revision, accepted API consumers and safe decision options are linked without private content", async () => {
  const f = workspaceFixture();
  try {
    const res = await f.request("/api/workspace");
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("private raw");
    expect(raw).not.toContain("internal-runner");
    expect(raw).not.toContain(f.folder("shop-api"));
    const result = JSON.parse(raw);
    expect(result).toMatchObject({ version: 1, companion: false });
    expect(result.projects).toHaveLength(10);
    const api = result.projects.find((p: { name: string }) => p.name === "shop-api");
    expect(api).toMatchObject({ product: "storefront", passed: 4, failed: 1, revision: revision("shop-api"), clients: ["shop-android", "shop-ios", "shop-web"] });
    expect(api.decisions[0]).toMatchObject({ id: f.id, options: ["Keep both fields", "Defer the change"] });
    expect(api.impacts).toContainEqual(expect.objectContaining({ client: "shop-ios", api: "checkout", result: "fail" }));
    expect(api.tests).toContainEqual(expect.objectContaining({ name: "Legacy price field", ok: false }));
  } finally { f.stop(); }
});

test("an operator form can identify a pending decision without disclosing its content or a hidden card", async () => {
  const f = workspaceFixture();
  try {
    const project = "atlas", folder = f.folder(project);
    const form = {
      project, folder, orderId:project, kind:"decision" as const, question:"Private prompt",
      spec:{questions:[{question:"Private topic",header:"Account",options:["Alpha","Bravo"],multiSelect:true}]},
    };
    const read = async () => {
      const result = await (await f.request("/api/workspace")).json() as WorkspaceView;
      const row = result.projects.find(p => p.name === project)!;
      expect(row.decisions).toEqual([]);
      expect(JSON.stringify(row)).not.toMatch(/Private prompt|Private topic|Alpha|Bravo/);
      return row.consoleDecisionAt;
    };
    f.ledger.openDecision({...form, tainted:true}, f.now-5000);
    f.ledger.openDecision({...form, orderId:"shop-web"}, f.now-4000);
    f.ledger.openDecision({...form, folder:f.folder("shop-web")}, f.now-3000);
    f.ledger.openDecision({...form, orderId:"engine:internal"}, f.now-2500);
    expect(await read()).toBeUndefined();
    const id = f.ledger.openDecision(form, f.now-2000);
    expect(await read()).toBe(f.now-2000);
    f.ledger.setPin("dec:" + id, "unpinned", f.now-1000);
    expect(await read()).toBeUndefined();
    f.ledger.setPin("dec:" + id, null, f.now);
    expect(await read()).toBe(f.now-2000);
    f.ledger.resolveDecision(id, "settled");
    expect(await read()).toBeUndefined();
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("the project page reads revision, decisions and recent changes for the visible projects together", async () => {
  const f = workspaceFixture();
  try {
    let fanout = 0;
    for (const key of ["lastOrderAt", "ordersInWindow", "orderFacts", "openDecisionsFor", "legsOfProject"] as const) {
      const read = f.ledger[key];
      Object.assign(f.ledger, { [key]: (...args: unknown[]) => { fanout++; return Reflect.apply(read, f.ledger, args); } });
    }
    const snapshot = async () => (await (await f.request("/api/workspace")).json()) as WorkspaceView;
    const view = await snapshot();
    expect(view.projects).toHaveLength(10);
    expect(view.projects.find(r => r.name === "shop-api")).toMatchObject({ passed: 4, failed: 1 });
    expect(fanout).toBe(0);
    const add = (name: string, id: string, source: "neo" | "customer", at: number) => {
      f.ledger.recordOrder({ id, source, folder: f.folder(name), task: "private raw task", chatId: 7, createdAt: at });
      f.ledger.recordOutcome(id, "done", "private raw result");
      f.ledger.setOrderEnd(id, { headSha: revision(id) });
    };
    add("shop-api", "tie", "neo", f.now - 120_000);
    add("shop-web", "customer", "customer", f.now);
    const next = await snapshot();
    for (const name of ["shop-api", "shop-web"]) {
      const item = next.projects.find(p => p.name === name);
      expect(item?.revision).toBeUndefined();
      expect(item?.tests).toEqual([]);
    }
    add("shop-api", "later", "neo", f.now);
    expect((await snapshot()).projects.find(p => p.name === "shop-api")?.revision).toBe(revision("later"));
  } finally { f.stop(); }
});

test("per-project decision and change limits are applied before additional visibility filters", async () => {
  const f = workspaceFixture();
  try {
    for (const project of ["shop-api", "shop-web"]) {
      for (let i = 0; i < 22; i++) f.ledger.openDecision({
        kind: "decision", project, folder: f.folder(project), orderId: project,
        question: "Choice " + i, options: ["a", "b"], ...(i === 0 ? { tainted: true } : {}),
      }, f.now + i);
      const plan: ChangesetPlan = { v: 1, title: "Work", kind: "additive", provider: project, apis: ["api"], envs: ["dev"],
        legs: [], catalog: {}, policies: {} };
      for (let i = 0; i < 6; i++) {
        f.ledger.insertChangeset({ ...plan, plan, planHash: project + "-" + i, proposedBy: "company" },
          [{ key: "a", seq: 1, project, folder: i === 4 ? f.folder("other") : f.folder(project), role: "provider", after: [] }], f.now + i);
      }
    }
    const view = await (await f.request("/api/workspace")).json() as WorkspaceView;
    for (const name of ["shop-api", "shop-web"]) {
      const row = view.projects.find(p => p.name === name)!;
      expect(row.decisions).toHaveLength(20);
      expect(row.decisions.some(d => d.question === "Choice 0")).toBe(false);
      expect(row.decisions.at(-1)?.question).toBe(name === "shop-api" ? "Choice 19" : "Choice 20");
      expect(row.changes.map(x => x.id)).toEqual(f.ledger.legsOfProject(name, 5).filter(l => l.folder === f.folder(name)).map(l => l.changesetId));
      expect(row.changes).toHaveLength(4);
    }
  } finally { f.stop(); }
});

test("never borrow evidence from another order, revision, project, private card or old contract", async () => {
  const f = workspaceFixture();
  try {
    f.ledger.setOrderEnd("shop-api", { verdict: "failed", headSha: revision("new"), verificationId: 2 });
    f.ledger.openDecision({ project: "shop-api", folder: f.folder("shop-api"), question: "private customer", kind: "decision", tainted: true });
    f.ledger.openDecision({ project: "shop-api", folder: f.folder("shop-api"), question: "password=shouldNeverAppear", kind: "decision" });
    const raw = await (await f.request("/api/workspace")).text();
    expect(raw).not.toMatch(/private customer|shouldNeverAppear/);
    const api = JSON.parse(raw).projects.find((p: { name: string }) => p.name === "shop-api");
    expect(api).toMatchObject({ revision: revision("new"), tests: [], failed: 0, passed: 0 });
    expect(api.impacts.map((i: { result: string }) => i.result)).toEqual(["unknown", "unknown", "unknown"]);
  } finally { f.stop(); }
});

test("deploy proof is tied to the manifest, pinned images, exact passing verification and selected environment", async () => {
  const f = workspaceFixture();
  try {
    const project = "shop-web";
    const sha = revision(project);
    const images = { web: "private.example/web@sha256:" + "a".repeat(64) };
    const manifest: DeployManifest = {
      v: 1, kind: "deploy", project, env: "dev", host: "internal-dev", services: ["web"], images,
      sha, migrations: [], compat: "none", backup: false, autoRollback: true, evidence: { verificationId: 2, policyHash: "policy" },
      verify: { windows: 2, windowMs: 300000, sampleMs: 30000 }, prodConfigChanged: [], firstNeoDeploy: false, reason: "fixture",
    };
    const inserted = f.ledger.insertProposal({
      manifest, manifestHash: manifestHash(manifest), project, folder: f.folder(project), env: "dev", host: manifest.host,
      kind: "deploy", proposalKey: "fixture", sha, digests: images, migrationCompat: "none", breakGlass: false,
      proposedBy: "operator", policyHash: "policy", evidenceId: 2,
    }, f.now);
    if (!("row" in inserted)) throw Error("expected new proposal");
    const read = async (env = "dev") => {
      const raw = await (await f.request("/api/workspace?environment=" + env)).text();
      expect(raw).not.toMatch(/private.example|internal-dev/);
      return JSON.parse(raw).projects.find((p: { name: string }) => p.name === project).deploy;
    };
    expect(await read()).toMatchObject({ pinned: true, verificationId: 2, sameRevision: true });
    expect(await read("staging")).toBeUndefined();
    f.ledger.transitionDeploy(inserted.row.id, ["checking"], "proposed", { evidenceId: 1, digests: { web: "mutable" } }, f.now + 1);
    expect(await read()).toEqual(expect.objectContaining({ pinned: false }));
    expect((await read()).verificationId).toBeUndefined();
    f.ledger.transitionDeploy(inserted.row.id, ["proposed"], "approved", { manifestHash: "changed" }, f.now + 2);
    expect(await read()).toBeUndefined();
  } finally { f.stop(); }
});

test("equally named checkouts cannot share service reports, decisions or companion eligibility", async () => {
  const f = workspaceFixture();
  try {
    f.ledger.recordOrder({ id: "other", folder: f.folder("other/shop-api"), source: "neo", task: "private", chatId: 1, createdAt: f.now });
    const { projects, graph } = await (await f.request("/api/workspace")).json();
    expect(projects.map((p: { name: string }) => p.name)).not.toContain("shop-api");
    expect(graph).toBe("invalid");
  } finally { f.stop(); }
});

test("static scripts and styles transfer fewer bytes with gzip, without compressing private pages", async () => {
  const f = workspaceFixture("en", true);
  try {
    const headers = { "accept-encoding": "br;q=0, gzip, deflate" };
    for (const path of ["/workspace/app.js", "/app.js", "/workspace/style.css", "/console.css"]) {
      const plain = await (await f.request(path)).bytes();
      const res = await f.request(path, headers);
      expect(res.headers.get("content-type")).toContain(path.endsWith(".css") ? "text/css" : "text/javascript");
      if (path.startsWith("/workspace/")) expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(res.headers.get("content-encoding")).toBe("gzip");
      const encoded = await res.bytes();
      expect(encoded.length).toBeLessThan(plain.length / 2);
      expect(Buffer.from(Bun.gunzipSync(encoded)).equals(Buffer.from(plain))).toBe(true);
      expect((await f.request(path, { "accept-encoding": "br;q=0, gzip;q=0" })).headers.has("content-encoding")).toBe(false);
      if (path.endsWith(".js")) {
        const brotli = await f.request(path, { "accept-encoding": "br, gzip;q=0" });
        expect(brotli.headers.get("content-encoding")).toBe("br");
        expect(brotliDecompressSync(await brotli.bytes()).equals(Buffer.from(plain))).toBe(true);
        if (path.startsWith("/workspace/")) expect(brotli.headers.get("cache-control")).toBe("private, no-store");
      }
      expect((await f.request(path, { ...headers, cookie:"" })).status).toBe(401);
    }
    for (const path of ["/workspace", "/", "/api/workspace"]) expect((await f.request(path, headers)).headers.has("content-encoding")).toBe(false);
  } finally { f.stop(); }
});
