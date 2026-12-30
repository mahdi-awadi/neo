import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import {
  dispatchResultText,
  flushDispatcherInbox,
  formatStopPoint,
  lastCommitIn,
  uncommittedIn,
  gitState,
  gitWorktreeState,
  gitWorktreeStateAsync,
  git,
  gitFacts,
  liveCompanyLink,
  progressDigest,
  recoverInterruptedDispatches,
  takeDispatcherInbox,
  type DispatcherLink,
} from "../src/engine/dispatch-report";
import { gitRun, gitRunAsync } from "../src/engine/git-read";
import { CUSTOMER_CHAT, REPLAY_CHAT, SUB_CHAT } from "../src/engine/chats";

/** Queue one result, then deliver the inbox — what dispatch does at the end of a run. */
async function reportToDispatcher(ledger: ReturnType<typeof openLedger>, link: DispatcherLink, project: string, text: string, now: number) {
  ledger.queueDispatcherReport(project, text, now);
  await flushDispatcherInbox(ledger, link, now);
}

const linkOf = (ok: boolean, sent: Array<{ text: string; wake: boolean }>): DispatcherLink => ({
  deliver: (text, opts) => {
    sent.push({ text, wake: opts.wake });
    return ok;
  },
});

// --- Formatting (pure) ---

test("progressDigest names the project, elapsed time, activity, last commit and latest note, and asks for no reply", () => {
  const t = progressDigest({
    project: "eticket-v3",
    elapsedMs: 47 * 60_000,
    activity: "Agent: Implement Task 6",
    lastCommit: "8694a46 feat: brand on GetOffer (3 minutes ago)",
    lastNote: "Task 5 is approved. Next, Task 6.",
  });
  expect(t).toContain("[dispatch progress] eticket-v3");
  expect(t).toContain("47m");
  expect(t).toContain("Agent: Implement Task 6");
  expect(t).toContain("8694a46");
  expect(t).toContain("Task 5 is approved");
  expect(t.toLowerCase()).toContain("no reply needed");
});

test("progressDigest renders hours for long runs and truncates a long note to one line", () => {
  const t = progressDigest({ project: "p", elapsedMs: 3 * 3_600_000 + 5 * 60_000, lastNote: "x".repeat(2000) + "\nsecond line" });
  expect(t).toContain("3h05m");
  expect(t.length).toBeLessThan(700);
  expect(t).not.toContain("second line");
});

test("formatStopPoint lists what is known and is empty when nothing is", () => {
  expect(formatStopPoint({})).toBe("");
  const s = formatStopPoint({ lastCommit: "abc123 fix", lastNote: "Task 4 done", lastActivity: "Bash: go test" });
  expect(s).toContain("stopped at");
  expect(s).toContain("abc123 fix");
  expect(s).toContain("Task 4 done");
  expect(s).toContain("Bash: go test");
});

test("dispatchResultText carries the summary, plus the stop point when one is given", () => {
  expect(dispatchResultText({ project: "p", ok: true, summary: "built it" })).toBe("[dispatch result] p: built it");
  expect(dispatchResultText({ project: "p", ok: false, summary: "" })).toBe("[dispatch result] p: failed");
  const t = dispatchResultText({ project: "p", ok: false, summary: "timed out: stall", stop: { lastCommit: "abc fix" } });
  expect(t).toContain("timed out: stall");
  expect(t).toContain("abc fix");
});

test("lastCommitIn reads the folder's HEAD commit and is undefined outside a git repo", () => {
  expect(lastCommitIn(mkdtempSync(join(tmpdir(), "neo-nogit-")))).toBeUndefined();
  const here = lastCommitIn(process.cwd()); // the repo under test
  expect(here).toMatch(/^[0-9a-f]{7,} /);
});

// --- Dispatcher inbox (durable) ---

test("a reported result is delivered (with wake) and then not delivered again", async () => {
  const ledger = openLedger(":memory:");
  const sent: Array<{ text: string; wake: boolean }> = [];
  await reportToDispatcher(ledger, linkOf(true, sent), "eticket-v3", "[dispatch result] eticket-v3: done", 1);
  expect(sent).toEqual([{ text: "[dispatch result] eticket-v3: done", wake: true }]);
  expect(ledger.pendingDispatcherReports()).toHaveLength(0);
  await flushDispatcherInbox(ledger, linkOf(true, sent), 2);
  expect(sent).toHaveLength(1);
});

