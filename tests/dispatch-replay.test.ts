// W4 T19 (ADR-0090, AC R.3, R.5, R.8, the dispatch half of C.7): a replay runs through dispatch in a worktree at the
// recorded base commit, under the recorded policy and verify mode, on the replay chat, and leaves nothing behind.
// The archive hooks of a dispatch run follow `transcripts.archive`. A fake `start` drives the run.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { VerifyHub } from "../src/engine/verify-hub";
import { freezeHash } from "../src/engine/verify-hub";
import { REPLAY_CHAT, CUSTOMER_CHAT } from "../src/engine/chats";
import { lanePreamble } from "../src/engine/lanes";
import { decide } from "../src/engine/governor";
import { anchoredVerdict, orderVerdict } from "../src/engine/history/firewall";
import { replayToolDeps, REPLAY_DEPS_CLASS } from "../src/engine/replay";
import { readTranscriptsCfg } from "../src/engine/efficiency-cfg";
import type { ArchiveDeps } from "../src/engine/transcript-archive";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

/** A project with two commits: the replay's base is the first. */
function project(): { root: string; dir: string; base: string; head: string; wtRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-dr-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "later.ts"), "later\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "later");
  return { root, dir, base, head: sh(dir, "rev-parse", "HEAD"), wtRoot: join(root, "replays") };
}

const POLICY = { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [], paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } };

function fakeHub(mode: VerifyMode, ledger: ReturnType<typeof openLedger>) {
  const freezes: unknown[][] = [];
  const hashFreezes: unknown[][] = [];
  const hub = {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, mode }),
    modeFor: () => "off" as VerifyMode, // the live mode: a replay must not read it
    freeze: (...a: unknown[]) => (freezes.push(a), { kind: "none", why: "invalid", detail: "live freeze must not run" }),
    freezeHash: (f: string, h: string, p: string) => (hashFreezes.push([f, h, p]), freezeHash({ ledger }, f, h)),
    recordClaim: () => {},
    latestClaim: () => undefined,
    verify: async () => { throw new Error("no verification in this test"); },
    reverify: async () => ({ ok: false as const, text: "n/a" }),
    acceptancePrograms: () => undefined,
    heldOutRoots: () => [],
  } as unknown as VerifyHub;
  return { hub, freezes, hashFreezes };
}

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const ledger = openLedger(":memory:");
  const replies: string[] = [];
  const d: DispatchDeps = {
    ledger, registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text),
    askApproval: async () => "deny",
    ...over,
  };
  return { d, ledger, replies };
}

