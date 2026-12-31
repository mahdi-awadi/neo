// ADR-0097 spec §4.1 (F.7): every order in a git folder records its start and end HEAD.
import { test, expect, describe, spyOn } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import * as childProcess from "node:child_process";
import { recordFinishedOrder, recordRunHeads, recordStartedOrder } from "../src/engine/run-heads";
import { dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { handleMessage } from "../src/engine/pipeline";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { loadConfig } from "../src/config";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { VerifyHub } from "../src/engine/verify-hub";
import type { Verification } from "../src/engine/verdict";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };

/** A git project `root/proj` with one commit. */
function project(): { root: string; dir: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-rh-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir, head: sh(dir, "rev-parse", "HEAD") };
}
const commit = (dir: string, file = "a.txt", text = "b\n"): string => {
  writeFileSync(join(dir, file), text);
  sh(dir, "commit", "-qam", "work");
  return sh(dir, "rev-parse", "HEAD");
};
const newOrder = (led: Ledger, id: string, folder: string) =>
  led.recordOrder({ id, source: "neo", folder, task: "t", chatId: -2, createdAt: 1 });

describe("recordRunHeads", () => {
  test("start writes the base, end writes the head, in a git folder", () => {
    const { dir, head } = project();
    const led = openLedger(":memory:");
    newOrder(led, "o1", dir);
    recordRunHeads.start(led, "o1", dir);
    expect(led.orderFacts("o1")).toEqual({ baseSha: head });
    const h2 = commit(dir);
    led.recordOutcome("o1", "done", "s", 2);
    recordRunHeads.end(led, "o1", dir);
    expect(led.orderFacts("o1")).toEqual({ baseSha: head, headSha: h2 });
    expect(led.ordersByHeads([h2]).map((c) => c.orderId)).toEqual(["o1"]);
  });
  test("an existing base or head is never replaced (W1's earlier-base rule wins)", () => {
    const { dir, head } = project();
    const led = openLedger(":memory:");
    newOrder(led, "o1", dir);
    led.setOrderStart("o1", { baseSha: "earlier" });
    recordRunHeads.start(led, "o1", dir);
    expect(led.orderFacts("o1").baseSha).toBe("earlier");
    led.recordOutcome("o1", "done", "s", 2);
    led.setOrderEnd("o1", { headSha: "verified" });
    commit(dir);
    recordRunHeads.end(led, "o1", dir);
    expect(led.orderFacts("o1").headSha).toBe("verified");
    expect(head).toBeTruthy();
  });
  test("a non-git folder records neither", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-rh-plain-"));
    const led = openLedger(":memory:");
    newOrder(led, "o1", dir);
    recordRunHeads.start(led, "o1", dir);
    led.recordOutcome("o1", "done", "s", 2);
    recordRunHeads.end(led, "o1", dir);
    expect(led.orderFacts("o1")).toEqual({});
  });
  test("end before the outcome row exists writes nothing and does not throw", () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    newOrder(led, "o1", dir);
    expect(() => recordRunHeads.end(led, "o1", dir)).not.toThrow();
    expect(led.orderFacts("o1").headSha).toBeUndefined();
  });
  test("a ledger that throws, or one without the methods, never touches the run", () => {
    const { dir } = project();
    const boom = { orderFacts: () => { throw new Error("locked"); }, setOrderStart: () => { throw new Error("locked"); }, setOrderEnd: () => { throw new Error("locked"); } };
    expect(() => recordRunHeads.start(boom as never, "o1", dir)).not.toThrow();
    expect(() => recordRunHeads.end(boom as never, "o1", dir)).not.toThrow();
    expect(() => recordRunHeads.start({} as never, "o1", dir)).not.toThrow();
    expect(() => recordRunHeads.end({} as never, "o1", dir)).not.toThrow();
  });
});

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", ...over,
  };
  return d;
}
function drivenStart() {
  const ctl: { h?: RunHandlers; order?: Order; resolve?: (r: RunResult) => void } = {};
  const start = (o: Order, h: RunHandlers) => {
    ctl.h = h;
    ctl.order = { ...o };
    return {
      followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}

test("start HEAD and commit attribution share one current Git observation after queue admission", async () => {
  const { root, dir, head } = project();
  const deps = makeDeps();
  const { ctl, start } = drivenStart();
  const finished = Promise.withResolvers<void>();
  const commands: string[][] = [];
  let freshHead: string | undefined;
  const run = childProcess.spawnSync;
  const observed = spyOn(childProcess, "spawnSync").mockImplementation(((file: string, args?: readonly string[], options?: childProcess.SpawnSyncOptions) => {
    if (file === "git" && args?.[0] === "-C" && args[1] === dir) commands.push(args.slice(2));
    return run(file, args ?? [], options);
  }) as typeof run);
  try {
    await dispatchToProject("proj", "make a change", deps, 1, {
      start: start as never, root, size: "standard",
      hooks: { recheckLaunch: () => { freshHead ??= commit(dir); return undefined; }, onEnd: () => finished.resolve() },
    });
    await waitForObservation("start on the current HEAD", () => ctl.resolve !== undefined);
    expect(freshHead).not.toBe(head);
    expect(deps.ledger.orderFacts(ctl.order!.id).baseSha).toBe(freshHead);
    const launchQueries = commands.filter(args => args.includes("worktree") || args.join(" ") === "rev-parse HEAD");
    expect(launchQueries).toEqual([["--no-pager", "worktree", "list", "--porcelain", "-z"]]);
    const endHead = commit(dir, "a.txt", "worker change\n");
    ctl.resolve!(good);
    await finished.promise;
    await waitForObservation("attribution from the same observation", () => deps.ledger.runCommitsForOrder(ctl.order!.id).length > 0);
    expect(deps.ledger.runCommitsForOrder(ctl.order!.id).map(row => [row.folder, row.sha])).toEqual([[dir, endHead]]);
  } finally {
    observed.mockRestore();
    ctl.resolve?.(good);
  }
});

test("the launch observation distinguishes a linked checkout's HEAD from its main history folder", () => {
  const { dir, root, head } = project();
  const linked = join(root, "linked checkout");
  sh(dir, "worktree", "add", "-qb", "linked", linked);
  const linkedHead = commit(linked);
  expect(linkedHead).not.toBe(head);
  const store = openLedger(":memory:");
  const order: Order = { id: "linked", source: "neo", folder: linked, task: "t", chatId: 7, createdAt: 1 };
  expect(recordStartedOrder(store, order, undefined, undefined, true)).toEqual({ folder: linked, sha: linkedHead, mainWorktree: dir });
  expect(store.orderFacts(order.id).baseSha).toBe(linkedHead);
  const nested = join(linked, "subdirectory");
  mkdirSync(nested);
  expect(recordStartedOrder(store, { ...order, folder: nested, id: "nested" }, undefined, undefined, true))
    .toEqual({ folder: nested, sha: linkedHead, mainWorktree: dir });
});

test("an inherited Git pager leaves the shared launch observation available", () => {
  const { dir, head } = project();
  const store = openLedger(":memory:");
  const order: Order = { id: "pager", source: "neo", folder: dir, task: "t", chatId: 7, createdAt: 1 };
  const oldPager = process.env.GIT_PAGER;
  try {
    process.env.GIT_PAGER = "cat";
    expect(recordStartedOrder(store, order, undefined, undefined, true)).toEqual({ folder: dir, sha: head, mainWorktree: dir });
    expect(store.orderFacts(order.id).baseSha).toBe(head);
  } finally {
    if (oldPager === undefined) delete process.env.GIT_PAGER;
    else process.env.GIT_PAGER = oldPager;
  }
});

test("an explicitly routed Git launch retains the separate HEAD authority", () => {
  const { dir, head } = project();
  const routed = project().dir;
  const routedHead = commit(routed);
  expect(routedHead).not.toBe(head);
  const old = process.env.GIT_DIR;
  const oldPager = process.env.GIT_PAGER;
  try {
    process.env.GIT_PAGER = "cat";
    process.env.GIT_DIR = join(routed, ".git");
    const store = openLedger(":memory:");
    const order: Order = { id: "routed", source: "neo", folder: dir, task: "t", chatId: 7, createdAt: 1 };
    expect(recordStartedOrder(store, order, undefined, undefined, true)).toEqual({ folder: dir, sha: routedHead });
    expect(store.orderFacts(order.id).baseSha).toBe(routedHead);
  } finally {
    if (old === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = old;
    if (oldPager === undefined) delete process.env.GIT_PAGER;
    else process.env.GIT_PAGER = oldPager;
  }
});
/** A hub that verifies whatever HEAD is at verify time (so the verification head is real). */
function hub(mode: VerifyMode, dir: string): VerifyHub {
  const frozen = { kind: "frozen", hash: "h1", policy: { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [], paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } } };
  const ok = (orderId: string): Verification => ({
    orderId, trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: true }], findings: [], headSha: sh(dir, "rev-parse", "HEAD"), envId: "e", startedAt: 0, endedAt: 1,
  });
  return {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, mode }), modeFor: () => mode, freeze: () => frozen,
    recordClaim: () => {}, latestClaim: () => undefined, verify: async (i: { orderId: string }) => ok(i.orderId),
    reverify: async () => ({ ok: false as const, text: "n/a" }), acceptancePrograms: () => undefined, heldOutRoots: () => [],
  } as unknown as VerifyHub;
}