test("an undeliverable result stays in the inbox and goes out with the next delivery, oldest first", async () => {
  const ledger = openLedger(":memory:");
  const sent: Array<{ text: string; wake: boolean }> = [];
  await reportToDispatcher(ledger, linkOf(false, sent), "a", "[dispatch result] a: one", 1);
  expect(ledger.pendingDispatcherReports()).toHaveLength(1);
  await reportToDispatcher(ledger, linkOf(true, sent), "b", "[dispatch result] b: two", 2);
  const last = sent[sent.length - 1]!;
  expect(last.text.indexOf("a: one")).toBeGreaterThanOrEqual(0);
  expect(last.text.indexOf("a: one")).toBeLessThan(last.text.indexOf("b: two"));
  expect(ledger.pendingDispatcherReports()).toHaveLength(0);
});

test("a link that throws leaves the report pending (never lost)", async () => {
  const ledger = openLedger(":memory:");
  const boom: DispatcherLink = {
    deliver: () => {
      throw new Error("down");
    },
  };
  await reportToDispatcher(ledger, boom, "a", "[dispatch result] a: one", 1);
  expect(ledger.pendingDispatcherReports()).toHaveLength(1);
});

test("takeDispatcherInbox returns pending reports once, for prepending to the dispatcher's next message", async () => {
  const ledger = openLedger(":memory:");
  await reportToDispatcher(ledger, linkOf(false, []), "a", "[dispatch result] a: one", 1);
  const block = takeDispatcherInbox(ledger, 2);
  expect(block).toContain("a: one");
  expect(takeDispatcherInbox(ledger, 3)).toBeUndefined();
});

test("an offline company leaves the backlog unread and unclaimed until a live delivery is possible", async () => {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  let draining = false;
  const link = liveCompanyLink(registry, { draining: () => draining });
  let scans = 0, writes = 0;
  const observed = {
    ...ledger,
    pendingDispatcherReports() { scans++; return ledger.pendingDispatcherReports(); },
    setDispatcherReportsDelivered(ids: number[], at: number | null) {
      writes++;
      ledger.setDispatcherReportsDelivered(ids, at);
    },
  };
  expect(await flushDispatcherInbox(observed, link, 0)).toBe(true);
  const reports = Array.from({ length: 64 }, (_, i) => `report-${i}`);
  for (const [i, report] of reports.entries()) {
    ledger.queueDispatcherReport("p", report, i);
    expect(await flushDispatcherInbox(observed, link, i)).toBe(false);
  }
  const co = registry.add({ id: "co", source: "neo", folder: "/x/agent", task: "hq", chatId: 1, createdAt: 0 }, 0);
  registry.setDefault(co.id);
  expect(await flushDispatcherInbox(observed, link, 65)).toBe(false);
  const sent: string[] = [];
  let closed = true;
  registry.attachControl(co.id, { followUp: text => void sent.push(text), interrupt: async () => {}, closed: () => closed });
  expect(await flushDispatcherInbox(observed, link, 66)).toBe(false);
  closed = false;
  draining = true;
  expect(await flushDispatcherInbox(observed, link, 67)).toBe(false);
  expect({ scans, writes, sent }).toEqual({ scans: 0, writes: 0, sent: [] });
  draining = false;
  expect(await flushDispatcherInbox(observed, link, 68)).toBe(true);
  expect({ scans, writes, sent }).toEqual({ scans: 1, writes: 1, sent: [reports.join("\n\n")] });
  expect(ledger.pendingDispatcherReports()).toEqual([]);
});

