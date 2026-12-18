// Repeatable dev recovery and a narrow benchmark of the same aggregate query.
// Only generated work is accepted. No paths, accounts or active scheduler inputs.
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../../src/engine/ledger";
import { queueReport } from "../../src/engine/queue-health";
import { vault } from "./vault";

type Policy = {tasks:number; rounds:number; maxRestoreMs:number};
export function recoveryVerdict(equal:boolean, ms:number, limit:number) {
  if (!equal) return "mismatch";
  return ms >= 0 && ms <= limit ? "passed" : "slow";
}
function sample(times:number[]) {
  const sorted = times.toSorted((a,b)=>a-b);
  const percentile = (p:number) => sorted[Math.ceil(p * times.length) - 1]!;
  return { samples: times.length, medianMs: percentile(.5), p90Ms: percentile(.9) };
}

export async function recoveryBenchmark(policy:Policy) {
  if (![policy.tasks,policy.rounds,policy.maxRestoreMs].every(x=>Number.isSafeInteger(x)&&x>0)
      || policy.tasks < 10 || policy.tasks > 10_000 || policy.rounds > 100) throw Error("Invalid rehearsal bounds");
  const root = mkdtempSync(join(tmpdir(),"neo-drill-"));
  const key = join(root,"operator.key"), archive = join(root,"snapshot.neo");
  const source = join(root,"before.db"), dest = join(root,"recovered.db");
  try {
    const before = openLedger(source);
    const now = Date.now();
    for (let i=0;i<policy.tasks;i++) {
      const project = "P" + String(i%10+1).padStart(2,"0");
      before.addTodo({project,folder:"/fixture/"+project,brief:"private synthetic "+i,createdBy:"operator",workClass:"interactive"},
        now - 1_000_000 + i);
    }
    const limits = {now,maxQueued:10,maxAgeMs:900_000};
    // Direct equivalent of the original CLI's queued and retry data path.
    const original = () => {
      const rows = before.listTodos({ statuses:["queued","retry","running","waiting"], limit:10_001 });
      const waiting = rows.filter(t=>t.status==="queued" || t.status==="retry");
      return {queued:waiting.length,oldestMs:waiting.reduce((v,t)=>Math.max(v, now-t.createdAt),0)};
    };
    const aggregate = () => queueReport(before,limits);
    const originalTimes:number[]=[], aggregateTimes:number[]=[];
    for (let i=-3;i<policy.rounds;i++) {
      const readings = [];
      const arms = [{read:original,times:originalTimes},{read:aggregate,times:aggregateTimes}];
      if (i%2) arms.reverse();
      for (const {read,times} of arms) {
        const start = performance.now(), value = read();
        if (i>=0) times.push(performance.now()-start);
        readings.push([value.queued,value.oldestMs]);
      }
      if (JSON.stringify(readings[0])!==JSON.stringify(readings[1])) throw Error("Queue disagreement");
    }
    // Keep the timed query workload unchanged. Exercise every other retained
    // state only during the recovery phase, including a linked pending decision.
    const retry = before.listTodos({statuses:["queued"],limit:1})[0]!;
    before.updateTodo(retry.id, {status:"retry",attempts:1,retryAt:now+60_000});
    const project = "P01", folder = "/fixture/P01";
    const decision = before.openDecision({kind:"decision", project, folder, question:"private synthetic hold"}, now);
    const question = before.decisionById(decision);
    const extra = ["running","waiting","awaiting-acceptance","done","failed","cancelled"] as const;
    for (const status of extra) {
      const row = before.addTodo({project,folder,brief:"private synthetic "+status,createdBy:"operator",workClass:"interactive"}, now);
      before.updateTodo(row.id, {status, startedAt:now, attempts:1,
        ...(status === "waiting" ? {waitingOn:decision} : {})});
    }
    const rows = before.listTodos({});
    const expected = aggregate();
    await vault(["keygen",key]);
    const sealed = await vault(["seal","fixture.dev",key,source,archive]);
    if (!sealed.archiveSha256) throw Error("Missing archive identity");
    const verified = await vault(["verify","fixture.dev",key,archive,sealed.archiveSha256]);
    const later = before.addTodo({project,folder,brief:"after snapshot",createdBy:"operator",workClass:"interactive"}, now+1);
    const started = performance.now();
    const receipt = await vault(["restore","fixture.dev",key,archive,dest,sealed.archiveSha256]);
    const fresh = openLedger(dest,{readonly:true});
    const restored = fresh.listTodos({});
    const measured = queueReport(fresh,limits);
    const states: Record<string,number> = {};
    for (const row of restored) states[row.status] = (states[row.status] ?? 0) + 1;
    const recovery = {
      archiveMatched: verified.published === false && receipt.published === true &&
        verified.archiveSha256 === sealed.archiveSha256 && receipt.archiveSha256 === sealed.archiveSha256,
      decisionMatched: question?.status === "open" && isDeepStrictEqual(question, fresh.decisionById(decision)) &&
        restored.some(row => row.status === "waiting" && row.waitingOn === decision),
      laterWritesExcluded: !fresh.todoById(later.id), states,
    };
    const recoveredExactly = recovery.archiveMatched && recovery.decisionMatched && recovery.laterWritesExcluded &&
      states.queued === policy.tasks-1 && states.retry === 1 && extra.every(status => states[status] === 1) &&
      measured.queued === policy.tasks && isDeepStrictEqual(rows,restored) && isDeepStrictEqual(measured,expected);
    const restoreMs = Math.ceil(performance.now()-started);
    return { version:2, recovery, scope:"frozen synthetic dev ledger", projects:10, policy,
      result:recoveryVerdict(recoveredExactly, restoreMs, policy.maxRestoreMs), recoveredExactly,
      queued:measured.queued, alerts:measured.alerts, owner:measured.owner, restoreMs, snapshotBytes:sealed.bytes,
      measurements:{scope:"warm local queue depth and age query only",original:sample(originalTimes),aggregate:sample(aggregateTimes)} };
  } finally { rmSync(root,{force:true,recursive:true}); }
}
if (import.meta.main) {
  const result = await recoveryBenchmark({tasks:1000,rounds:31,maxRestoreMs:30000});
  console.log(JSON.stringify(result,null,2));
  if (result.result !== "passed") process.exitCode = 1;
}
