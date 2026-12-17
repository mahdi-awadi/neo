import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { headOf } from "../src/engine/git-read";
import { createTodoQueue } from "../src/engine/todo-queue";
import { readTriggersCfg } from "../src/engine/triggers";
import { createVerifyHub } from "../src/engine/verify-hub";
import { ciAdmission } from "../src/engine/ci-admission";
import { resolvePolicy } from "../src/engine/verify-policy";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { goalView, workspaceSettings } from "../src/engine/workspace-goals";
import { createWebApp } from "../src/frontends/web";
import { workspaceFixture } from "./workspace-fixture";
import type { WorkspaceView } from "../src/engine/workspace";

const repo = "fixture/shop", project = "shop-api", workflowId = 300;
const checks = ["checkout", "legacy"];
const keyName = "NEO_TEST_CI_" + crypto.randomUUID().replaceAll("-", "").toUpperCase();
function scenario() {
  const f = workspaceFixture("en");
  const { ledger } = f;
  const folder = f.folder(project);
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { stdio:"ignore" });
  git("init","-q");
  function revision() {
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","-q","--allow-empty","-m","fixture");
    return headOf(folder)!;
  }
  const first = revision();
  const policy = resolvePolicy(folder, first, {
    show: (_f, _s, path) => path === ".neo/checks.json" ? JSON.stringify({ version:1, checks: checks.map(name => ({name, run:["test", name]})) }) : undefined,
    ls: () => [],
  }, DEFAULT_VERIFY_CFG);
  if (policy.kind !== "ok") throw Error("Invalid fixture policy");
  const hash = policy.hash;
  ledger.savePolicy(folder, hash, policy.policy);
  ledger.acceptPolicy(folder, hash, "operator");
  const goal = {
    project, trigger:"ci", owner:"operator", name:"Keep checkout green", outcome:"Both checkout clients pass",
    expiresAt:Date.now()+90_000, suspended:false, maxTasksPerDay:5,
    specialist: { repo, workflowId, workKind:"contract" as const, checks, policyHash:hash },
  };
  const config = join(f.folder("market-api"), "policy.json");
  writeFileSync(config,JSON.stringify({ goals:[goal] }),{ mode:0o600 });
  const engine = f.deps.engine;
  engine.cfg.triggers=readTriggersCfg({ enabled:true, ratePerMinute:30, list:[
    { name:"ci",kind:"github",secretEnv:keyName,maxAgeMs:60_000,repos:[repo,"other/repo"],action:{ todo:{project} } },
  ]});
  let mode: "enforce" | "observe" = "enforce";
  const noExecution = (): never => { throw Error("This test must never execute a worker or a command"); };
  const verify = createVerifyHub({
    ledger, neoFolder:folder, now:Date.now, run:noExecution, review:noExecution, runOrder:noExecution,
    cfg:()=>({...engine.cfg,verify:{...DEFAULT_VERIFY_CFG,mode}}),
  });
  const queue = createTodoQueue({ ledger, registry:engine.registry, onFailure:()=>"continue",
    dispatchOpts:{ start:()=>{ throw Error("The paused test must never launch a worker"); } } });
  ledger.setTodoPaused(folder,"fixture");
  queue.setLauncher(()=>({replyChat:1,deps:{
    ledger, registry:engine.registry, meter:engine.meter, trust:engine.trust, reply:()=>{}, askApproval:async()=>"deny",
    workRoot:engine.cfg.workRoot, verify,
  }}));
  const make = () => createWebApp({...f.deps,engine:{...engine,todo:queue},workspaceConfig:config});
  let app = make();
  const secret=crypto.randomUUID();
  process.env[keyName]=secret;
  const send = (run:number, sha:string, extra:{ secret?:string; repo?:string; workflow?:number; age?:number }={}) => {
    const repository={full_name:extra.repo ?? repo};
    const data=JSON.stringify({
      action:"completed",repository, workflow_run:{ id:run, name:"untrusted", workflow_id:extra.workflow ?? workflowId, conclusion:"failure",
        head_repository:repository,head_sha:sha, updated_at:new Date(Date.now()-(extra.age??0)).toISOString() },
      workKind:"migration",check:"run arbitrary shell",customer:"private raw job",
    });
    return app.fetch(new Request("https://fixture.invalid/hooks/ci",{ method:"POST",body:data,headers:{
      "x-hub-signature-256":"sha256="+createHmac("sha256",extra.secret??secret).update(data).digest("hex"),
      "x-github-event":"workflow_run","x-github-delivery":crypto.randomUUID(),
    }}));
  };
  const list = () => ledger.listTodos({folder});
  const view = () => goalView(ledger,goal,Date.now());
  function finish(id:number, baseSha:string, opts:{ worker?: boolean; wrongTask?:boolean; failed?:boolean; missing?:boolean; wrongBase?: boolean }={}) {
    const at=Date.now(),orderId="ci-task-"+id, headSha="f".repeat(40),workKind="contract";
    ledger.updateTodo(id,{status:"running",orderId});
    ledger.recordOrder({id:orderId, createdAt:at, source:"neo", task:"private raw job",chatId:1,folder});
    ledger.setOrderStart(orderId,{todoId:id,workKind,verifyMode:"enforce",baseSha,policyHash:hash});
    const verificationId=ledger.recordVerification({project,folder,todoId:opts.wrongTask?id+1:id,orderId,workKind,headSha,
      baseSha:opts.wrongBase?headSha:baseSha,trigger:"settle",policyHash:hash,envId:"fixture",required:["checks"],reason:"private raw",
      findings:[],result:opts.failed?"fail":"pass",startedAt:at,endedAt:at,
      evidence:(opts.missing?checks.slice(1):checks).map(name=>({kind:"check",name,source:opts.worker?"worker":"engine",
        exit:opts.failed?1:0,ok:!opts.failed, excerpt:"private raw evidence"})),
    });
    ledger.recordOutcome(orderId,"done","untrusted",at);
    ledger.setOrderEnd(orderId,{verdict:opts.failed?"failed":"ready",verificationId,headSha});
    ledger.updateTodo(id,{status:opts.failed?"failed":"done",endedAt:at});
    return verificationId;
  }
  const workspace = async () => {
    const r=await app.fetch(new Request("https://fixture.invalid/api/workspace",{headers:{cookie:"neo_session="+f.token}}));
    return (await r.json() as WorkspaceView).projects.find(p=>p.name===project)!.goals[0];
  };
  return { ledger,folder,first,revision,goal,send,list,view,finish,workspace,mode:(m:"enforce"|"observe")=>{mode=m;},queue,restart:()=>{app=make();},suspend:()=>{goal.suspended=true; writeFileSync(config,JSON.stringify({goals:[goal]}));app=make();},
    stop:()=>{delete process.env[keyName];f.stop();} };
}