test("an inbox delivery rechecks the control after claiming and restores on refusal", async () => {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const co = registry.add({ id: "co", source: "neo", folder: "/x/agent", task: "hq", chatId: 1, createdAt: 0 }, 0);
  registry.setDefault(co.id);
  let closed = false;
  const sent: string[] = [];
  registry.attachControl(co.id, { followUp: text => void sent.push(text), interrupt: async () => {}, closed: () => closed });
  ledger.queueDispatcherReport("p", "one", 0);
  const observed = {
    ...ledger,
    setDispatcherReportsDelivered(ids: number[], at: number | null) {
      closed = true;
      ledger.setDispatcherReportsDelivered(ids, at);
    },
  };
  expect(await flushDispatcherInbox(observed, liveCompanyLink(registry), 1)).toBe(false);
  expect(sent).toEqual([]);
  expect(ledger.pendingDispatcherReports().map(r => r.text)).toEqual(["one"]);
});

test("liveCompanyLink delivers into a live company control, never wakes, and refuses a closing or draining one", () => {
  const registry = createRegistry();
  const co = registry.add({ id: "co", source: "neo", folder: "/x/agent", task: "hq", chatId: 1, createdAt: 0 }, 0);
  registry.setDefault(co.id);
  const got: string[] = [];
  // no control → not delivered (and no wake possible from the dispatch module)
  expect(liveCompanyLink(registry).deliver("r1", { wake: true })).toBe(false);
  let closed = false;
  registry.attachControl(co.id, { followUp: (t) => void got.push(t), interrupt: async () => {}, closed: () => closed });
  registry.setStatus(co.id, "running");
  expect(liveCompanyLink(registry).deliver("r2", { wake: false })).toBe(true);
  expect(got).toEqual(["r2"]);
  closed = true;
  expect(liveCompanyLink(registry).deliver("r3", { wake: false })).toBe(false);
  closed = false;
  expect(liveCompanyLink(registry, { draining: () => true }).deliver("r4", { wake: false })).toBe(false);
  expect(got).toEqual(["r2"]);
});

// --- Boot recovery: a dispatch the daemon never finished ---

test("recovery rolls back an interrupted report and a later boot can deliver it once", () => {
  const ledger = openLedger(":memory:");
  ledger.recordEvent("dispatch_start", { orderId: "lost", data: { project: "p" }, at: 1 });
  const queue = ledger.queueDispatcherReport;
  ledger.queueDispatcherReport = (...args) => { queue(...args); throw Error("disk"); };
  const recover = () => recoverInterruptedDispatches(ledger, { now: 10, windowMs: 20 });
  expect(recover).toThrow("disk");
  expect(ledger.unfinishedDispatches(0)).toHaveLength(1);
  expect(ledger.pendingDispatcherReports()).toHaveLength(0);
  ledger.queueDispatcherReport = queue;
  expect(recover()).toBe(1);
  expect(recover()).toBe(0);
  expect(ledger.pendingDispatcherReports()).toHaveLength(1);
});

test("a completed outcome with a missing report never instructs the dispatcher to redo the work", () => {
  const ledger = openLedger(":memory:");
  ledger.recordOrder({ id: "finished", source: "neo", folder: "/p", task: "x", chatId: SUB_CHAT, createdAt: 1 });
  ledger.recordEvent("dispatch_start", { orderId: "finished", folder: "/p", data: { project: "p" }, at: 2 });
  ledger.recordOutcome("finished", "done", "original result", 3);
  let gitReads = 0;
  const recovered = recoverInterruptedDispatches(ledger, { now: 10, windowMs: 20,
    lastCommit: () => { gitReads++; return "later work"; } });
  expect(recovered).toBe(1);
  const text = ledger.pendingDispatcherReports()[0]!.text;
  expect(text).toContain("original result");
  expect(text).not.toContain("resume it");
  expect(gitReads).toBe(0);
  expect(ledger.listEvents({ kind: "dispatch_end" })[0]?.data?.ok).toBe(true);
});

test("recovery keeps customer and replay work out of the live dispatcher inbox", () => {
  const ledger = openLedger(":memory:");
  for (const chatId of [CUSTOMER_CHAT, REPLAY_CHAT]) {
    const id = "run-" + chatId;
    ledger.recordOrder({ id, source: "neo", folder: "/p", task: "x", chatId, createdAt: 1 });
    ledger.recordEvent("dispatch_start", { orderId: id, folder: "/p", data: { project: "p" }, at: 2 });
  }
  ledger.recordEvent("dispatch_start", { orderId: "replay-only", data: { replay: "batch" }, at: 2 });
  let reads = 0;
  const recovered = recoverInterruptedDispatches(ledger, { now: 10, windowMs: 20,
    lastCommit: () => { reads++; return "private"; }, todoNote: () => { reads++; return "private"; } });
  expect(recovered).toBe(0);
  expect(ledger.unfinishedDispatches(0)).toHaveLength(0);
  expect(ledger.pendingDispatcherReports()).toHaveLength(0);
  expect(reads).toBe(0);
});

