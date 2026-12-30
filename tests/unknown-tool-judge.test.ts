// A classifier second opinion on an unknown-tool deny (plan v2 S.3, D6 c): on a loop (an autonomous path whose
// escalations are denied), the governor's "unrecognized tool" escalation may get a Sonnet judge's view. The judge can
// only turn the deny into an operator card, never into an allow; any error, a cap or no card channel keeps the deny.
// Every opinion is recorded (`unknown_tool_judge`), with the operator's answer when a card was raised. Off by default.
import { expect, test } from "bun:test";
import { decide } from "../src/engine/governor";
import { isUnknownToolReason, unknownToolReason } from "../src/engine/governor";
import {
  DEFAULT_UNKNOWN_TOOL_JUDGE_CFG, JUDGE_NO_TOOLS, judgeUnknownTool, readUnknownToolJudgeCfg, unknownToolEscalation, type JudgeOpinion,
} from "../src/engine/unknown-tool-judge";
import { runProjectLoop } from "../src/engine/project-loop";
import { startScheduledLoop, type LoopDef } from "../src/engine/loops";
import { openLedger } from "../src/engine/ledger";
import type { NeoConfig } from "../src/config";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";

const ON = { ...DEFAULT_UNKNOWN_TOOL_JUDGE_CFG, enabled: true };
const call = { tool: "mcp__foreign__frob", input: { x: 1 } };
const reason = unknownToolReason("mcp__foreign__frob");

test("UJ.1 the reason builder and its recogniser: the governor's own text, never a combined one", () => {
  const v = decide("mcp__foreign__frob", { x: 1 }, { folder: "/home/gold", outOfFolderWrites: "allow" }) as { escalate: string };
  expect(v.escalate).toBe(reason);
  expect(isUnknownToolReason(reason, "mcp__foreign__frob")).toBe(true);
  expect(isUnknownToolReason(`${reason}\n\nAlso: something`, "mcp__foreign__frob")).toBe(false);
  expect(isUnknownToolReason(unknownToolReason("Other"), "mcp__foreign__frob")).toBe(false);
  expect(isUnknownToolReason("risky shell command: rm -rf x", "Bash")).toBe(false);
});

test("UJ.2 config: off by default, Sonnet, a per-run cap; bad values keep defaults", () => {
  expect(DEFAULT_UNKNOWN_TOOL_JUDGE_CFG).toEqual({ enabled: false, model: "sonnet", maxPerRun: 3, inputChars: 2000 });
  const w: string[] = [];
  expect(readUnknownToolJudgeCfg({ enabled: true, maxPerRun: 5 }, (m) => w.push(m))).toEqual({ ...DEFAULT_UNKNOWN_TOOL_JUDGE_CFG, enabled: true, maxPerRun: 5 });
  expect(readUnknownToolJudgeCfg({ enabled: "yes", maxPerRun: -1, model: "", inputChars: 0 }, (m) => w.push(m))).toEqual(DEFAULT_UNKNOWN_TOOL_JUDGE_CFG);
  expect(w.length).toBe(4);
});

function recorder() {
  const rows: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return { rows, record: (kind: string, data: Record<string, unknown>) => void rows.push({ kind, data }) };
}

test("UJ.3 off, another reason, or customer work: plain deny, no judge", async () => {
  let judged = 0;
  const judge = async (): Promise<JudgeOpinion> => (judged++, "card");
  const r = recorder();
  const ask = async () => "allow" as const;
  expect(await unknownToolEscalation({ cfg: DEFAULT_UNKNOWN_TOOL_JUDGE_CFG, customer: false, judge, ask, record: r.record })(reason, undefined, call)).toBe("deny");
  expect(await unknownToolEscalation({ cfg: ON, customer: false, judge, ask, record: r.record })("risky shell command: rm x", undefined, { tool: "Bash", input: {} })).toBe("deny");
  expect(await unknownToolEscalation({ cfg: ON, customer: true, judge, ask, record: r.record })(reason, undefined, call)).toBe("deny");
  expect(await unknownToolEscalation({ cfg: ON, customer: false, judge, ask, record: r.record })(reason, undefined, undefined)).toBe("deny");
  expect(judged).toBe(0);
  expect(r.rows).toEqual([]);
});

test("UJ.4 the judge agrees: deny, recorded; it says ask: a card, and the operator's answer decides and is recorded", async () => {
  const r = recorder();
  let asked = 0;
  const agree = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => "agree", ask: async () => (asked++, "allow"), record: r.record });
  expect(await agree(reason, undefined, call)).toBe("deny");
  expect(asked).toBe(0);
  const card = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => "card", ask: async () => (asked++, "allow"), record: r.record });
  expect(await card(reason, undefined, call)).toBe("allow");
  const cardDeny = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => "card", ask: async () => (asked++, "deny"), record: r.record });
  expect(await cardDeny(reason, undefined, call)).toBe("deny");
  expect(asked).toBe(2);
  expect(r.rows).toEqual([
    { kind: "unknown_tool_judge", data: { tool: call.tool, opinion: "agree" } },
    { kind: "unknown_tool_judge", data: { tool: call.tool, opinion: "card", operator: "allow" } },
    { kind: "unknown_tool_judge", data: { tool: call.tool, opinion: "card", operator: "deny" } },
  ]);
});

test("UJ.5 an error, no card channel, or the per-run cap keeps the deny", async () => {
  const r = recorder();
  const boom = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => { throw new Error("x"); }, ask: async () => "allow", record: r.record });
  expect(await boom(reason, undefined, call)).toBe("deny");
  const noChannel = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => "card", record: r.record });
  expect(await noChannel(reason, undefined, call)).toBe("deny");
  let judged = 0;
  const capped = unknownToolEscalation({ cfg: { ...ON, maxPerRun: 2 }, customer: false, judge: async () => (judged++, "agree"), ask: async () => "allow", record: r.record });
  for (let i = 0; i < 4; i++) expect(await capped(reason, undefined, call)).toBe("deny");
  expect(judged).toBe(2);
  expect(r.rows.map((x) => x.data.opinion)).toEqual(["error", "no_channel", "agree", "agree", "capped", "capped"]);
});