interface Ctl { h?: RunHandlers; runDeps?: Record<string, unknown>; order?: Order; seen?: { head: string; branch: string; exists: boolean }; resolve?: (r: RunResult) => void }
function drivenStart(opts: { throws?: boolean } = {}) {
  const ctl: Ctl = {};
  const start = (o: Order, h: RunHandlers, runDeps?: Record<string, unknown>) => {
    if (opts.throws) throw new Error("launch failed");
    ctl.h = h;
    ctl.order = o;
    ctl.runDeps = runDeps;
    ctl.seen = { head: sh(o.folder, "rev-parse", "HEAD"), branch: sh(o.folder, "rev-parse", "--abbrev-ref", "HEAD"), exists: existsSync(o.folder) };
    return {
      followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };

function replayOpts(p: ReturnType<typeof project>, over: Record<string, unknown> = {}) {
  return { batch: "b1", todoId: 7, baseSha: p.base, policyHash: "pol1", verifyMode: "enforce" as VerifyMode, worktreeRoot: p.wtRoot, runId: 3, ...over };
}

test("recovery notice: replay never receives its canonical project's abnormal-end context", async () => {
  const p = project();
  const { d, ledger } = makeDeps();
  ledger.recordEvent("dispatch_end", { folder: p.dir, at: Date.now() - 10, data: { ok: false, verdict: "unreported" } });
  const drive = drivenStart();
  try {
    await dispatchToProject("proj", "replay task", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
    await wait();
    expect(drive.ctl.order!.task).toContain("replay task");
    expect(drive.ctl.order!.task).not.toContain("## Resumed after an abnormal end");
  } finally {
    drive.ctl.resolve?.(good);
    await wait(80);
  }
});

test("a replay runs in a worktree at the recorded base on replay/<batch>-<todo>, the operator's folder untouched", async () => {
  const p = project();
  const { d, ledger } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix the bug", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  expect(drive.ctl.seen).toEqual({ head: p.base, branch: "replay/b1-7", exists: true });
  expect(drive.ctl.order!.folder.startsWith(p.wtRoot)).toBe(true);
  expect(drive.ctl.order!.chatId).toBe(REPLAY_CHAT);
  expect(drive.ctl.runDeps!.codexOwnWorkDenied).toBe(true);
  // the operator's folder: same head, same branch, no new files, no replay branch
  expect(sh(p.dir, "rev-parse", "HEAD")).toBe(p.head);
  expect(sh(p.dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(sh(p.dir, "status", "--porcelain")).toBe("");
  // the order is not the recorded todo's
  expect(ledger.orderFacts(drive.ctl.order!.id).todoId).toBeUndefined();
  drive.ctl.resolve!(good);
  await wait();
});

test("the brief has no lane text", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix the bug", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  const laneText = lanePreamble("code", "proj", undefined).split("\n")[0]!;
  expect(laneText.length).toBeGreaterThan(10);
  expect(drive.ctl.order!.task).toContain("fix the bug");
  expect(drive.ctl.order!.task).not.toContain(laneText);
  drive.ctl.resolve!(good);
  await wait();
});

test("the recorded policy is frozen by hash and the recorded mode is used; the live freeze never runs", async () => {
  const p = project();
  const { d, ledger } = makeDeps();
  ledger.savePolicy(p.dir, "pol1", POLICY as never, 1);
  const rig = fakeHub("enforce", ledger);
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", { ...d, verify: rig.hub }, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  expect(rig.freezes).toEqual([]);
  expect(rig.hashFreezes).toEqual([[p.dir, "pol1", "proj"]]);
  const facts = ledger.orderFacts(drive.ctl.order!.id);
  expect(facts).toMatchObject({ policyHash: "pol1", verifyMode: "enforce", baseSha: p.base });
  drive.ctl.resolve!(good);
  await wait();
});

test("a missing recorded policy freezes to none (fail closed), never to a newer policy", () => {
  const ledger = openLedger(":memory:");
  expect(freezeHash({ ledger }, "/p", "nope")).toEqual({ kind: "none", why: "invalid", detail: "recorded policy missing" });
  expect(freezeHash({ ledger }, "/p", "")).toMatchObject({ kind: "none" });
  ledger.savePolicy("/p", "h", POLICY as never, 1);
  expect(freezeHash({ ledger }, "/p", "h")).toMatchObject({ kind: "frozen", hash: "h" });
  expect(freezeHash({ ledger }, "/other", "h")).toMatchObject({ kind: "none" });
});

test("the worktree and its branch are gone after the run ends, also with uncommitted and committed work in it", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, {
    start: drive.start as never, root: p.root, replay: replayOpts(p),
    hooks: { onEnd: () => {} },
  });
  await wait();
  const wt = drive.ctl.order!.folder;
  writeFileSync(join(wt, "work.ts"), "w\n");
  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", "work");
  writeFileSync(join(wt, "dirty.ts"), "d\n");
  drive.ctl.resolve!(good);
  await wait(80);
  expect(existsSync(wt)).toBe(false);
  expect(sh(p.dir, "branch", "--list", "replay/*")).toBe("");
  expect(sh(p.dir, "worktree", "list", "--porcelain").includes("replay")).toBe(false);
});

test("the worktree and its branch are gone after the run launch throws", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart({ throws: true });
  const ended: unknown[] = [];
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, {
    start: drive.start as never, root: p.root, replay: replayOpts(p),
    hooks: { onEnd: (e) => void ended.push(e) },
  });
  await wait(80);
  expect(ended).toHaveLength(1);
  expect(existsSync(p.wtRoot) ? sh(p.dir, "worktree", "list", "--porcelain").includes("replay") : false).toBe(false);
  expect(sh(p.dir, "branch", "--list", "replay/*")).toBe("");
});