test("recoverInterruptedDispatches closes a started-but-never-ended dispatch and queues a report with its stop point", () => {
  const ledger = openLedger(":memory:");
  ledger.recordEvent("dispatch_start", { orderId: "o1", folder: "/home/eticket-v3", data: { project: "eticket-v3" }, at: 1_000 });
  ledger.recordEvent("dispatch_start", { orderId: "o2", folder: "/home/waselni", data: { project: "waselni" }, at: 1_000 });
  ledger.recordEvent("dispatch_end", { orderId: "o2", folder: "/home/waselni", data: { project: "waselni", ok: true }, at: 2_000 });
  const n = recoverInterruptedDispatches(ledger, { now: 5_000, windowMs: 60_000, lastCommit: () => "abc123 task 4" });
  expect(n).toBe(1);
  const pending = ledger.pendingDispatcherReports();
  expect(pending).toHaveLength(1);
  expect(pending[0]!.text).toContain("eticket-v3");
  expect(pending[0]!.text).toContain("engine restart");
  expect(pending[0]!.text).toContain("abc123 task 4");
  const ends = ledger.listEvents({ kind: "dispatch_end" }).filter((e) => e.orderId === "o1");
  expect(ends).toHaveLength(1);
  expect(ends[0]!.data).toMatchObject({ ok: false, interrupted: "engine restart" });
  // idempotent: a second boot finds nothing left to recover
  expect(recoverInterruptedDispatches(ledger, { now: 6_000, windowMs: 60_000, lastCommit: () => undefined })).toBe(0);
});

test("recoverInterruptedDispatches ignores starts older than the recovery window", () => {
  const ledger = openLedger(":memory:");
  ledger.recordEvent("dispatch_start", { orderId: "old", folder: "/home/x", data: { project: "x" }, at: 1_000 });
  expect(recoverInterruptedDispatches(ledger, { now: 1_000_000, windowMs: 10_000, lastCommit: () => undefined })).toBe(0);
});

// ADR-0021: a handoff never leaves uncommitted work behind, so the engine reads it from git itself.
function gitRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "neo-git-"));
  const g = (...a: string[]) => spawnSync("git", ["-C", d, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" });
  g("init", "-q", "-b", "main");
  writeFileSync(join(d, "a.txt"), "1");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  return d;
}

test("uncommittedIn lists changed paths, ignores HANDOFF.md, and is undefined outside a repo", () => {
  const d = gitRepo();
  expect(uncommittedIn(d)).toEqual([]);
  writeFileSync(join(d, "HANDOFF.md"), "note");
  expect(uncommittedIn(d)).toEqual([]); // the note itself is never "uncommitted work"
  writeFileSync(join(d, "a.txt"), "2");
  writeFileSync(join(d, "new.ts"), "x");
  expect(uncommittedIn(d)?.sort()).toEqual(["a.txt", "new.ts"]);
  expect(uncommittedIn(mkdtempSync(join(tmpdir(), "neo-nogit-")))).toBeUndefined();
});

test("gitFacts reads branch, HEAD and uncommitted files", () => {
  const d = gitRepo();
  writeFileSync(join(d, "b.txt"), "x");
  const f = gitFacts(d);
  expect(f.branch).toBe("main");
  expect(f.head).toMatch(/^[0-9a-f]{7,} first$/);
  expect(f.uncommitted).toEqual(["b.txt"]);
  expect(gitFacts(mkdtempSync(join(tmpdir(), "neo-nogit-")))).toEqual({});
});

test("uncommittedIn ignores the note of a project that lives in a sub-folder of its repo", () => {
  const d = gitRepo();
  const sub = join(d, "desks", "dev");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "HANDOFF.md"), "note");
  expect(uncommittedIn(sub)).toEqual([]);
  // The parent repo's own changes are not the sub-folder's work (ADR-0048): a desk under /home/neo
  // was blamed for the root HANDOFF.md.
  writeFileSync(join(d, "HANDOFF.md"), "the repo root's note is NOT this project's note");
  writeFileSync(join(d, "a.txt"), "changed outside the sub-folder");
  expect(uncommittedIn(sub)).toEqual([]);
  writeFileSync(join(sub, "work.ts"), "x");
  expect(uncommittedIn(sub)).toEqual(["desks/dev/work.ts"]);
});

