// WCCA W7 T22 (spec §8.4, T.7): the trailer finish. One follow-up per run, at a settled end, asks the worker to add
// Neo's trailers to its own local commits that lack them; the result line names what is still missing.
import { test, expect } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, type DispatchDeps, type TodoEnd } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { TRAILERS_DEFAULTS, type HistoryCfg } from "../src/engine/history/defaults";
import { trailerFinishLine } from "../src/engine/dispatch-report";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

function project(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-dtf-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir };
}

const cfgWith = (mode: "off" | "ask" | "require"): HistoryCfg => ({ trailers: { ...TRAILERS_DEFAULTS, mode } }) as HistoryCfg;

function makeDeps(mode: "off" | "ask" | "require" = "ask") {
  const replies: Array<{ text: string; priority?: string }> = [];
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text, _p, priority) => void replies.push({ text, priority }),
    askApproval: async () => "deny",
    commitFinish: DEFAULT_COMMIT_FINISH_CFG,
    historyCfg: cfgWith(mode),
  };
  return { d, replies };
}

function drivenStart() {
  const ctl: { h?: RunHandlers; order?: Order; closes: number; followUps: string[]; resolve?: (r: RunResult) => void } = { closes: 0, followUps: [] };
  const start = (o: Order, h: RunHandlers) => {
    ctl.h = h;
    ctl.order = o;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0, active: () => false, interrupt: async () => {}, close: () => void ctl.closes++, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const good: RunResult = { ok: true, sessionId: "s1", summary: "built it", costUsd: 0 };

async function begin(mode: "off" | "ask" | "require", chat = 1, opts: { customer?: boolean } = {}) {
  const { root, dir } = project();
  const { d, replies } = makeDeps(mode);
  if (opts.customer) d.customerSandboxCheck = () => undefined;
  const ends: TodoEnd[] = [];
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, chat, { start: start as never, root, cause: { msgId: 1, threadId: 79 }, hooks: { onEnd: (e) => void ends.push(e) } });
  await waitForObservation("the trailer worker to start", () => !!ctl.h);
  return { d, replies, ends, ctl, dir };
}

const commit = (dir: string, file: string, msg: string, trailers: string[] = []) => {
  writeFileSync(join(dir, file), `${file}\n`);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", msg, ...trailers.flatMap((t) => ["--trailer", t]));
  return sh(dir, "rev-parse", "HEAD");
};

const turnEnd = async (ctl: Awaited<ReturnType<typeof begin>>["ctl"], result = good) => {
  const actions = ctl.closes + ctl.followUps.length;
  ctl.h!.onTurnComplete!(result);
  ctl.h!.onSettled!();
  await waitForObservation("a new follow-up or close", () => ctl.closes + ctl.followUps.length > actions);
};

test("T.7: a local commit without trailers gets ONE follow-up; the run stays open; the next settle closes it", async () => {
  const { d, ctl, dir } = await begin("ask");
  const sha = commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(1);
  expect(ctl.followUps[0]).toContain(sha.slice(0, 7));
  expect(ctl.followUps[0]).toContain("Neo-Trace:");
  expect(ctl.followUps[0]).toContain("Neo-Order:");
  expect(ctl.closes).toBe(0);
  expect(d.ledger.listEvents({ kind: "trailer_finish_sent" })[0]?.data).toMatchObject({ missing: [sha] });
  await turnEnd(ctl); // still missing: never a second follow-up
  expect(ctl.followUps).toHaveLength(1);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
});

test("T.7: nothing missing, nothing sent; the run closes", async () => {
  const { d, ctl, dir, ends } = await begin("ask");
  const t = ctl.order!.task;
  const lines = [...t.matchAll(/^(Neo-(?:Trace|Order|Plan): .+)$/gm)].map((m) => m[1]!).slice(0, 3);
  commit(dir, "b.ts", "feat: b", lines);
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await waitForObservation("the checked trailer report", () => ends.length > 0);
  expect(d.ledger.listEvents({ kind: "trailers_checked" })[0]?.data).toMatchObject({ ok: [expect.any(String)], missing: [] });
});

test("T.4: mode off sends nothing", async () => {
  const { ctl, dir } = await begin("off");
  commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
});

test("a customer lane never gets the trailer finish", async () => {
  const { ctl, dir } = await begin("ask", CUSTOMER_CHAT, { customer: true });
  commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(0);
  ctl.resolve!(good);
});

test("a commit a remote branch holds is never touched (published history)", async () => {
  const { ctl, dir } = await begin("ask");
  commit(dir, "b.ts", "feat: b");
  sh(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
});

test("a wrap-up end is not a settled finish: no trailer follow-up on a failed turn", async () => {
  const { ctl, dir } = await begin("ask");
  commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl, { ...good, ok: false, summary: "boom" });
  expect(ctl.followUps).toHaveLength(0);
  ctl.resolve!(good);
});

test("the result line names the commits still missing after the follow-up, and the first end stands", async () => {
  const { d, ends, ctl, dir } = await begin("ask");
  const sha = commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl);
  expect(ctl.followUps).toHaveLength(1);
  ctl.resolve!({ ok: false, sessionId: "s1", summary: "could not amend", costUsd: 0, apiError: "overloaded" });
  await waitForObservation("the failed amendment report", () => ends.length > 0);
  expect(ends[0]).toMatchObject({ ok: true });
  expect(ends[0]!.summary).toContain("built it");
  expect(ends[0]!.summary).toContain(`⚠ 1 commit without Neo trailers (${sha.slice(0, 7)})`);
  expect(d.ledger.listEvents({ kind: "trailers_checked" })[0]?.data).toMatchObject({ missing: [sha] });
});

test("amended by the follow-up: no warning line", async () => {
  const { ends, ctl, dir } = await begin("ask");
  commit(dir, "b.ts", "feat: b");
  await turnEnd(ctl);
  const lines = [...ctl.followUps[0]!.matchAll(/^(Neo-(?:Trace|Order|Plan): .+)$/gm)].map((m) => m[1]!).slice(0, 3);
  sh(dir, "commit", "--amend", "--no-edit", ...lines.flatMap((l) => ["--trailer", l]));
  ctl.resolve!(good);
  await waitForObservation("the amended commit report", () => ends.length > 0);
  expect(ends[0]!.summary).not.toContain("without Neo trailers");
});

test("trailerFinishLine: singular, plural, and a cap with a count", () => {
  expect(trailerFinishLine([])).toBeUndefined();
  expect(trailerFinishLine(["abcdef0123"])).toBe("⚠ 1 commit without Neo trailers (abcdef0)");
  expect(trailerFinishLine(["aaaaaaa1", "bbbbbbb2"])).toBe("⚠ 2 commits without Neo trailers (aaaaaaa, bbbbbbb)");
  const many = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(7, "0")}x`);
  expect(trailerFinishLine(many)).toContain("+2)");
});
