// Plan P2 2.1: wait without polling. The waiting sentence leaves the shared rules block and becomes one line per SDK
// (Claude: end the turn, the session wakes; Codex: today's bounded poll), behind `briefs.waitRule` (default "poll" =
// today's bytes). A hint on the Nth `sleep` poll in a row (`briefs.sleepPollHintAfter`). No model call.
import { test, expect } from "bun:test";
import { readBriefsCfg } from "../src/engine/efficiency-cfg";
import {
  ALIVE_PARAGRAPH, QUICK_ALIVE_PARAGRAPH, WAIT_LINE_CLAUDE, WAIT_LINE_CODEX, quickAliveParagraph, standingRulesBlock, waitLine,
} from "../src/engine/standing-rules";
import { assembleBrief, orderBody, sizedBrief } from "../src/engine/brief-sections";
import { rulesHash } from "../src/engine/dispatch";
import { createSleepPollWatch, isSleepPoll } from "../src/engine/sleep-poll";
import { profileDeps } from "../src/engine/worker-profile";
import { buildGovernorHook } from "../src/engine/session-runner";

test("config: waitRule defaults to poll, sleepPollHintAfter to 3; bad values keep the defaults", () => {
  expect(readBriefsCfg(undefined)).toEqual({ carrier: "brief", excludeDynamicSections: true, waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true });
  expect(readBriefsCfg({ waitRule: "per-provider", sleepPollHintAfter: 0 })).toMatchObject({ waitRule: "per-provider", sleepPollHintAfter: 0 });
  expect(readBriefsCfg({ waitRule: "wake", sleepPollHintAfter: -2 })).toMatchObject({ waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true });
});

test("knob off: every rules text is today's, byte for byte", () => {
  expect(standingRulesBlock({})).toBe(standingRulesBlock());
  expect(standingRulesBlock()).toContain(ALIVE_PARAGRAPH.trimEnd());
  expect(quickAliveParagraph()).toBe(QUICK_ALIVE_PARAGRAPH);
  for (const size of ["quick", "standard", "big"] as const) {
    expect(sizedBrief(size, "T", {})).toBe(sizedBrief(size, "T"));
    expect(orderBody(size, "T", {})).toBe(orderBody(size, "T"));
  }
  expect(rulesHash({})).toBe(rulesHash());
});

test("knob on: the shared block holds no waiting sentence and is the same for both SDKs", () => {
  const claude = standingRulesBlock({ wait: "claude" });
  const codex = standingRulesBlock({ wait: "codex" });
  expect(claude).toBe(codex);
  expect(claude).not.toContain("POLL");
  expect(claude).not.toContain("never end your turn");
  expect(claude).toContain("run_in_background");
  expect(rulesHash({ wait: "claude" })).toBe(rulesHash({ wait: "codex" }));
  expect(rulesHash({ wait: "claude" })).not.toBe(rulesHash());
});

test("knob on: one waiting line per SDK; Claude ends the turn and never polls, Codex keeps the bounded poll", () => {
  expect(waitLine("claude")).toBe(WAIT_LINE_CLAUDE);
  expect(waitLine("codex")).toBe(WAIT_LINE_CODEX);
  expect(WAIT_LINE_CLAUDE).toContain("end your turn");
  expect(WAIT_LINE_CLAUDE).not.toContain("POLL");
  expect(WAIT_LINE_CLAUDE).not.toContain("never end your turn");
  expect(WAIT_LINE_CODEX).toContain("under 90 s");
  for (const size of ["quick", "standard", "big"] as const) {
    const c = sizedBrief(size, "T", { wait: "claude" });
    expect(c).toContain(size === "quick" ? "end your turn" : WAIT_LINE_CLAUDE);
    expect(c).not.toContain("POLL");
    expect(c.endsWith("T")).toBe(true);
    const x = sizedBrief(size, "T", { wait: "codex" });
    expect(x).toContain(size === "quick" ? "poll" : WAIT_LINE_CODEX);
  }
  // The system carrier: the block (no waiting line) in the system prompt, the provider's line in the body.
  const sys = assembleBrief({ size: "big", task: "T" }, "system", "claude", { wait: "claude" });
  expect(sys.systemAppend).toBe(standingRulesBlock({ wait: "claude" }));
  expect(sys.prompt).toContain(WAIT_LINE_CLAUDE);
  const cx = assembleBrief({ size: "standard", task: "T" }, "system", "codex", { wait: "codex" });
  expect(cx.prompt).toContain(WAIT_LINE_CODEX);
  expect(cx.prompt.startsWith(standingRulesBlock({ wait: "codex" }))).toBe(true);
});

