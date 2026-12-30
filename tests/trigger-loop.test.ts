// N27. Signed event to the real loop fire controller, with a stubbed worker and goal.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { NATIVE_KEY } from "../src/engine/native-lock";
import { launchTriggeredLoop, type LoopDef, type ScheduledLoopDeps } from "../src/engine/loops";
import { handleTrigger, readTriggersCfg, type TriggerDeps } from "../src/engine/triggers";

const tokens = { input: 15, output: 5, cacheRead: 0, cacheCreation: 0 };
function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "neo-hook-goal-"));
  const ledger = openLedger(":memory:");
  const now = () => 1_000_000;
  const loop: LoopDef = {
    name: "fix-ci", usage: "/loop fix-ci", summary: "Check the project tests", folder, prompt: "Investigate the failing test",
    goal: { kind: "command", command: ["true"] }, trigger: { kind: "manual" }, observe: true,
    bounds: { maxIterations: 1, maxTokens: 20, dailyTokens: 50 },
  };
  ledger.saveLoopDef(loop.name, JSON.stringify(loop));
  const secret = crypto.randomUUID();
  const cfg = readTriggersCfg({ enabled: true, list: [{
    name: "ci", kind: "github", secretEnv: "FIXTURE", repos: ["acme/sample"], events: ["ci_failed"], action: { loop: loop.name },
  }] });
  const calls = { checks: 0, workers: 0, hold: false, instructions: "", alerts: [] as string[] };
  const config = loadConfig(folder);
  config.workers.loop.skills = ["ci-review"];
  config.loops!.quietAlertAfter = 2;
  const run: ScheduledLoopDeps["run"] = async (order, handlers, options) => {
    calls.workers++;
    calls.instructions = order.task;
    expect(options?.disallowedTools).toContain("Write");
    expect(options?.skills).toEqual(["ci-review"]);
    expect(await handlers.onEscalation("push")).toBe("deny");
    return { ok: true, summary: "", sessionId: "simulated", costUsd: 0, tokens };
  };
  const hooks: TriggerDeps = {
    cfg: () => cfg, env: () => secret, store: ledger, now,
    fileTodo: async () => { throw Error("unexpected todo"); },
    record: (kind, data) => ledger.recordEvent(kind, { data, at: now() }),
    startLoop: (name) => launchTriggeredLoop(name, {
      chatId: -1, reply: () => {}, alert: (text) => { calls.alerts.push(text); }, store: ledger, now,
      cfg: config, shouldStop: () => calls.hold, run,
      check: async () => { calls.checks++; return { met: false, detail: "still red" }; },
    }),
  };
  const post = (id: number, forged = false) => {
    const body = JSON.stringify({
      action: "completed", repository: { full_name: "acme/sample" },
      workflow_run: { id, conclusion: "failure", head_repository: { full_name: "acme/sample" }, name: "UNTRUSTED" },
      prompt: "UNTRUSTED", observe: false, skills: ["all"], maxTokens: 99999,
    });
    const sig = createHmac("sha256", forged ? "wrong" : secret).update(body).digest("hex");
    return handleTrigger(new Request("http://fixture/hooks/ci", { method: "POST", body, headers: {
      "x-github-delivery": "delivery-" + id, "x-github-event": "workflow_run", "x-hub-signature-256": "sha256=" + sig,
    } }), "ci", hooks);
  };
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const row = ledger.lastLoopRun(loop.name);
      if (row?.endedAt !== undefined && row.outcome !== "error") return;
      await Bun.sleep(5);
    }
    throw Error("loop did not settle");
  };
  return { ledger, calls, loop, post, settled };
}

test("signed events honor suspension and reserve before even a goal check, and can retry when released", async () => {
  const { calls, post, ledger, loop, settled } = fixture();
  expect((await post(1, true)).status).toBe(401);
  calls.hold = true;
  expect((await post(1)).status).toBe(503);
  calls.hold = false;
  ledger.setEnabled(loop.name, false);
  expect((await post(1)).status).toBe(503);
  expect(calls.checks + calls.workers).toBe(0);
  expect(ledger.listEvents({ kind: "trigger_failed" })).toHaveLength(2);
  ledger.setEnabled(loop.name, true);
  expect((await post(1)).status).toBe(202);
  await settled();
  expect((await post(1)).status).toBe(200);
  expect(calls.workers).toBe(1);
  expect(calls.instructions).not.toContain("UNTRUSTED");
  expect(ledger.lastLoopRun(loop.name)).toMatchObject({ how: "scheduled", mode: "worker", observe: true, totalTokens: 20 });
});

test("the deterministic gate skips the worker and judge when the project has nothing new", async () => {
  const { ledger, loop, post, settled, calls } = fixture();
  ledger.saveLoopDef(loop.name, JSON.stringify({ ...loop, gate: { kind: "command", command: ["true"] } }));
  expect((await post(1)).status).toBe(202);
  await settled();
  expect(ledger.lastLoopRun(loop.name)).toMatchObject({ outcome: "gated", totalTokens: 0 });
  expect(calls.checks + calls.workers).toBe(0);
});

test("a signed event cannot run even a gate command in a checkout reserved for native work", async () => {
  const { ledger, loop, post, calls } = fixture();
  ledger.saveLoopDef(loop.name, JSON.stringify({ ...loop, gate: { kind: "command", command: ["true"] } }));
  ledger.setMeta(NATIVE_KEY, [{ folder: loop.folder }], 10);
  expect((await post(1)).status).toBe(503);
  expect(calls.checks + calls.workers).toBe(0);
  expect(ledger.lastLoopRun(loop.name)).toBeUndefined();
  expect(ledger.listEvents({ kind: "trigger_failed" })[0]?.data?.result).toContain("native");
});

test("two silent failures give one actionable alert, then an over-budget allocation is held before the worker", async () => {
  const { ledger, loop, post, settled, calls } = fixture();
  expect((await post(1)).status).toBe(202);
  await settled();
  expect((await post(2)).status).toBe(202);
  await settled();
  expect(calls.alerts).toHaveLength(1);
  expect(calls.alerts[0]).toContain("/loop fix-ci off");
  const previousChecks = calls.checks;
  expect((await post(3)).status).toBe(503);
  expect(calls.checks).toBe(previousChecks);
  expect(calls.workers).toBe(2);
  expect(ledger.listEvents({ kind: "trigger_failed" })[0]?.data?.result).toContain("budget");
  expect(ledger.loopDaySpend(loop.name, 0)).toEqual({ fires: 2, tokens: 40 });
});
