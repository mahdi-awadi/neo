import { expect, test } from "bun:test";
import { createVerifyFinish, type VerifyFinishCtx } from "../src/engine/verify-finish";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Claim, Verification } from "../src/engine/verdict";

const claim: Claim = { status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] };
const HEAD = "a".repeat(40), MOVED = "b".repeat(40);
const verification = (headSha = HEAD): Verification => ({
  orderId: "async-end", trigger: "settle", workKind: "chore", required: ["checks"], result: "pass", reason: "ok",
  evidence: [], findings: [], headSha, envId: "e", startedAt: 0, endedAt: 1,
});
function rig(headOf: () => Promise<string | undefined>, mode: "enforce" | "observe" = "enforce") {
  const inputs: HubVerifyInput[] = [];
  const events: Record<string, unknown>[] = [];
  const hub = {
    cfg: () => DEFAULT_VERIFY_CFG,
    latestClaim: () => claim,
    verify: async (input: HubVerifyInput) => { inputs.push(input); return verification(input.trigger === "stale" ? MOVED : HEAD); },
  } as unknown as VerifyHub;
  const ctx: VerifyFinishCtx = {
    order: { id: "async-end", folder: "/private", repoFolder: "/private", project: "p", brief: "change", size: "quick", workKind: "chore" },
    mode, frozen: { kind: "none", why: "no_checks", detail: "" }, acceptance: [], provider: "claude", checkRetries: 0,
  };
  return {
    inputs, events,
    finish: createVerifyFinish(ctx, { hub, headOf, skip: () => undefined, now: Date.now, event: (_kind, data) => events.push(data), treeClean: () => true }),
  };
}

test("finish awaits asynchronous head reads and rechecks a moved revision", async () => {
  const heads = [HEAD, MOVED, MOVED];
  const r = rig(async () => heads.shift());
  await r.finish.atSettle();
  expect(r.events[0]?.headSha).toBe(HEAD);
  expect(r.inputs.map((input) => input.trigger)).toEqual(["settle", "stale"]);
  expect((await r.finish.end({ kind: "settled" })).verdict?.verdict).toBe("ready");
});

test("end awaits its fresh head and never reports an earlier revision as ready", async () => {
  let readAtEnd = false;
  let release!: (value: string) => void;
  const fresh = new Promise<string>((resolve) => { release = resolve; });
  const r = rig(async () => readAtEnd ? fresh : HEAD);
  await r.finish.atSettle();
  readAtEnd = true;
  let finished = false;
  const pending = Promise.resolve(r.finish.end({ kind: "settled" })).then((result) => { finished = true; return result; });
  await Promise.resolve();
  expect(finished).toBe(false);
  release(MOVED);
  expect((await pending).verdict?.verdict).toBe("stale");
});

test("observe pins the asynchronously read end revision before background verification", async () => {
  const r = rig(async () => MOVED, "observe");
  const end = await r.finish.end({ kind: "settled" });
  await end.observe;
  expect(r.inputs[0]).toMatchObject({ trigger: "observe", endHead: MOVED, endClean: true });
});

test("async unreadable end head cannot produce ready from an earlier pass", async () => {
  let unreadable = false;
  const r = rig(async () => unreadable ? undefined : HEAD);
  await r.finish.atSettle();
  unreadable = true;
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "blocked", unavailable: true });
});