for (const mode of ["off", "observe"] as const) {
  describe(`F.7 dispatch, verification ${mode}`, () => {
    test("a main-lane dispatch records the base at start and the head at end", async () => {
      const { root, dir, head } = project();
      const d = makeDeps(mode === "off" ? {} : { verify: hub(mode, dir) });
      const { ctl, start } = drivenStart();
      await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
      await wait();
      const id = ctl.order!.id;
      expect(d.ledger.orderFacts(id).baseSha).toBe(head);
      expect(d.ledger.orderFacts(id).headSha).toBeUndefined(); // not ended yet
      const h2 = commit(dir);
      ctl.resolve!(good);
      await wait(80);
      expect(d.ledger.orderFacts(id)).toMatchObject({ todoId: 7, baseSha: head, headSha: h2 });
      expect(d.ledger.ordersByHeads([h2])[0]).toMatchObject({ orderId: id, todoId: 7, folder: dir });
    });

    test("a code side lane records heads from its worktree", async () => {
      const { root, dir, head } = project();
      const wtRoot = mkdtempSync(join(tmpdir(), "neo-rh-wt-"));
      const d = makeDeps({
        lanes: { enabled: true, maxSidePerProject: 1, maxDispatchesHost: 3, worktreeRoot: wtRoot, noLaneClassifier: "none" },
        ...(mode === "off" ? {} : { verify: hub(mode, dir) }),
      });
      const { ctl, start } = drivenStart();
      await dispatchToProject("proj", "fix a.txt", d, 1, { start: start as never, root, lane: { kind: "code", todoId: 9 } });
      await wait();
      const wt = ctl.order!.folder;
      expect(wt).toBe(join(wtRoot, "proj-side-9"));
      expect(d.ledger.orderFacts(ctl.order!.id).baseSha).toBe(head);
      const h2 = commit(wt);
      ctl.resolve!(good);
      await wait(120);
      expect(existsSync(wt)).toBe(false); // the worktree is gone; the head was read before
      expect(d.ledger.orderFacts(ctl.order!.id).headSha).toBe(h2);
    });
  });
}