test("uncommittedIn: a folder its repo ignores is not under version control → undefined (ADR-0048)", () => {
  const d = gitRepo();
  writeFileSync(join(d, ".gitignore"), "/agent/\n");
  const desk = join(d, "agent", "desks", "ops");
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "notes.md"), "x");
  writeFileSync(join(d, "a.txt"), "the parent repo's change");
  expect(uncommittedIn(desk)).toBeUndefined();
  expect(gitFacts(desk)).toEqual({});
});

test("gitState: a folder its repo ignores is unversioned; a non-repo folder is unreadable (ADR-0128)", () => {
  const d = gitRepo();
  writeFileSync(join(d, ".gitignore"), "/agent/\n");
  const desk = join(d, "agent", "desks", "research");
  mkdirSync(desk, { recursive: true });
  expect(gitState(desk)).toEqual({ kind: "unversioned" });
  const plain = mkdtempSync(join(tmpdir(), "neo-nogit-"));
  expect(gitState(plain)).toEqual({ kind: "unreadable" });
});

test("gitState: a repo lists its uncommitted files; a clean one is []", () => {
  const d = gitRepo();
  expect(gitState(d)).toEqual({ kind: "repo", files: [] });
  writeFileSync(join(d, "w.ts"), "x");
  expect(gitState(d)).toEqual({ kind: "repo", files: ["w.ts"] });
});

test("async checkout discovery joins visibility and metadata before requesting a fresh status", async () => {
  const d = gitRepo();
  const queries: string[] = [];
  const check = Promise.withResolvers<void>();
  const pending = gitWorktreeStateAsync(d, async (folder, args) => {
    queries.push(args[0]!);
    if (args[0] === "check-ignore") await check.promise;
    return gitRun(folder, args);
  });
  try {
    expect(queries.sort()).toEqual(["check-ignore", "rev-parse"]);
    writeFileSync(join(d, "لغة\nentry"), "late");
  } finally { check.resolve(); }
  const state = await pending;
  expect(state).toEqual(gitWorktreeState(d));
  expect(state.state).toEqual({ kind: "repo", files: ["لغة\nentry"] });
  expect(queries).toEqual(["check-ignore", "rev-parse", "status"]);
});

test("async checkout discovery never accepts a failed, partial or ambiguous inventory", async () => {
  const d = gitRepo();
  for (const [command, status, stdout] of [
    ["rev-parse", 0, "true\n/repo\nsub/\nunexpected\n"],
    ["check-ignore", null, ""], ["check-ignore", 128, ""],
    ["status", 0, "?? unfinished"], ["status", 128, "?? partial\0"],
  ] as const) {
    const calls: string[] = [];
    const observed = await gitWorktreeStateAsync(d, async (folder, args) => {
      calls.push(args[0]!);
      return args[0] === command ? { status, stdout, stderr: "" } : gitRun(folder, args);
    });
    expect(observed.state.kind).toBe("unreadable");
    if (command !== "status") expect(calls).not.toContain("status");
  }
});

test("async checkout discovery matches the existing nested, ignored, unversioned and unborn cases", async () => {
  const d = gitRepo();
  const sub = join(d, " src");
  const hidden = join(d, "hidden");
  mkdirSync(sub);
  mkdirSync(hidden);
  writeFileSync(join(sub, "فصل 1.ts"), "x");
  writeFileSync(join(d, ".gitignore"), "/hidden/\n");
  const unborn = mkdtempSync(join(tmpdir(), "neo-empty-"));
  expect(spawnSync("git", ["-C", unborn, "init", "-q"]).status).toBe(0);
  for (const folder of [d, sub, hidden, unborn, mkdtempSync(join(tmpdir(), "neo-notgit-"))]) {
    expect(await gitWorktreeStateAsync(folder)).toEqual(gitWorktreeState(folder));
  }
});

