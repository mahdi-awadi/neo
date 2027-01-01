// GitHub #19: identical waits asked for in one batch run once. The commands are the ones worker #2387 sent (1 Jan 2027).
import { expect, test } from "bun:test";
import { buildGovernorHook, startOrder } from "../src/engine/session-runner";
import { createShellFolderLog } from "../src/engine/shell-folder";
import { createDuplicateWaits, waitKey } from "../src/engine/duplicate-wait";

const DIR = ".git/neo-2383-followup-evidence";
const SLEEP_POLL = `sleep 89; grep -c '(fail)' ${DIR}/verify.test.log; ls ${DIR}/verify.status 2>/dev/null`;
const COND = `until [ -f ${DIR}/verify.status ] || [ $SECONDS -ge 89 ]; do sleep 5; done`;
const LOOP = `cd /home/neo; ${COND}; cat ${DIR}/verify.status 2>/dev/null; wc -l < ${DIR}/verify.test.log`;
const LOOP_VARIANT = `${LOOP}; uptime`;
const PENDING_POLL = `cd /home/neo; sleep 88; d=${DIR}; date -u +%T; wc -l < $d/verify.test.log; test -f $d/verify.status && cat $d/verify.status || echo pending`;

const sig = { signal: new AbortController().signal };
const pre = (command: string, id: string, agent?: string, cwd = "/home/p") =>
  ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: id, session_id: "s", transcript_path: "", cwd, ...(agent ? { agent_id: agent } : {}) }) as never;

function rig() {
  const events: Array<{ toolUseId: string; sameAs: string }> = [];
  const waits = createDuplicateWaits({ onDuplicate: (e) => events.push(e) });
  const hook = buildGovernorHook("/home/p", "allow", undefined, undefined, undefined, undefined, { waits, shells: createShellFolderLog() });
  const ask = async (command: string, id: string, agent?: string, cwd?: string) => {
    const o = (await hook(pre(command, id, agent, cwd), id, sig)) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return o.hookSpecificOutput?.permissionDecision === "deny" ? o.hookSpecificOutput.permissionDecisionReason! : "runs";
  };
  return { waits, events, ask };
}

test("eight concurrent identical waits run once; the others name the one to read", async () => {
  const r = rig();
  const ids = Array.from({ length: 8 }, (_, i) => `w${i}`);
  for (const id of ids) r.waits.onToolUse(id);
  const out = await Promise.all(ids.map((id) => r.ask(SLEEP_POLL, id)));
  expect(out.filter((o) => o === "runs")).toHaveLength(1);
  expect(out[7]).toContain("w0");
  expect(out[7]).toContain("still pending");
  expect(r.events).toHaveLength(7);
  expect(r.events[0]).toEqual({ toolUseId: "w1", sameAs: "w0" });
});

test("a batch the CLI runs one after another still waits once", async () => {
  const r = rig();
  for (const id of ["a", "b", "c"]) r.waits.onToolUse(id);
  expect(await r.ask(LOOP_VARIANT, "a")).toBe("runs");
  r.waits.onToolResult("a", false, "105");
  expect(await r.ask(LOOP, "b")).toContain("a");
  r.waits.onToolResult("b", true, "denied");
  expect(await r.ask(LOOP, "c")).toContain("a");
});

test("a new wait asked for after the result runs, also when the hook speaks before the stream", async () => {
  const r = rig();
  r.waits.onToolUse("a");
  expect(await r.ask(PENDING_POLL, "a")).toBe("runs");
  r.waits.onToolResult("a", false, "pending");
  expect(await r.ask(PENDING_POLL, "b")).toBe("runs");
  r.waits.onToolUse("b");
  expect(await r.ask(PENDING_POLL, "c")).not.toBe("runs");
});

test("a wait that was killed or refused does not stand for the others; a plain nonzero exit does", async () => {
  for (const text of ["Exit code 137\n\n[killed]", "denied by Neo", "[Request interrupted by user]"]) {
    const r = rig();
    r.waits.onToolUse("a");
    r.waits.onToolUse("b");
    expect(await r.ask(SLEEP_POLL, "a")).toBe("runs");
    r.waits.onToolResult("a", true, text);
    expect(await r.ask(SLEEP_POLL, "b")).toBe("runs");
  }
  const r = rig();
  r.waits.onToolUse("a");
  r.waits.onToolUse("b");
  await r.ask(SLEEP_POLL, "a");
  r.waits.onToolResult("a", true, "Exit code 2\n0");
  expect(await r.ask(SLEEP_POLL, "b")).toContain("a");
});

