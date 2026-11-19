// The verify finish (WCCA W1 T19, spec §3.9 and §6.3): the per-run controller dispatch calls at a settled
// finish, at the Claude Stop hook, and at the run's end. A fake hub stands in for the verification.
import { expect, test } from "bun:test";
import { REPORT_FINISH } from "../src/engine/brief-sections";
import type { Claim, RunEnd, Verification } from "../src/engine/verdict";
import { createVerifyFinish, type VerifyFinishCtx } from "../src/engine/verify-finish";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";

const claim = (status: Claim["status"] = "ready"): Claim => ({ status, summary: "did it", ran: [], changed: [], ref: null, risks: [], assumptions: [] });

const ver = (over: Partial<Verification> = {}): Verification => ({
  orderId: "o1", trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [],
  headSha: "aaaaaaa1", envId: "e", startedAt: 0, endedAt: 1, ...over,
});

const failing = (head = "aaaaaaa1"): Verification =>
  ver({ result: "fail", reason: "check failed: test", headSha: head, evidence: [{ kind: "check", name: "test", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, excerpt: "boom" }] });

interface Rig {
  finish: ReturnType<typeof createVerifyFinish>;
  inputs: HubVerifyInput[];
  events: Array<[string, Record<string, unknown>]>;
  state: { claim?: Claim; heads: string[]; skip?: RunEnd; inFlight: boolean; clean: boolean };
}

function rig(results: Array<Verification | (() => Promise<Verification>) | Error>, over: Partial<VerifyFinishCtx> = {}): Rig {
  const state: Rig["state"] = { heads: ["aaaaaaa1"], inFlight: false, clean: true };
  const inputs: HubVerifyInput[] = [];
  const events: Rig["events"] = [];
  let n = 0;
  const hub = {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, reportFinish: true }),
    latestClaim: () => state.claim,
    verify: async (i: HubVerifyInput) => {
      inputs.push(i);
      const r = results[Math.min(n++, results.length - 1)];
      if (r instanceof Error) throw r;
      return typeof r === "function" ? r() : r;
    },
  } as unknown as VerifyHub;
  const ctx: VerifyFinishCtx = {
    order: { id: "o1", folder: "/p", repoFolder: "/p", project: "p", brief: "do it", size: "standard", workKind: "feature", todoId: 7 },
    mode: "enforce", frozen: { kind: "none", why: "no_checks", detail: "" } as never, baseSha: "base", acceptance: [],
    provider: "claude", checkRetries: 2, ...over,
  };
  const finish = createVerifyFinish(ctx, {
    hub, headOf: () => (state.heads.length > 1 ? state.heads.shift() : state.heads[0]), skip: () => state.skip, now: () => 1000,
    event: (kind, data) => events.push([kind, data]), inFlight: () => state.inFlight, treeClean: () => state.clean,
    workClass: "background" as never,
  });
  return { finish, inputs, events, state };
}

test("atSettle: a skip reason closes the run without a report finish or a verification", async () => {
  const r = rig([ver()]);
  r.state.skip = { kind: "no_task_end", why: "plan_held" };
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(r.inputs).toHaveLength(0);
});

test("AC 1.3.1: no claim sends REPORT_FINISH exactly once; a later claim is verified", async () => {
  const r = rig([ver()]);
  expect(await r.finish.atSettle()).toEqual({ brief: REPORT_FINISH, why: "report_missing" });
  expect(await r.finish.atSettle()).toBeUndefined(); // still no claim: no second ask
  r.state.claim = claim();
  expect(await r.finish.atSettle()).toBeUndefined(); // pass → close
  expect(r.inputs).toHaveLength(1);
  expect(r.inputs[0]).toMatchObject({ trigger: "settle", orderId: "o1", todoId: 7, workClass: "background", baseSha: "base" });
  expect(r.events[0]).toEqual(["verify_started", { headSha: "aaaaaaa1", claim: expect.objectContaining({ status: "ready" }) }]);
});

test("AC 1.3.4: a non-success claim closes with no verification", async () => {
  const r = rig([ver()]);
  r.state.claim = claim("failed");
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(r.inputs).toHaveLength(0);
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "failed" });
});