test("async checkout discovery rejects timed-out Git and over-limit UTF-8 output", async () => {
  const d = gitRepo();
  const slow = await gitRunAsync(d, ["-c", "alias.late=!sleep 3", "late"], 40);
  expect(slow.status).toBeNull();
  writeFileSync(join(d, "text"), "ع".repeat(530000));
  const sha = git(d, ["hash-object", "-w", "text"])?.trim();
  expect(sha).toBeTruthy();
  expect((await gitRunAsync(d, ["cat-file", "blob", sha!])).status).toBeNull();
});

test("async checkout discovery preserves restricted Git environments without blocking other commands", async () => {
  const d = gitRepo();
  const settings = { GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "", GIT_CEILING_DIRECTORIES: d, GIT_TERMINAL_PROMPT: "1", GIT_OPTIONAL_LOCKS: "1" };
  // Ambient GIT_* variables (e.g. GIT_EDITOR) make the reader fall back to the sync path by design; isolate them.
  const ambient = Object.keys(process.env).filter(k => k.startsWith("GIT_") && !(k in settings));
  const before = [...Object.keys(settings), ...ambient].map(k => [k, process.env[k]] as const);
  for (const k of ambient) delete process.env[k];
  let progressed = false;
  const timer = setImmediate(() => { progressed = true; });
  try {
    Object.assign(process.env, settings);
    const alias = 'alias.envcheck=!sleep 0.1 && printf "%s\\n" "$GIT_CONFIG_NOSYSTEM" "${GIT_ALLOW_PROTOCOL-absent}" "$GIT_CEILING_DIRECTORIES" "$GIT_TERMINAL_PROMPT" "$GIT_OPTIONAL_LOCKS"';
    const r = await gitRunAsync(d, ["-c", alias, "envcheck"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`1\n\n${d}\n0\n0\n`);
    expect(progressed).toBe(true);
  } finally {
    clearImmediate(timer);
    for (const [k,v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("async checkout discovery respects an existing alternate index", async () => {
  const d = gitRepo();
  const original = process.env.GIT_INDEX_FILE;
  try {
    process.env.GIT_INDEX_FILE = join(d, ".git", "scratch-index");
    const expected = gitWorktreeState(d);
    expect(expected.state).not.toEqual({ kind: "repo", files: [] });
    expect(await gitWorktreeStateAsync(d)).toEqual(expected);
  } finally {
    if (original === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = original;
  }
});

test("gitState reads worktree metadata once and keeps the exact subfolder prefix", () => {
  const d = gitRepo();
  const sub = join(d, " src");
  mkdirSync(sub);
  writeFileSync(join(d, "a.txt"), "outside the project");
  writeFileSync(join(sub, "changed.ts"), "new");
  writeFileSync(join(sub, "HANDOFF.md"), "note");
  const calls: string[] = [];
  const probe = (folder: string, args: string[]) => {
    calls.push(args[0]!);
    return gitRun(folder, args);
  };
  const run = (folder: string, args: string[]) => {
    calls.push(args[0]!);
    return git(folder, args);
  };
  expect(gitState(sub, probe, run)).toEqual({ kind: "repo", files: [" src/changed.ts"] });
  expect(calls).toEqual(["rev-parse", "check-ignore", "status"]);
});

test("gitState keeps literal arrows, newlines and non-ASCII names and takes only a rename's destination", () => {
  const d = gitRepo();
  expect(gitRun(d, ["mv", "a.txt", "تغيير.txt"]).status).toBe(0);
  writeFileSync(join(d, "a -> b.ts"), "arrow");
  writeFileSync(join(d, "one\ntwo.txt"), "newline");
  expect(uncommittedIn(d)?.sort()).toEqual(["a -> b.ts", "one\ntwo.txt", "تغيير.txt"].sort());
});

test("gitState refuses ambiguous worktree metadata and checks ignore rules even at the root", () => {
  const d = gitRepo();
  const sub = join(d, "line\nbreak");
  mkdirSync(sub);
  expect(gitState(sub)).toEqual({ kind: "unreadable" });
  writeFileSync(join(d, ".gitignore"), "*\n");
  expect(gitState(d)).toEqual({ kind: "repo", files: [] }); // this index contains a tracked file
  const unborn = mkdtempSync(join(tmpdir(), "neo-empty-index-"));
  expect(gitRun(unborn, ["init", "-q"]).status).toBe(0);
  writeFileSync(join(unborn, ".gitignore"), "*\n");
  expect(gitState(unborn)).toEqual({ kind: "unversioned" });
});

test("gitState: git that fails to run or errors is unreadable, never unversioned (fail closed)", () => {
  const d = gitRepo();
  expect(gitState(d, () => ({ status: null, stdout: "", stderr: "" }))).toEqual({ kind: "unreadable" });
  // A repo whose status fails (the rest works) is unreadable too.
  const real = (f: string, a: string[]): string | undefined => git(f, a);
  expect(gitState(d, undefined, (f: string, a: string[]) => (a[0] === "status" ? undefined : real(f, a)))).toEqual({ kind: "unreadable" });
  expect(gitState(d, undefined, () => "?? partial")).toEqual({ kind: "unreadable" });
  expect(gitState(join(d, "no-such-folder"))).toEqual({ kind: "unreadable" });
});

test("gitState: a timeout, a signal or a spawn error inside a repo is unreadable, not unversioned (ADR-0128)", () => {
  const d = gitRepo();
  for (const status of [null, 124, 1, 129]) {
    expect(gitState(d, () => ({ status, stdout: "", stderr: "" }))).toEqual({ kind: "unreadable" });
  }
  // rev-parse works, check-ignore times out: still unreadable.
  const probe = (f: string, a: string[]) => (a[0] === "check-ignore" ? { status: null, stdout: "", stderr: "" } : gitRun(f, a));
  expect(gitState(d, probe)).toEqual({ kind: "unreadable" });
});

// --- Boot recovery of a run the operator stopped (ADR-0167) ---

function stoppedRun(outcome?: "done" | "stopped") {
  const ledger = openLedger(":memory:");
  ledger.recordOrder({ id: "s1", source: "neo", folder: "/p", task: "x", chatId: SUB_CHAT, createdAt: 1 });
  ledger.recordEvent("dispatch_start", { orderId: "s1", folder: "/p", data: { project: "p" }, at: 2 });
  ledger.recordEvent("run_stop_requested", { orderId: "s1", folder: "/p", data: { by: "operator", surface: "web", code: "operator_stop" }, at: Date.UTC(2026, 11, 23, 17, 34) });
  if (outcome) ledger.recordOutcome("s1", outcome, outcome === "done" ? "original result" : "stopped line", 3);
  return ledger;
}
const recoverStopped = (ledger: ReturnType<typeof openLedger>) => {
  recoverInterruptedDispatches(ledger, { now: Date.UTC(2026, 11, 23, 18, 0), windowMs: Date.UTC(2027, 0, 1), lastCommit: () => "head",
    todoNote: () => "[todo] #1 is kept and re-runs by itself" });
  return ledger.pendingDispatcherReports()[0]!.text;
};

test("recovery never tells the company to resume a run the operator stopped", () => {
  for (const outcome of [undefined, "stopped"] as const) {
    const ledger = stoppedRun(outcome);
    const text = recoverStopped(ledger);
    expect(text).toContain("stopped by you from the console at 17:34 UTC");
    expect(text).toContain("Do not retry it or send the task again unless the operator asks");
    expect(text).not.toContain("resume it");
    expect(text).not.toContain("re-runs by itself");
    const end = ledger.listEvents({ kind: "dispatch_end" })[0]!;
    expect(end.data).toMatchObject({ ok: false, stopped: true });
    expect(end.data?.interrupted).toBeUndefined();
  }
});

test("a successful run with a later stop stays completed; a stop before a retry is ignored", () => {
  expect(recoverStopped(stoppedRun("done"))).toContain("original result");
  const retried = stoppedRun();
  retried.recordEvent("todo_retried", { orderId: "s1", data: { from: "stopped" } });
  expect(recoverStopped(retried)).toContain("re-runs by itself");
});