test("a replay with a base commit the repository does not have is refused, and nothing is left", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  const refused: string[] = [];
  const out = await dispatchToProject("proj", "fix", d, REPLAY_CHAT, {
    start: drive.start as never, root: p.root, replay: replayOpts(p, { baseSha: "a".repeat(40) }), hooks: { onRefused: (r) => void refused.push(r) },
  });
  expect(out).toContain("Not started");
  expect(refused).toEqual(["replay_worktree"]);
  expect(drive.ctl.order).toBeUndefined();
  expect(sh(p.dir, "branch", "--list", "replay/*")).toBe("");
});

test("a replay on any chat but the replay chat, or in a lane, is refused", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  const refused: string[] = [];
  const hooks = { onRefused: (r: string) => void refused.push(r) };
  await dispatchToProject("proj", "x", d, 1, { start: drive.start as never, root: p.root, replay: replayOpts(p), hooks });
  await dispatchToProject("proj", "x", d, CUSTOMER_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p), hooks });
  await dispatchToProject("proj", "x", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p), lane: { kind: "code" }, hooks });
  expect(refused).toEqual(["replay_misuse", "replay_misuse", "replay_misuse"]);
  expect(drive.ctl.order).toBeUndefined();
});

test("git push on the replay path: the governor makes it an operator-only escalation, and the replay deps deny it", async () => {
  const p = project();
  const { d } = makeDeps();
  const intervened: number[] = [];
  const rd = replayToolDeps(d, { intervention: () => void intervened.push(1), reply: () => {}, report: () => {} });
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", rd, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  const wt = drive.ctl.order!.folder;
  const v = decide("Bash", { command: "git push origin replay/b1-7" }, { folder: wt });
  expect(v).toMatchObject({ fenced: true });
  expect("escalate" in v && v.escalate).toContain("operator");
  const answer = await drive.ctl.h!.onEscalation!("git push origin replay/b1-7", new AbortController().signal);
  expect(JSON.stringify(answer)).not.toContain("allow");
  expect(intervened.length).toBeGreaterThan(0);
  drive.ctl.resolve!(good);
  await wait();
});

test("the history firewall excludes an order and a row on the replay chat", () => {
  const node = (chatId: number) => ({ orderId: "r", chatId, source: "neo" as const });
  const lineage = { orderId: "r", chain: [node(REPLAY_CHAT)], complete: true } as never;
  expect(orderVerdict(lineage)).toEqual({ verdict: "excluded", rule: "replay_chat" });
  const look = { lineage: () => undefined, threadOrigin: () => undefined };
  expect(anchoredVerdict({ chatId: REPLAY_CHAT }, look, "ok")).toEqual({ verdict: "excluded", rule: "replay_chat" });
});

test("replay deps classify the archive keys", () => {
  expect(REPLAY_DEPS_CLASS.archive).toBe("kept");
  expect(REPLAY_DEPS_CLASS.contextCfg).toBe("kept");
});

test("codebase-memory native grant is stripped from replay tool dependencies", () => {
  const { d } = makeDeps({ codebaseMemoryBin: "/tools/memory" });
  const replay = replayToolDeps(d, { report() {}, intervention() {}, reply() {} });
  expect(replay.codebaseMemoryBin).toBeUndefined();
});

// ---- the archive hooks ----

function archiveDeps(over: { enabled?: boolean; localGc?: boolean } = {}): { archive: ArchiveDeps; calls: unknown[] } {
  const calls: unknown[] = [];
  const dir = mkdtempSync(join(tmpdir(), "neo-dr-arch-"));
  const { cfg } = readTranscriptsCfg({ archive: { enabled: over.enabled ?? true, dir }, localGc: over.localGc ?? false }, dir);
  const archive: ArchiveDeps = {
    ledger: { insertArchive: () => 1, updateArchive: () => {}, archivesBefore: () => [], recordEvent: (k: string) => void calls.push(k) } as never,
    cfg: () => cfg, now: () => 1,
    facts: () => ({ dirty: 0, dirtySample: [], openDecisions: 0 }),
  };
  return { archive, calls };
}