test("AC 1.4.4: a failing check sends failureBrief attempt 1 of 2, then 2 of 2, then closes failed", async () => {
  const r = rig([failing(), failing("bbbbbbb2"), failing("ccccccc3")]);
  r.state.claim = claim();
  const a = await r.finish.atSettle();
  expect(a?.why).toBe("verification_failed");
  expect(a?.brief).toContain("attempt 1 of 2");
  expect(a?.brief).toContain("boom");
  const b = await r.finish.atSettle();
  expect(b?.brief).toContain("attempt 2 of 2");
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(r.inputs).toHaveLength(3);
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "failed", reason: "check failed: test" });
});

test("a worker-fixable blocked result is retried; a policy block is not", async () => {
  const r = rig([ver({ result: "blocked", reason: "uncommitted changes: a.ts" })]);
  r.state.claim = claim();
  expect((await r.finish.atSettle())?.why).toBe("verification_failed");
  const p = rig([ver({ result: "blocked", reason: "no checks declared" })]);
  p.state.claim = claim();
  expect(await p.finish.atSettle()).toBeUndefined();
  const u = rig([ver({ result: "unavailable", reason: "git down" })]);
  u.state.claim = claim();
  expect(await u.finish.atSettle()).toBeUndefined();
  expect((await u.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "blocked", unavailable: true });
});

test("AC 1.4.8: HEAD moved → one more verification at the new HEAD; moving again → stale", async () => {
  const r = rig([ver({ headSha: "aaaaaaa1" }), ver({ headSha: "bbbbbbb2" })]);
  r.state.claim = claim();
  r.state.heads = ["aaaaaaa1", "bbbbbbb2", "ccccccc3"]; // start, after verify 1 (moved), after verify 2 (moved again)
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(r.inputs.map((x) => x.trigger)).toEqual(["settle", "stale"]);
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "stale" });
});

test("a result that ends while a turn is in flight is kept but not acted on", async () => {
  const r = rig([failing()]);
  r.state.claim = claim();
  r.state.inFlight = true;
  expect(await r.finish.atSettle()).toBeUndefined(); // no follow-up although it failed
  expect(r.inputs).toHaveLength(1);
});

test("busy is true while a verification runs", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const r = rig([() => new Promise<Verification>((res) => {
    release = () => res(ver());
    entered();
  })]);
  r.state.claim = claim();
  expect(r.finish.busy()).toBe(false);
  const p = r.finish.atSettle();
  expect(r.finish.busy()).toBe(true);
  await started;
  expect(r.finish.busy()).toBe(true);
  release();
  await p;
  expect(r.finish.busy()).toBe(false);
});

test("a verify that throws fails closed: no follow-up, no pass", async () => {
  const r = rig([new Error("hub down")]);
  r.state.claim = claim();
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(r.finish.busy()).toBe(false);
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "blocked", reason: "not verified" });
});

test("a pass at the head gives ready; the end returns claim, last and head", async () => {
  const r = rig([ver({ evidence: [{ kind: "check", name: "t", source: "engine", ok: true }] })]);
  r.state.claim = claim();
  await r.finish.atSettle();
  const e = (await r.finish.end({ kind: "settled" }));
  expect(e.verdict).toMatchObject({ verdict: "ready", reason: "1 checks passed at aaaaaaa" });
  expect(e.claim?.status).toBe("ready");
  expect(e.last?.result).toBe("pass");
  expect(e.headSha).toBe("aaaaaaa1");
});

test("end: a cut run with a pass at the head and a clean tree keeps the claim; a dirty tree is blocked", async () => {
  const r = rig([ver()]);
  r.state.claim = claim();
  expect((await r.finish.end({ kind: "cut", failure: "stall" })).verdict).toMatchObject({ verdict: "blocked" });
  expect((await r.finish.end({ kind: "no_task_end", why: "delivered" })).verdict).toBeUndefined();
});

// --- the Stop hook (AC 1.6.2 to 1.6.5) ---

const stopCfg = { stopHook: { maxContinues: 2 } };

