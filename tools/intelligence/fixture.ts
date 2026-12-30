/** Disposable fixed inputs for the offline acceptance run. Provider outputs below are synthetic. */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptanceDigest, operatorCriteria } from "../../src/engine/acceptance";
import { SUB_CHAT } from "../../src/engine/chats";
import { openLedger } from "../../src/engine/ledger";
import { policyHash, type ResolvedPolicy } from "../../src/engine/verify-policy";
import { bindPortfolioTodo, portfolioScope, readPortfolio, savePortfolio } from "../../src/engine/workspace-portfolio";
import type { PortfolioTask } from "../../src/engine/workspace-portfolio-types";
import { hindsightBank, type TrialHost, type TrialRequest } from "./trial";

export function intelligenceFixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "neo-intelligence-"));
  const folder = join(root, "fixture");
  mkdirSync(folder);
  const snapshot = join(root, "fixture.sqlite");
  const ledger = openLedger(snapshot);
  chmodSync(snapshot, 0o600);
  function git(...args: string[]) {
    const run = spawnSync("git", ["-C", folder, ...args], { encoding:"utf8",
      env:{ PATH:process.env.PATH, HOME:root, GIT_CONFIG_NOSYSTEM:"1", GIT_TERMINAL_PROMPT:"0",
        GIT_AUTHOR_DATE:"2026-01-01T00:00:00Z", GIT_COMMITTER_DATE:"2026-01-01T00:00:00Z" } });
    if (run.status !== 0) throw Error("Fixture setup failed");
    return run.stdout.trim();
  }
  const write = (path: string, text: string) => writeFileSync(join(folder,path), text);
  const commit = () => {
    git("add", "--all");
    git("-c", "user.name=Neo fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  write("model.ts", "export function score() { return 7; }\n");
  const base = commit();
  write("caller.ts", 'import { score as calculate } from "./model";\nexport const output = calculate();\n');
  write("decoy.ts", "export function score() { return 9; }\nexport const decoy = score();\n");
  const head = commit();
  const scope = portfolioScope("fixture", folder)!;
  const tasks: PortfolioTask[] = [
    {id:"routing", epicId:"development", title:"Route draft receipts", owner:"operator", workKind:"feature", priority:"normal", dependsOn:[], criteria:["Routes fixture receipts"]},
    {id:"bounds", epicId:"development", title:"Keep import input bounded", owner:"operator", workKind:"feature", priority:"normal", dependsOn:[], criteria:["Rejects oversized fixture input"]},
  ];
  savePortfolio(ledger, scope, { revision:0, stamp:scope.stamp,
    roadmap:{stage:"build", milestones:[{id:"fixture", title:"Development"}],
      epics:[{id:"development", milestoneId:"fixture", title:"Development"}], tasks} }, 10);
  const policy: ResolvedPolicy = {version:1, setup:[], checks:[{name:"suite", argv:["fixture"]}],
    groups:{migration:[],contract:[]}, paths:{tests:[],docs:[],ui:[],migration:[],contract:[]},
    locales:[], heldOut:false, files:[], envProbe:[], programs:["fixture"]};
  const policyId = policyHash(policy);
  ledger.savePolicy(folder, policyId, policy, 10);
  ledger.acceptPolicy(folder, policyId, "operator", 10);
  for (const task of tasks) {
    const acceptance = operatorCriteria(task.criteria);
    const todo = ledger.addTodo({project:"fixture", folder, brief:"fixture-private-order", createdBy:"company",
      workClass:"background", workKind:task.workKind, acceptance}, 11);
    bindPortfolioTodo(ledger, { ...scope, revision:readPortfolio(ledger, scope).revision, taskId:task.id }, todo, 12);
    const orderId = "fixture-" + task.id;
    ledger.recordOrder({id:orderId, source:"neo", folder, task:"fixture-private-order", chatId:SUB_CHAT, createdAt:13});
    ledger.setOrderStart(orderId,{todoId:todo.id, workKind:task.workKind, baseSha:base, policyHash:policyId, verifyMode:"enforce"});
    const verified = ledger.recordVerification({ orderId, todoId:todo.id, folder, project:"fixture", workKind:task.workKind,
      trigger:"settle", required:["checks"], baseSha:base, headSha:head, policyHash:policyId, envId:"fixture",
      result:"pass", reason:"fixture-private-proof", evidence:[{kind:"check", name:"suite", source:"engine", ok:true, cmd:["fixture"], exit:0}],
      findings:[], startedAt:14, endedAt:15, acceptanceDigest:acceptanceDigest(acceptance) });
    ledger.recordOutcome(orderId, "done", "fixture-private-outcome", 16);
    ledger.setOrderEnd(orderId, {verdict:"ready", verificationId:verified, headSha:head});
    ledger.updateTodo(todo.id, {status:"done", orderId, endedAt:16, passes:{ a1:{by:"operator", at:16, verificationId:verified} }});
  }
  const shared = {project:scope.project, stamp:scope.stamp, revision:readPortfolio(ledger,scope).revision,
    environment:"dev", head, taskId:"routing", requestId:"fixture-a"} as const;
  const serena = { ...shared, tool:"serena", path:"model.ts", symbol:"score", files:["model.ts","caller.ts","decoy.ts"] } satisfies TrialRequest;
  const hindsight = { ...shared, tool:"hindsight", bank:hindsightBank(scope.stamp), query:"bounded import inputs" } satisfies TrialRequest;
  const host: TrialHost = {ledger, workRoot:root, folder, source:"fixture", enabled:true, solo:() => false, admitted:() => true};
  const serenaResult = JSON.stringify({request:serena, response:{
    definition:JSON.stringify([{name_path:"score", relative_path:"model.ts", body_location:{start_line:0,end_line:0}, kind:"Function"}]),
    references:JSON.stringify({"caller.ts":{Variable:{name_path:"output", content_around_reference:"  >   1:export const output = calculate();"}},
      "decoy.ts":{Variable:{name_path:"decoy", reference_line:1, extra:"response-canary"}}}),
  }});
  return { host, ledger, snapshot, serena, hindsight, serenaResult, write, commit,
    locations:[{path:"model.ts",line:0,start:16,end:21,symbol:"score"},{path:"caller.ts",line:1,start:22,end:31,symbol:"calculate"}],
    recall: (ids: string[], request: Extract<TrialRequest, {tool:"hindsight"}> = hindsight) => JSON.stringify({request, response:JSON.stringify({results:ids.map(document_id => ({document_id, text:"response-canary"}))})}),
    [Symbol.dispose]() { ledger.close?.(); rmSync(root, {recursive:true, force:true}); },
  };
}
