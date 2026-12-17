import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { projectReversal } from "./reverse";

function snapshot(terminal: boolean) {
  const event = (i: number, State: string) => ({
    Epoch: State === "queued" ? 0 : 1, Key: "job-0-"+i, Project: "P01", State, Reason: "",
  });
  const wave = [event(0,"queued"),event(1,"queued"),event(2,"queued"),event(0,"running"),event(0,"done"),
    event(1,"running"),event(1,"executing"),event(1,"reconcile"),event(1,"done")];
  if (terminal) wave.push(event(2,"running"),event(2,"done"));
  return { Version:1, Active:terminal?1:0, Run:"trial", Owner:terminal?"legacy":"go", Generation:terminal?3:2,
    Cursor:wave.length, Depth:terminal?{done:3}:{done:2,queued:1},
    Rows:[0,1,2].map(i=>({...event(i,terminal||i!==2?"done":"queued"),ID:i+1,Max:3,ReadyAt:1000,Receipt:i===1})),
    Events:wave.map((e,i)=>({Seq:i+1,...e})) };
}
const digest = (x:unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

test("restore the frozen projection once and apply only the committed reversal delta", () => {
  const frozen=snapshot(false), final=snapshot(true);
  const proof=projectReversal(1,frozen,final,digest(frozen),digest(final));
  expect(proof).toMatchObject({frozenDone:2, finalDone:3, receipts:1, updates:1, dispatches:0, repeatedUpdates:0});
});

test("reject missing or crossing effects, replayed cursors, changed prefixes and ambiguous owner", () => {
  for (const mutate of [
    (s:ReturnType<typeof snapshot>)=>{s.Rows[1]!.Receipt=false;},
    (s:ReturnType<typeof snapshot>)=>{s.Rows[0]!.Project="P02";},
    (s:ReturnType<typeof snapshot>)=>{s.Events[1]!.Seq=1;},
    (s:ReturnType<typeof snapshot>)=>{s.Events[0]!.State="done";},
    (s:ReturnType<typeof snapshot>)=>{s.Active=0;},
    (s:ReturnType<typeof snapshot>)=>{s.Rows[0]!.State="reconcile";},
    (s:ReturnType<typeof snapshot>)=>{s.Rows[0]!.ID=s.Rows[2]!.ID;},
  ]) {
    const frozen=snapshot(false), final=snapshot(true);
    mutate(final);
    expect(()=>projectReversal(1,frozen,final,digest(frozen),digest(final))).toThrow();
  }
  const frozen=snapshot(false), final=snapshot(true);
  expect(()=>projectReversal(1,frozen,final,digest(final),digest(final))).toThrow();
});