test("F.7 a non-git project dispatch records neither", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-rh-plain-"));
  mkdirSync(join(root, "plain"));
  const d = makeDeps();
  const { ctl, start } = drivenStart();
  await dispatchToProject("plain", "x", d, 1, { start: start as never, root, todoId: 3 });
  await wait();
  ctl.resolve!(good);
  await wait(60);
  expect(d.ledger.orderFacts(ctl.order!.id)).toEqual({ todoId: 3 });
});

test("a failed order link or outcome rolls back the associated writes", () => {
  const { dir } = project();
  const store = openLedger(":memory:");
  const order: Order = { id: "rollback", source: "neo", folder: dir, task: "t", chatId: 7, createdAt: 1 };
  expect(() => recordStartedOrder({
    ...store,
    setOrderStart(id, facts) {
      if (facts.todoId) throw Error("link unavailable");
      store.setOrderStart(id, facts);
    },
  }, order, undefined, 7)).toThrow("link unavailable");
  expect(store.orderById(order.id)).toBeUndefined();
  recordStartedOrder(store, order);
  expect(() => recordFinishedOrder({
    ...store, recordOutcome() { throw Error("outcome unavailable"); },
  }, order, { status: "done", summary: "ok", sessionId: "pending" })).toThrow("outcome unavailable");
  expect(store.lastSessionFor(dir, order.chatId)).toBeUndefined();
  expect(store.getOutcome(order.id)).toBeUndefined();
});