test("AC 1.6.2: atStop blocks with the failure brief, passes on a pass, skips on background tasks and no success claim", async () => {
  const r = rig([failing(), ver()], stopCfg);
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false })).toBeUndefined(); // no claim
  r.state.claim = claim();
  expect(await r.finish.atStop({ backgroundTasks: 1, stopHookActive: false })).toBeUndefined();
  expect(r.inputs).toHaveLength(0);
  const reason = await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false });
  expect(reason).toContain("attempt 1 of 2");
  expect(reason).toContain("boom");
  expect(r.inputs[0]?.trigger).toBe("stop");
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: true })).toBeUndefined(); // pass
});

test("AC 1.6.3: after maxContinues blocks it lets the turn stop; the settle verification then closes with no follow-up", async () => {
  const r = rig([failing(), failing("bbbbbbb2"), failing("bbbbbbb2")], stopCfg);
  r.state.claim = claim();
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false })).toContain("attempt 1 of 2");
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: true })).toContain("attempt 2 of 2");
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: true })).toBeUndefined();
  expect(r.inputs).toHaveLength(2); // the cap is checked before verifying
  expect(await r.finish.atSettle()).toBeUndefined(); // the Stop hook owns retries: no verification_failed follow-up
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "failed" });
});

test("AC 1.6.4: an internal error returns undefined, records stop_hook_error, and the settle verification fails closed", async () => {
  const r = rig([new Error("boom"), failing()], stopCfg);
  r.state.claim = claim();
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false })).toBeUndefined();
  expect(r.events.find(([k]) => k === "stop_hook_error")?.[1]).toMatchObject({ error: "boom" });
  const s = await r.finish.atSettle();
  expect(s?.why).toBe("verification_failed"); // the hook is broken, so settle keeps its own retries
  expect((await r.finish.end({ kind: "settled" })).verdict?.verdict).not.toBe("ready");
});

test("AC 1.6.5: atSettle passes the same head to the hub, which reuses its cached row (one verify call per trigger)", async () => {
  const r = rig([ver()], stopCfg);
  r.state.claim = claim();
  await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false });
  await r.finish.atSettle();
  expect(r.inputs.map((x) => x.trigger)).toEqual(["stop", "settle"]);
  expect(r.inputs[0]?.claim).toEqual(r.inputs[1]?.claim);
});

// --- observe ---

test("observe: atSettle is undefined at once; end returns the background verification promise", async () => {
  const r = rig([ver({ trigger: "observe" })], { mode: "observe" });
  r.state.claim = claim();
  expect(await r.finish.atSettle()).toBeUndefined();
  expect(await r.finish.atStop({ backgroundTasks: 0, stopHookActive: false })).toBeUndefined();
  expect(r.inputs).toHaveLength(0);
  const e = (await r.finish.end({ kind: "settled" }));
  expect(e.verdict).toBeUndefined();
  const o = await e.observe;
  expect(r.inputs[0]?.trigger).toBe("observe");
  expect(o?.verdict).toMatchObject({ verdict: "ready" });
});

test("observe: no claim → verdict unreported with no verification; no_task_end → nothing", async () => {
  const r = rig([ver()], { mode: "observe" });
  const o = await (await r.finish.end({ kind: "settled" })).observe;
  expect(o?.verdict).toMatchObject({ verdict: "unreported" });
  expect(r.inputs).toHaveLength(0);
  const n = rig([ver()], { mode: "observe" });
  expect((await n.finish.end({ kind: "no_task_end", why: "delivered" })).observe).toBeUndefined();
});

test("observe: a verification that throws resolves with no verdict (never a pass)", async () => {
  const r = rig([new Error("x")], { mode: "observe" });
  r.state.claim = claim();
  const o = await (await r.finish.end({ kind: "settled" })).observe;
  expect(o?.verdict).toMatchObject({ verdict: "blocked" });
});

test("finding 5: a review failure is not a worker task (no follow-up)", async () => {
  const r = rig([ver({ result: "blocked", reason: "review missing" })]);
  r.state.claim = claim();
  expect(await r.finish.atSettle()).toBeUndefined();
});

test("finding 7: a settled success with an unreadable HEAD is blocked + unavailable, never ready", async () => {
  const r = rig([ver()]);
  r.state.claim = claim();
  r.state.heads = [undefined as unknown as string];
  await r.finish.atSettle();
  expect((await r.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("HEAD unreadable"), unavailable: true });
});