test("isSleepPoll: a shell call that starts with sleep N", () => {
  for (const c of ["sleep 60", "sleep 30 && tail -5 log", "  sleep 2.5; cat out", "sleep 1m || true"]) expect(isSleepPoll(c)).toBe(true);
  for (const c of ["echo sleep 5", "bun test", "sleeper 5", "sleep", "sleep abc"]) expect(isSleepPoll(c)).toBe(false);
});

test("sleep-poll watch: a hint on the Nth poll in a row per agent; any other call resets; 0 never hints", () => {
  const w = createSleepPollWatch(3);
  const poll = { command: "sleep 30 && cat log" };
  expect(w.onCall("main", "Bash", poll)).toBeUndefined();
  expect(w.onCall("main", "Bash", poll)).toBeUndefined();
  expect(w.onCall("helper", "Bash", poll)).toBeUndefined();
  const hint = w.onCall("main", "Bash", poll);
  expect(hint).toContain("end your turn");
  expect(w.onCall("main", "Bash", poll)).toBeUndefined();
  expect(w.onCall("main", "Read", { file_path: "x" })).toBeUndefined();
  expect(w.onCall("main", "Bash", poll)).toBeUndefined();
  expect(w.onCall("main", "Bash", poll)).toBeUndefined();
  expect(w.onCall("main", "Bash", poll)).toBe(hint);
  const off = createSleepPollWatch(0);
  for (let i = 0; i < 6; i++) expect(off.onCall("main", "Bash", poll)).toBeUndefined();
});

const base = {
  providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
  workers: { company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
  workerEnv: {},
};

test("profileDeps: the hint threshold reaches a Claude run only with waitRule per-provider", () => {
  expect(profileDeps({ ...base, briefs: readBriefsCfg(undefined) }, "dispatch").sleepPollHintAfter).toBeUndefined();
  expect(profileDeps({ ...base, briefs: readBriefsCfg({ waitRule: "per-provider" }) }, "dispatch").sleepPollHintAfter).toBe(3);
  expect(profileDeps({ ...base, briefs: readBriefsCfg({ waitRule: "per-provider", sleepPollHintAfter: 0 }) }, "loop").sleepPollHintAfter).toBeUndefined();
});

test("governor hook: the hint rides as additionalContext on the allowed call and never changes the verdict", async () => {
  const pre = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/p" });
  const sig = { signal: new AbortController().signal };
  const hook = buildGovernorHook("/home/p", "allow", undefined, undefined, undefined, undefined, { sleepPolls: createSleepPollWatch(2) });
  const a = (await hook(pre("sleep 30 && cat log") as never, "t1", sig)) as { hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string; updatedInput?: { command?: string } } };
  expect(a.hookSpecificOutput?.additionalContext).toBeUndefined();
  const b = (await hook(pre("sleep 30 && cat log") as never, "t2", sig)) as typeof a;
  expect(b.hookSpecificOutput?.permissionDecision).toBeUndefined();
  expect(b.hookSpecificOutput?.additionalContext).toContain("end your turn");
  expect(b.hookSpecificOutput?.updatedInput?.command).toContain("sleep 30");
  // Without the watch the hook is today's.
  const plain = buildGovernorHook("/home/p", "allow");
  for (let i = 0; i < 4; i++) {
    const o = (await plain(pre("sleep 30") as never, `p${i}`, sig)) as typeof a;
    expect(o.hookSpecificOutput?.additionalContext).toBeUndefined();
  }
});

test("the hint: main thread only (a helper's polls are not counted), and only on the dispatch and loop paths", async () => {
  const sig = { signal: new AbortController().signal };
  const hook = buildGovernorHook("/home/p", "allow", undefined, undefined, undefined, undefined, { sleepPolls: createSleepPollWatch(1) });
  const helper = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "sleep 5" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/p", agent_id: "a1" };
  const o = (await hook(helper as never, "h1", sig)) as { hookSpecificOutput?: { additionalContext?: string } };
  expect(o.hookSpecificOutput?.additionalContext).toBeUndefined();
  const on = { ...base, briefs: readBriefsCfg({ waitRule: "per-provider" }) };
  expect(profileDeps(on, "loop").sleepPollHintAfter).toBe(3);
  expect(profileDeps(on, "secretary").sleepPollHintAfter).toBeUndefined();
  expect(profileDeps(on, "project").sleepPollHintAfter).toBeUndefined();
  expect(profileDeps(on, "dispatch", { sleepPollHintAfter: 0 }).sleepPollHintAfter).toBe(0);
});