test("archive on: a dispatch run gets the hooks; the trim env follows gcAllowed", async () => {
  const p = project();
  for (const [localGc, gc] of [[false, undefined], [true, true]] as const) {
    const { archive } = archiveDeps({ localGc });
    const { d } = makeDeps({ archive, contextCfg: () => ({ live: false, compactFacts: true }) });
    const drive = drivenStart();
    await dispatchToProject("proj", "x", d, 1, { start: drive.start as never, root: p.root });
    await wait();
    expect(typeof drive.ctl.h!.onPreCompact).toBe("function");
    expect(typeof drive.ctl.h!.onCompacted).toBe("function");
    expect(typeof drive.ctl.h!.onSessionStartCompact).toBe("function");
    expect(drive.ctl.h!.onSessionStartCompact!("s1")).toContain("Where this task stands");
    expect(drive.ctl.runDeps?.transcriptGc).toBe(gc);
    drive.ctl.resolve!(good);
    await wait();
  }
});

test("archive off, no deps, or compactFacts off: no hooks (or no facts hook)", async () => {
  const p = project();
  const plain = makeDeps();
  const a = drivenStart();
  await dispatchToProject("proj", "x", plain.d, 1, { start: a.start as never, root: p.root });
  await wait();
  expect(a.ctl.h!.onPreCompact).toBeUndefined();
  expect(a.ctl.runDeps?.transcriptGc).toBeUndefined();
  a.ctl.resolve!(good);
  await wait();

  const off = makeDeps({ archive: archiveDeps({ enabled: false }).archive });
  const b = drivenStart();
  await dispatchToProject("proj", "y", off.d, 1, { start: b.start as never, root: join(p.root) });
  await wait();
  expect(b.ctl.h!.onPreCompact).toBeUndefined();
  b.ctl.resolve!(good);
  await wait();

  const noFacts = makeDeps({ archive: archiveDeps().archive, contextCfg: () => ({ live: false, compactFacts: false }) });
  const c = drivenStart();
  await dispatchToProject("proj", "z", noFacts.d, 1, { start: c.start as never, root: p.root });
  await wait();
  expect(typeof c.ctl.h!.onPreCompact).toBe("function");
  expect(c.ctl.h!.onSessionStartCompact).toBeUndefined();
  c.ctl.resolve!(good);
  await wait();
});

test("a compact boundary with no archive deps still records context_compacted on the ledger", async () => {
  const p = project();
  const plain = makeDeps();
  const a = drivenStart();
  await dispatchToProject("proj", "x", plain.d, 1, { start: a.start as never, root: p.root });
  await wait();
  expect(a.ctl.h!.onPreCompact).toBeUndefined();
  a.ctl.h!.onCompacted!({ sessionId: "sdk-nodeps", trigger: "auto", preTokens: 500 });
  const ev = plain.ledger.listEvents({ kind: "context_compacted" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ trigger: "auto", pre: 500, archived: false });
  a.ctl.resolve!(good);
  await wait();
});

test("a customer dispatch never archives", async () => {
  const p = project();
  const { archive } = archiveDeps();
  const { d } = makeDeps({ archive });
  const drive = drivenStart();
  await dispatchToProject("proj", "x", d, CUSTOMER_CHAT, { start: drive.start as never, root: p.root, lane: { kind: "read-only" } });
  await wait();
  if (drive.ctl.h) expect(drive.ctl.h.onPreCompact).toBeUndefined();
});

// ---- W4 review fixes ----
import { resolve } from "node:path";
import { laneVerdict } from "../src/engine/lanes";
import { REPLAY_ASK_ANSWER } from "../src/engine/replay";
import { neoMcpServers } from "../src/engine/dispatch";

const sinkCount = () => {
  const s = { n: 0, reports: [] as string[] };
  return { s, sink: { intervention: () => void s.n++, reply: () => {}, report: (_p: string, t: string) => void s.reports.push(t) } };
};
type ToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
const toolsOf = (servers: unknown): Record<string, { handler: ToolHandler }> =>
  (servers as { neo: { instance: { _registeredTools: Record<string, { handler: ToolHandler }> } } }).neo.instance._registeredTools;

test("W4 review 1: a pending real dispatcher report survives a replay run", async () => {
  const p = project();
  const { d, ledger } = makeDeps();
  ledger.queueDispatcherReport("other", "a real report for the company");
  const { sink } = sinkCount();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", replayToolDeps(d, sink), REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  drive.ctl.resolve!(good);
  await wait(100);
  expect(ledger.pendingDispatcherReports().map((r) => r.text)).toEqual(["a real report for the company"]);
});