test("private completion samples before writing and never substitutes the host HEAD", () => {
  const { dir } = project();
  const store = openLedger(":memory:");
  let writing = false;
  const reads: boolean[] = [];
  const ledger: Ledger = {
    ...store,
    transaction(fn) {
      writing = true;
      try { return store.transaction(fn); } finally { writing = false; }
    },
  };
  for (const sha of [undefined, "private"]) {
    const order: Order = { id: sha ?? "unavailable", source: "neo", folder: dir, task: "t", chatId: 1, createdAt: 1 };
    ledger.recordOrder(order);
    const seen = recordFinishedOrder(ledger, order, {
      status: "done", summary: "ok", readHead: () => { reads.push(writing); return sha; },
      facts: sha ? { headSha: "verified" } : undefined,
    });
    expect(seen.sha).toBe(sha);
    expect(ledger.orderFacts(order.id).headSha).toBe(sha ? "verified" : undefined);
  }
  expect(reads).toEqual([false, false]);
});

test("an observation from a different folder cannot supply a run head", () => {
  const { dir } = project();
  const ledger = openLedger(":memory:");
  newOrder(ledger, "mismatch", dir);
  const other = { folder: join(dir, "other"), sha: "wrong" };
  expect(recordRunHeads.start(ledger, "mismatch", dir, other)).toBeUndefined();
  ledger.recordOutcome("mismatch", "done", "ok");
  expect(recordRunHeads.end(ledger, "mismatch", dir, other)).toBeUndefined();
  expect(ledger.orderFacts("mismatch")).toEqual({});
});

for (const path of ["dispatch", "interactive"]) {
  test(`${path}: a second reader sees the order and completion with all of their Git and session facts`, async () => {
    const { dir, root, head } = project();
    const db = join(root, "orders.db");
    const store = openLedger(db);
    const reader = openLedger(db, { readonly: true });
    const partial: string[] = [];
    let order: Order | undefined;
    const ledger: Ledger = {
      ...store,
      recordOrder(o, opts) {
        store.recordOrder(o, opts);
        if (!order && reader.orderById(o.id) && !reader.orderFacts(o.id).baseSha) partial.push("order without baseline");
        order = o;
      },
      recordSession(id, sdkId, provider) {
        store.recordSession(id, sdkId, provider);
        if (reader.lastSessionFor(dir, order!.chatId) === sdkId && !reader.getOutcome(id)) partial.push("session without result");
      },
      recordOutcome(id, status, summary, at) {
        store.recordOutcome(id, status, summary, at);
        if (reader.getOutcome(id) && !reader.orderFacts(id).headSha) partial.push("result without head");
      },
    };
    const { ctl, start } = drivenStart();
    const d = makeDeps({ ledger });
    if (path === "dispatch") {
      await dispatchToProject("proj", "work", d, 1, { start: start as never, root, todoId: 7 });
    } else {
      await handleMessage(`/open ${dir} work`, 9, { ...d, cfg: loadConfig(root), start } as never);
    }
    await waitForObservation("worker start", () => !!ctl.resolve);
    const { id, chatId } = ctl.order!;
    expect(reader.orderFacts(id)).toMatchObject({ baseSha: head, ...(path === "dispatch" ? { todoId: 7 } : {}) });
    const next = commit(dir);
    ctl.resolve!(good);
    await waitForObservation("result", () => !!reader.getOutcome(id));
    expect(reader.orderFacts(id).headSha).toBe(next);
    expect(reader.lastSessionFor(dir, chatId)).toBe(good.sessionId);
    expect(partial).toEqual([]);
  });
}

test("F.7 an operator-session turn records the base at start and the head at end", async () => {
  const { dir, head } = project();
  const ledger = openLedger(":memory:");
  const cfgDir = mkdtempSync(join(tmpdir(), "neo-rh-cfg-"));
  let finish!: (r: RunResult) => void;
  const done = new Promise<RunResult>((res) => (finish = res));
  const start = () => ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done });
  const base = {
    cfg: loadConfig(cfgDir), ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "allow" as const, start,
  };
  const run = await handleMessage(`/open ${dir} do the thing`, 9, base as never);
  const id = ledger.listRecent()[0]!.id;
  expect(ledger.orderFacts(id).baseSha).toBe(head);
  const h2 = commit(dir);
  finish(good);
  await run!.done;
  await wait();
  expect(ledger.orderFacts(id)).toEqual({ baseSha: head, headSha: h2 });
  expect(SUB_CHAT).toBeDefined();
});