test("UJ.6 the judge run: zero tools, no MCP, the configured model, the call text capped; only a last line ASK is a card", async () => {
  const seen: Array<{ order: Order; deps?: RunDeps }> = [];
  const runWith = (summary: string) => (async (order: Order, _h: RunHandlers, deps?: RunDeps): Promise<RunResult> => {
    seen.push({ order, ...(deps ? { deps } : {}) });
    return { ok: true, sessionId: "j", summary, costUsd: 0 };
  }) as never;
  const big = { tool: "mcp__foreign__frob", input: { blob: "y".repeat(10_000) } };
  expect(await judgeUnknownTool(big, { cfg: ON, run: runWith("thinking...\nASK"), runDeps: { model: "sonnet" }, folder: "/home/gold" })).toBe("card");
  expect(await judgeUnknownTool(big, { cfg: ON, run: runWith("DENY"), runDeps: {}, folder: "/home/gold" })).toBe("agree");
  expect(await judgeUnknownTool(big, { cfg: ON, run: runWith("I would ASK but\nDENY"), runDeps: {}, folder: "/home/gold" })).toBe("agree");
  expect(await judgeUnknownTool(big, { cfg: ON, run: (async () => { throw new Error("down"); }) as never, runDeps: {}, folder: "/home/gold" })).toBe("agree");
  const d = seen[0]!.deps!;
  for (const t of ["Bash", "Write", "Edit", "Read", "Glob", "Grep", "WebFetch", "Task", "Agent"]) expect(d.disallowedTools).toContain(t);
  expect(JUDGE_NO_TOOLS).toContain("Read");
  expect(d.mcpServers).toEqual({});
  expect(d.model).toBe("sonnet");
  expect(seen[0]!.order.task.length).toBeLessThan(ON.inputChars + 2000);
  expect(seen[0]!.order.task).toContain("mcp__foreign__frob");
});

const GOAL = { kind: "command" as const, command: ["false"] };
const result = (id: string): RunResult => ({ ok: true, sessionId: id, summary: "", costUsd: 0 });

test("UJ.7 a loop's escalation goes through the second opinion when it is on; the default stays a plain deny", async () => {
  const answers: string[] = [];
  const run = (async (_o: Order, h: RunHandlers) => {
    answers.push(await h.onEscalation(reason, undefined, call));
    return result("s");
  }) as never;
  await runProjectLoop({ folder: "/p", prompt: "x", goal: GOAL, bounds: { maxIterations: 1 } }, { run, check: async () => ({ met: false, detail: "" }) });
  expect(answers).toEqual(["deny"]);
  let asked = 0;
  const onEscalation = unknownToolEscalation({ cfg: ON, customer: false, judge: async () => "card", ask: async () => (asked++, "allow"), record: () => {} });
  await runProjectLoop({ folder: "/p", prompt: "x", goal: GOAL, bounds: { maxIterations: 1 }, onEscalation }, { run, check: async () => ({ met: false, detail: "" }) });
  expect(answers).toEqual(["deny", "allow"]);
  expect(asked).toBe(1);
});

test("UJ.8 a scheduled loop with the knob on records the opinion in the ledger and raises the card through askApproval", async () => {
  const ledger = openLedger(":memory:");
  const loop: LoopDef = { name: "uj", usage: "/loop uj", summary: "s", folder: "/p/gold", prompt: "go", goal: GOAL, trigger: { kind: "manual" }, bounds: { maxIterations: 1 } };
  const answers: string[] = [];
  const judgeDeps: Array<RunDeps | undefined> = [];
  const run = (async (o: Order, h: RunHandlers, d?: RunDeps) => {
    if (o.task.includes("UNKNOWN-TOOL-JUDGE")) return (judgeDeps.push(d), { ok: true, sessionId: "j", summary: "ASK", costUsd: 0 });
    answers.push(await h.onEscalation(reason, undefined, call));
    return result("s");
  }) as never;
  const cards: string[] = [];
  const cfg = { workers: {}, workerEnv: {}, unknownToolJudge: ON } as unknown as NeoConfig;
  await startScheduledLoop(loop, {
    chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }), cfg, store: ledger,
    askApproval: async (r: string) => (cards.push(r), "deny"),
  } as never);
  expect(answers).toEqual(["deny"]);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toContain("mcp__foreign__frob");
  const ev = ledger.listEvents?.({ kind: "unknown_tool_judge" }) ?? [];
  expect(JSON.stringify(ev)).toContain('"opinion":"card"');
  // The judge run is booked as a judge run of this loop.
  expect(judgeDeps[0]?.spend?.labels).toMatchObject({ source: "judge", workClass: "background", folder: "/p/gold" });
});

test("loading inbox actions first initializes the judge with every tainted-brief restriction", () => {
  // A warm module cache can hide an import cycle between ingress and the judge.
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
    await import("./src/engine/inbox-actions");
    const { TAINTED_DISALLOWED_TOOLS } = await import("./src/engine/ingress");
    const { JUDGE_NO_TOOLS } = await import("./src/engine/unknown-tool-judge");
    if (!TAINTED_DISALLOWED_TOOLS.every(tool => JUDGE_NO_TOOLS.includes(tool))) process.exit(1);
  `], { cwd: import.meta.dir + "/..", env: { PATH: process.env.PATH } });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
});