test("W4 review 2: ask_operator in a replay answers the stub, counts, and writes nothing real", async () => {
  const p = project();
  const { d, ledger } = makeDeps({ postDecision: async () => ({ chatId: 1, messageId: 2 }) });
  const { s, sink } = sinkCount();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", replayToolDeps(d, sink), REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  expect(drive.ctl.h!.askOperator).toBe(true); // the native ask is steered to the stub tool
  const tool = toolsOf(drive.ctl.runDeps!.mcpServers).ask_operator;
  expect(tool).toBeDefined();
  const out = await tool!.handler({ title: "Which?", context: "c", options: [{ label: "A", explanation: "a" }, { label: "B", explanation: "b" }], recommended: { option: "A", reason: "r" } }, {});
  expect(out.content[0]!.text).toBe(REPLAY_ASK_ANSWER);
  expect(s.n).toBe(1);
  expect(ledger.listOpenDecisions()).toEqual([]);
  drive.ctl.resolve!(good);
  await wait();
});

test("W4 review 3: a replay run carries the code-lane rules, rooted at the project folder", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  const lane = drive.ctl.runDeps!.lane as { kind: string; projectFolder: string };
  expect(lane).toMatchObject({ kind: "code", projectFolder: p.dir });
  const wt = drive.ctl.order!.folder;
  const ctx = { folder: wt, lane: lane as never };
  for (const command of ["git update-ref -d refs/heads/main", "git branch -D main", "git switch main", "docker restart proj-db"]) {
    expect(laneVerdict("Bash", { command }, ctx)).toBeDefined();
  }
  expect(laneVerdict("Bash", { command: "git commit -am x" }, ctx)).toBeUndefined();
  drive.ctl.resolve!(good);
  await wait();
});

test("W4 review 3b: the replay session is not a side lane in the registry", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  expect(d.registry.list().every((s) => !s.lane)).toBe(true);
  drive.ctl.resolve!(good);
  await wait();
});

test("W4 review 13: tools_for stays in a replay, tool_api does not", () => {
  const { d } = makeDeps();
  const cat = { cfg: { hintPaths: [] }, find: () => [], relay: async () => "x", hint: () => undefined } as never;
  const servers = neoMcpServers({ ...d, tools: cat }, REPLAY_CHAT, { dispatch: false, folder: "/home/acme" });
  const names = Object.keys(toolsOf(servers));
  expect(names).toContain("tools_for");
  expect(names).not.toContain("tool_api");
  expect(Object.keys(toolsOf(neoMcpServers({ ...d, tools: cat }, 1, { dispatch: false, folder: "/home/acme" })))).toContain("tool_api");
});

test("W4 review 13: a replay records no run commits and gets no trailers section", async () => {
  const p = project();
  const { d, ledger } = makeDeps({ historyCfg: { trailers: { mode: "ask", projects: {} } } as never });
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p) });
  await wait();
  expect(drive.ctl.order!.task).not.toContain("Commit trailers");
  drive.ctl.resolve!(good);
  await wait(100);
  expect(ledger.runCommitsForOrder(drive.ctl.order!.id)).toEqual([]);
});

test("W4 review 9: a dispatched worker carries the project fence and the helper settings", async () => {
  const p = project();
  const notes = join(p.root, "notes");
  const { d } = makeDeps({
    workRoot: p.root, handoffNotesDir: notes, providers: { ownWork: "claude" } as never,
    planner: { model: "opus", effort: "max" }, implementer: { model: "sonnet", effort: "high" },
    subagents: { planner: { maxTurns: 12, autoCompactWindow: 0 }, implementer: { maxTurns: 40, autoCompactWindow: 0 }, backend: {}, frontend: {} } as never,
  });
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, 1, { start: drive.start as never, root: p.root });
  await wait();
  const rd = drive.ctl.runDeps as { projectFence?: { root: string; allow: string[] }; agents?: Record<string, { maxTurns?: number; model?: string }> };
  expect(rd.projectFence).toEqual({ root: p.root, allow: [resolve(notes)] });
  expect(rd.agents!.planner!.maxTurns).toBe(12);
  expect(rd.agents!.implementer!.maxTurns).toBe(40);
  // the governor fences a write in another project of the work root
  const other = join(p.root, "other");
  const v = decide("Write", { file_path: join(other, "x.ts") }, { folder: p.dir, projectFence: rd.projectFence, outOfFolderWrites: "allow" });
  expect(v).toMatchObject({ fenced: true });
  drive.ctl.resolve!(good);
  await wait();
});