test("each agent gets its own completion; other jobs, folders and turns are distinct", async () => {
  const r = rig();
  expect(await r.ask(SLEEP_POLL, "main")).toBe("runs");
  expect(await r.ask(SLEEP_POLL, "helper", "agent-1")).toBe("runs");
  expect(await r.ask(SLEEP_POLL, "helper2", "agent-1")).toContain("helper");
  expect(await r.ask(SLEEP_POLL.replaceAll("verify.", "scan."), "other")).toBe("runs");
  expect(await r.ask(SLEEP_POLL, "folder", undefined, "/home/q")).toBe("runs");
  r.waits.turnEnd(); // an interrupted turn leaves no result: its wait must not block the next one
  expect(await r.ask(SLEEP_POLL, "next")).toBe("runs");
});

test("asking again about the same call keeps its first answer", async () => {
  const r = rig();
  expect(await r.ask(SLEEP_POLL, "a")).toBe("runs");
  expect(await r.ask(SLEEP_POLL, "a")).toBe("runs");
});

test("waitKey: only a wait whose every part is read-only; anything else runs unchanged", () => {
  for (const c of [SLEEP_POLL, LOOP, LOOP_VARIANT, PENDING_POLL, "sleep 60; cat log 2>&1", "sleep 5 && ps aux | grep bun"]) expect(waitKey(c)).toBeDefined();
  expect(waitKey(LOOP)).toBe(waitKey(LOOP_VARIANT)!);
  expect(waitKey(LOOP)).not.toBe(waitKey(LOOP.replace("cd /home/neo", "cd /home/other"))!);
  expect(waitKey(LOOP)).not.toBe(waitKey(LOOP.replace("||", "&&"))!);
  for (const c of [
    "grep -c fail log", "bun test", "", "sleep 5; bun test", "sleep 5; rm -f log", "sleep 5; echo x > log", "sleep 5; echo x >> log",
    "sleep 5; curl -X POST http://x", "sleep 5; echo $(touch x)", "sleep 5; echo `touch x`", "sleep 5 & cat log", "sleep 5; cat log | tee out",
    "sleep 5; cat log | xargs rm", "until [ -f x ]; do touch y; sleep 5; done", `${COND}; git push`, "sleep 5; cat <<E\nx\nE", "echo 'sleep 5; cat log'",
    "sleep 5; X=1 make", "sleep 5; cat >(tee x)",
  ]) expect(waitKey(c)).toBeUndefined();
  expect(waitKey(undefined as never)).toBeUndefined();
});

test("a live Claude run: the stream and the hook share one watch, and the run reports the duplicate", async () => {
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  const answers: string[] = [];
  const use = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: LOOP } });
  const query = ({ options }: { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: never, id: string, o: typeof sig) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>> }> } } }) =>
    (async function* () {
      const ask = async (id: string) => answers.push(`${id}:${(await options.hooks.PreToolUse[0]!.hooks[0]!(pre(LOOP, id), id, sig)).hookSpecificOutput?.permissionDecision ?? "runs"}`);
      const result = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "105" }] } });
      yield { type: "system", subtype: "init", session_id: "s1" };
      yield { type: "assistant", message: { id: "m1", content: [use("a"), use("b")] } };
      await ask("a");
      yield result("a");
      await ask("b");
      yield result("b");
      yield { type: "assistant", message: { id: "m2", content: [use("c")] } };
      await ask("c");
      yield result("c");
      yield { type: "result", subtype: "success", result: "ok", session_id: "s1" };
    })();
  const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const, onEvent: (k: string, d?: Record<string, unknown>) => void events.push([k, d]) };
  const run = startOrder({ id: "o1", source: "telegram", folder: "/home/p", task: "t", createdAt: 0 } as never, handlers as never, { query: query as never } as never);
  setTimeout(() => run.close(), 50);
  await run.done;
  expect(answers).toEqual(["a:runs", "b:deny", "c:runs"]);
  expect(events.filter(([k]) => k === "wait_deduplicated")).toEqual([["wait_deduplicated", { toolUseId: "b", sameAs: "a" }]]);
});
