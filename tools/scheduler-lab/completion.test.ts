import { describe, test, expect } from "bun:test";
import { exercise } from "../bench/portfolio/worker";
import { fixture } from "../bench/portfolio/trace";
import { completionSamples, resultFor, type TerminalEvent, compareCompletion } from "./completion";

function trace() {
  // Two slots. The held P01 job becomes eligible at 7, after the P01 slot freed at 5.
  const input = [
    {project:"P01", approval:true, rank:2}, { project:"P02", approval:false, rank:7 },
    {project:"P01", approval:false, rank:1},
  ];
  const events: TerminalEvent[] = [
    {id:1, project:"P01", released:7, starts:[8], done:10},
    {id:2, project:"P02", released:0, starts:[1], done:6},
    {id:3, project:"P01", released:0, starts:[2], done:5},
  ];
  events.forEach((e,i) => e.result=resultFor(e.id,e.project,input[i]!.rank));
  return { input, events };
}

describe("the common worker result boundary", () => {
  test("exclude the preceding writer and the approval wait, include completion", () => {
    const { input, events } = trace();
    expect(events[1]!.result).toBe("2538fa61c7ebd612fa70c5d3b95187efc58d8726f8d3b912d1047beee35bdaa4");
    const { readyToDone, releasedToDone } = completionSamples(input, events);
    expect(readyToDone.sort()).toEqual([3,5,6]);
    expect(releasedToDone.sort()).toEqual([3,5,6]);
    events[0]!.released=6;
    expect(completionSamples(input,events).readyToDone.sort()).toEqual([4,5,6]);
    input.push({project:"P02", approval:false, rank:3});
    events.push({id:4, project:"P02", released:0, starts:[7], done:9, result:resultFor(4,"P02",3)});
    const queued = completionSamples(input,events);
    expect(queued.readyToDone).toEqual([6,5,3,4]);
    expect(queued.releasedToDone).toEqual([6,5,9,4]);
  });
  test("the verdict cannot pass on incomplete, mismatched or overlapped traces", () => {
    const changes: ((e: TerminalEvent[])=>void)[] = [
      e=>{ e[0]!.result=e[1]!.result; }, e=>{ e[0]!.released=0; },
      e=>{ e[2]!.done=8; }, e=>{ e[2]!.done=NaN; }, e=>{ e[1]!.id=3; },
      e=>{ e[0]!.released=1; }, e=>{ e[0]!.starts=[6]; }, e=>{ e[0]!.starts.push(9); },
      e=>{ e.pop(); }, e=>{ delete e[0]!.done; }, e=>{ e[0]!.project="P02"; },
    ];
    for (const change of changes) {
      const { input, events } = trace();
      change(events);
      expect(()=>completionSamples(input,events)).toThrow();
    }
    expect(compareCompletion(6,3,false)).toEqual({ratio:null, faster:false});
    expect(compareCompletion(6,0,true)).toEqual({ratio:null, faster:false});
    expect(compareCompletion(6,3,true)).toEqual({ratio:2, faster:true});
    expect(compareCompletion(6,6,true)).toEqual({ratio:1, faster:false});
  });
  test("the benchmark records the persisted Bun result for each real queue completion", async () => {
    const input = fixture(3, 9, 18);
    const run = await exercise(input,"folder",{onDisk:true, script:resultFor});
    expect(run.admitted).toBe(input.length);
    expect(completionSamples(input,run.events).readyToDone).toHaveLength(input.length);
    expect(run.events.every(e=>e.done!<=run.elapsedMs)).toBe(true);
  });
});
