import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { type Event, type fixture } from "../bench/portfolio/trace";

export type TerminalEvent = Event & { result?: string };
type Input = ReturnType<typeof fixture>;

// A deterministic scripted response, neither a credential nor a real worker.
export function resultFor(id: number, project: string, rank: number): string {
  return createHash("sha256").update(`job-v1:${id}:${project}:${rank}`).digest("hex");
}

/** Validate the committed output of every job against its immutable input, then
 *  reconstruct when that writer slot became available, independently of Go/Bun. */
export function completionSamples(input: Input, events: TerminalEvent[]) {
  assert.equal(events.length,input.length);
  assert.ok(input[0]?.approval && !input.slice(1).some(j=>j.approval));
  const completed = events.map((e,i) => {
    const job = input[i]!;
    assert.equal(e.id,i+1);
    assert.equal(e.project,job.project);
    assert.equal(e.result,resultFor(i+1,job.project,job.rank));
    assert.equal(e.starts.length,1);
    const start=e.starts[0]!, done=e.done;
    assert.ok(Number.isFinite(e.released) && (job.approval ? e.released>0 : e.released===0));
    assert.ok(Number.isFinite(start) && start>=e.released);
    assert.ok(done!==undefined && Number.isFinite(done) && done>=start);
    return {project:e.project, released:e.released, start, done};
  });
  assert.ok(completed.slice(1).filter(e => e.done <= completed[0]!.released).length >= input.length/2,
    "approval arrived before the scheduled wave");
  const readyToDone:number[]=[], releasedToDone:number[]=[];
  const free = new Map<string,number>();
  for (const e of completed.sort((a,b)=>a.start-b.start)) {
    const ready=Math.max(e.released,free.get(e.project)??0);
    assert.ok(e.start>=ready,"overlapping writers");
    readyToDone.push(e.done-ready);
    releasedToDone.push(e.done-e.released);
    free.set(e.project,e.done);
  }
  return {readyToDone,releasedToDone};
}

export function compareCompletion(bun:number|null, candidate:number|null, clean:boolean) {
  const ratio=clean && bun!==null && candidate!==null && Number.isFinite(bun) &&
    Number.isFinite(candidate) && bun>0 && candidate>0 ? bun/candidate : null;
  return {ratio, faster:ratio!==null && ratio>1};
}