test("finding 6: observe pins the end head and tree for the background verification", async () => {
  const r = rig([ver()], { mode: "observe" });
  r.state.claim = claim();
  r.state.heads = ["eeeeeee5"];
  const end = (await r.finish.end({ kind: "settled" }));
  await end.observe;
  expect(r.inputs[0]).toMatchObject({ trigger: "observe", endHead: "eeeeeee5", endClean: true });
});

test("W2 final review: the order's frozen bug flag goes into every verification", async () => {
  const on = rig([ver()], { bug: true });
  on.state.claim = claim();
  await on.finish.atSettle();
  expect(on.inputs[0]?.bug).toBe(true);
  const off = rig([ver()], { bug: false });
  off.state.claim = claim();
  await off.finish.atSettle();
  expect(off.inputs[0]?.bug).toBe(false);
});

// ADR-0115 P1b T12: live items and the done contract.
test("S7.8 the finish verifies with items added during the run", async () => {
  const live = [{ id: "a1", text: "t", kind: "info" as const }];
  const r = rig([ver()], { acceptance: () => live });
  r.state.claim = claim();
  live.push({ id: "a2", text: "late add", kind: "info" });
  await r.finish.atSettle();
  expect(r.inputs[0]!.acceptance.map((i) => i.id)).toEqual(["a1", "a2"]);
});

test("S7.6/S7.7 observe and enforce verdicts with minSize standard; lateCounts", async () => {
  const lateOnly = [{ id: "a2", text: "t", kind: "required-human" as const, origin: "worker" as const, phase: "late" as const }];
  const blocked = ver({ result: "blocked", reason: "no acceptance items agreed before the first code edit" });
  const enforce = rig([blocked], { acceptance: lateOnly, contract: { minSize: "standard", lateCounts: false } });
  enforce.state.claim = claim();
  expect(await enforce.finish.atSettle()).toBeUndefined(); // not worker-fixable: no follow-up
  expect(enforce.inputs[0]!.doneContract).toEqual({ required: true, agreed: 0 });
  expect((await enforce.finish.end({ kind: "settled" })).verdict).toMatchObject({ verdict: "blocked", reason: "no acceptance items agreed before the first code edit" });

  const observe = rig([blocked], { mode: "observe", acceptance: lateOnly, contract: { minSize: "standard", lateCounts: false } });
  observe.state.claim = claim();
  const out = await observe.finish.end({ kind: "settled" });
  expect((await out.observe!).verdict).toMatchObject({ verdict: "blocked" });
  expect(observe.inputs[0]!.doneContract).toEqual({ required: true, agreed: 0 });

  const counts = rig([ver()], { acceptance: lateOnly, contract: { minSize: "standard", lateCounts: true } });
  counts.state.claim = claim();
  await counts.finish.atSettle();
  expect(counts.inputs[0]!.doneContract).toEqual({ required: true, agreed: 1 });

  const big = rig([ver()], { acceptance: lateOnly, contract: { minSize: "big", lateCounts: false } });
  big.state.claim = claim();
  await big.finish.atSettle();
  expect(big.inputs[0]!.doneContract).toEqual({ required: false, agreed: 0 });

  const none = rig([ver()]);
  none.state.claim = claim();
  await none.finish.atSettle();
  expect(none.inputs[0]!.doneContract).toBeUndefined();
});

test("no todo + rule on → the verification is told there is no todo", async () => {
  const r = rig([ver()], { contract: { minSize: "standard", lateCounts: false } });
  r.state.claim = claim();
  const noTodo = rig([ver()], { contract: { minSize: "standard", lateCounts: false }, order: { id: "o1", folder: "/p", repoFolder: "/p", project: "p", brief: "b", size: "standard", workKind: "feature" } });
  noTodo.state.claim = claim();
  await noTodo.finish.atSettle();
  expect(noTodo.inputs[0]!.doneContract).toEqual({ required: true, agreed: 0, noTodo: true });
  await r.finish.atSettle();
  expect(r.inputs[0]!.doneContract).toEqual({ required: true, agreed: 0 });
});