test("W4 review 10: compactFacts is its own switch: the archive off still gets the SessionStart text, and no archive hooks", async () => {
  const p = project();
  const { d } = makeDeps({ archive: archiveDeps({ enabled: false }).archive, contextCfg: () => ({ live: false, compactFacts: true }) });
  const drive = drivenStart();
  await dispatchToProject("proj", "x", d, 1, { start: drive.start as never, root: p.root });
  await wait();
  expect(drive.ctl.h!.onPreCompact).toBeUndefined();
  expect(typeof drive.ctl.h!.onCompacted).toBe("function"); // the compact record needs no archive (item 2)
  expect(drive.ctl.h!.onSessionStartCompact?.("s1")).toContain("Where this task stands");
  drive.ctl.resolve!(good);
  await wait();
});

// ---- ADR-0114 T8: a sealed replay runs in the clone the runner made ----
import { createSealedClone } from "../src/engine/sealed-clone";
import { SEALED_DENY } from "../src/engine/governor";
import { BRIEFS_DEFAULTS } from "../src/engine/efficiency-cfg";
import type { SessionLane } from "../src/engine/lanes";

/** A project plus a sealed clone of it at the base, as the golden runner makes one. */
function sealedProject() {
  const p = project();
  const c = createSealedClone(p.dir, p.base, join(p.root, "golden"), "g1-7");
  if ("error" in c) throw new Error(c.error);
  return { p, clone: c, sealed: { path: c.path, branch: c.branch, fence: [p.dir] } };
}
const projectRefs = (dir: string) => ({ branches: sh(dir, "branch", "--list"), worktrees: sh(dir, "worktree", "list", "--porcelain"), head: sh(dir, "rev-parse", "HEAD") });

test("T8: a sealed replay runs in the given folder and never removes it", async () => {
  const { p, clone, sealed } = sealedProject();
  const before = projectRefs(p.dir);
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed }), hooks: { onEnd: () => {} } });
  await wait();
  expect(drive.ctl.order!.folder).toBe(clone.path);
  expect(drive.ctl.seen).toEqual({ head: p.base, branch: clone.branch, exists: true });
  expect(existsSync(p.wtRoot)).toBe(false); // no replay worktree was made
  writeFileSync(join(clone.path, "work.ts"), "w\n");
  sh(clone.path, "add", ".");
  sh(clone.path, "commit", "-qm", "work");
  writeFileSync(join(clone.path, "dirty.ts"), "d\n");
  drive.ctl.resolve!(good);
  await wait(80);
  expect(existsSync(join(clone.path, "dirty.ts"))).toBe(true);
  expect(sh(clone.path, "branch", "--list", clone.branch)).toContain(clone.branch);
  expect(projectRefs(p.dir)).toEqual(before);

  // a launch that throws leaves the clone too
  const t = sealedProject();
  const thrown = drivenStart({ throws: true });
  const ended: unknown[] = [];
  await dispatchToProject("proj", "fix", makeDeps().d, REPLAY_CHAT, { start: thrown.start as never, root: t.p.root, replay: replayOpts(t.p, { sealed: t.sealed }), hooks: { onEnd: (e) => void ended.push(e) } });
  await wait(80);
  expect(ended).toHaveLength(1);
  expect(existsSync(t.clone.path)).toBe(true);
  expect(sh(t.clone.path, "branch", "--list", t.clone.branch)).toContain(t.clone.branch);
});

test("T8: a sealed replay with a missing folder is refused, and nothing is made", async () => {
  const { p, sealed } = sealedProject();
  const refused: string[] = [];
  const drive = drivenStart();
  const out = await dispatchToProject("proj", "fix", makeDeps().d, REPLAY_CHAT, {
    start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed: { ...sealed, path: join(p.root, "golden", "nope") } }), hooks: { onRefused: (r) => void refused.push(r) },
  });
  expect(out).toContain("Not started");
  expect(refused).toEqual(["replay_worktree"]);
  expect(drive.ctl.order).toBeUndefined();
  expect(existsSync(p.wtRoot)).toBe(false);
});