test("CI role, checks and project are configured locally. Only a fresh, signed run for the exact checkout may use a slot",async()=>{
  const f=scenario();
  try {
    expect(f.view().tasks).toBe(0);
    await f.send(1,f.first,{secret:"forged"});
    await f.send(2,f.first,{repo:"other/repo"});
    await f.send(3,f.first,{workflow:12});
    await f.send(4,f.first,{age:61_000});
    await f.send(5,"a".repeat(40));
    f.mode("observe");
    await f.send(6,f.first);
    expect(f.list()).toHaveLength(0);
    f.mode("enforce");
    await Promise.all([f.send(7,f.first),f.send(8,f.first)]);
    f.restart();
    await f.send(7,f.first);
    expect(f.list()).toHaveLength(1);
    const t=f.list()[0]!;
    expect(t).toMatchObject({workClass:"background",workKind:"contract",lane:"main",status:"queued"});
    expect(t.goal).not.toBe(true);
    expect(ciAdmission(f.ledger,t,Date.now())).toBe("current");
    expect(ciAdmission(f.ledger,t,Date.now()+61_000)).toBe("stale");
    expect(t.brief).toContain("legacy");
    expect(t.brief).not.toMatch(/untrusted|raw job|migration|arbitrary shell/);
    expect(f.view()).toMatchObject({tasks:1,held:true,recent:[{grade:"pending",todoId:t.id}]});
    const verificationId=f.finish(t.id,f.first);
    const result=await f.workspace();
    expect(result).toMatchObject({tasks:1,held:false,recent:[{grade:"passed",todoId:t.id,verificationId,workKind:"contract"}]});
    expect(JSON.stringify(result)).not.toContain("private raw");
    expect(JSON.stringify(result)).not.toContain(f.folder);
    await f.send(9,f.first);
    expect(f.list()).toHaveLength(1);
    f.ledger.savePolicy(f.folder,"a".repeat(64),{});
    f.ledger.acceptPolicy(f.folder,"a".repeat(64),"operator",Date.now()+5);
    expect(f.view().recent[0]?.grade).toBe("unverified");
    await f.send(10,f.revision());
    expect(f.list()).toHaveLength(1);
  } finally { f.stop(); }
});

test("two failed specialist outcomes hold subsequent work and create only one actionable alert",async()=>{
  const f=scenario();
  try {
    for(let n=1;n<=2;n++){
      const base=f.revision();
      await f.send(n,base);
      const todo=f.list().find(t=>t.status==="queued")!;
      f.finish(todo.id,base,{failed:true});
    }
    expect(f.view()).toMatchObject({held:true,needsReview:true,tasks:2});
    const next=f.revision();
    await f.send(3,next);
    await f.send(4,next);
    expect(f.list()).toHaveLength(2);
    expect(f.ledger.allOpenAttention(Date.now()).filter(r=>r.kind==="workspace_goal_outcome")).toHaveLength(1);
    expect(f.ledger.countEvents({kind:"workspace_goal",since:0})).toBe(2);
  } finally { f.stop(); }
});

test("worker assertions, partial checks and cross-task or revision evidence never satisfy a named outcome",async()=>{
  const f=scenario();
  try {
    await f.send(1,f.first);
    const t=f.list()[0]!;
    for(const opts of [{worker:true},{missing:true},{wrongTask:true},{wrongBase:true}]){
      f.finish(t.id,f.first,opts);
      expect(f.view().recent[0]?.grade).toBe("unverified");
    }
    for (const invalid of [{checks:[]},{checks:["checkout","checkout"]},{workKind:"migration"},{command:["secret"]},{workflowId:0}]) {
      expect(workspaceSettings.safeParse({goals:[{...f.goal,specialist:{...f.goal.specialist,...invalid}}]}).success).toBe(false);
    }
  } finally { f.stop(); }
});

test("a queued specialist is cancelled before launch if the instruction, verification mode or checkout went stale",async()=>{
  for (const change of ["instruction","verification","revision"]) {
    const f=scenario();
    try {
      await f.send(1,f.first);
      const t=f.list()[0]!;
      if (change==="instruction") f.suspend();
      if (change==="verification") f.mode("observe");
      if (change==="revision") f.revision();
      f.ledger.setTodoPaused(f.folder,null);
      await f.queue._launchForTest(t.id,f.queue.launcher()!);
      expect(f.ledger.todoById(t.id)?.status).toBe("cancelled");
      expect(f.ledger.countEvents({kind:"workspace_goal_stale",since:0})).toBe(1);
    } finally {f.stop();}
  }
});