test("T8: the session lane carries the sealed roots", async () => {
  const { p, clone, sealed } = sealedProject();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed }) });
  await wait();
  const lane = drive.ctl.runDeps!.lane as SessionLane;
  expect(lane).toEqual({ kind: "code", projectFolder: p.dir, sealed: [p.dir] });
  expect(drive.ctl.runDeps!.codexOwnWorkDenied).toBe(true);
  const ctx = { folder: clone.path, lane };
  expect(decide("Read", { file_path: join(p.dir, "later.ts") }, ctx)).toEqual({ deny: SEALED_DENY });
  expect(decide("Read", { file_path: join(clone.path, "a.ts") }, ctx)).not.toMatchObject({ deny: SEALED_DENY });
  expect(d.registry.list().every((s) => !s.lane)).toBe(true);
  drive.ctl.resolve!(good);
  await wait();
});

test("T8: project doc paths in the brief point into the clone", async () => {
  const { p, clone, sealed } = sealedProject();
  const hinted: string[] = [];
  const tools = { cfg: { hintPaths: ["dispatch"] }, find: () => [], relay: async () => "x", hint: (_b: string, ctx: { folder: string }) => (hinted.push(ctx.folder), `see ${join(ctx.folder, "docs/tools/x.md")}\n\n`) } as never;
  for (const carrier of ["brief", "system"] as const) {
    hinted.length = 0;
    const { d } = makeDeps({ tools, briefs: { ...BRIEFS_DEFAULTS, carrier } });
    const drive = drivenStart();
    await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed }) });
    await wait();
    expect(hinted).toEqual([clone.path]);
    const append = (drive.ctl.runDeps?.systemPrompt as { append?: string } | undefined)?.append ?? "";
    for (const text of [drive.ctl.order!.task, append]) expect(text.includes(p.dir)).toBe(false);
    expect(drive.ctl.order!.task + append).toContain(join(clone.path, "docs/tools/x.md"));
    drive.ctl.resolve!(good);
    await wait();
  }
});

test("T8: spend rows carry replay_run_id", async () => {
  const { p, clone, sealed } = sealedProject();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed, runId: 41 }) });
  await wait();
  expect(drive.ctl.order!.folder).toBe(clone.path);
  const labels = (drive.ctl.runDeps!.spend as { labels: Record<string, unknown> }).labels;
  expect(labels).toMatchObject({ source: "replay", replayRunId: 41, folder: p.dir });
  drive.ctl.resolve!(good);
  await wait();
});

test("T8: a sealed replay on another chat is refused", async () => {
  const { p, clone, sealed } = sealedProject();
  const refused: string[] = [];
  const drive = drivenStart();
  const hooks = { onRefused: (r: string) => void refused.push(r) };
  for (const chat of [1, CUSTOMER_CHAT]) {
    await dispatchToProject("proj", "x", makeDeps().d, chat, { start: drive.start as never, root: p.root, replay: replayOpts(p, { sealed }), hooks });
  }
  expect(refused).toEqual(["replay_misuse", "replay_misuse"]);
  expect(drive.ctl.order).toBeUndefined();
  expect(existsSync(clone.path)).toBe(true);
});

test("T8: an unsealed replay behaves as before", async () => {
  const p = project();
  const { d } = makeDeps();
  const drive = drivenStart();
  await dispatchToProject("proj", "fix", d, REPLAY_CHAT, { start: drive.start as never, root: p.root, replay: replayOpts(p), hooks: { onEnd: () => {} } });
  await wait();
  const wt = drive.ctl.order!.folder;
  expect(wt.startsWith(p.wtRoot)).toBe(true);
  expect(drive.ctl.runDeps!.lane).toEqual({ kind: "code", projectFolder: p.dir });
  drive.ctl.resolve!(good);
  await wait(80);
  expect(existsSync(wt)).toBe(false);
  expect(sh(p.dir, "branch", "--list", "replay/*")).toBe("");
});
