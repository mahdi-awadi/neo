// Graceful daemon reload: drain running sessions (wrap-up follow-up + bounded window),
// persist every open session's resume target, and re-register them on the next boot so a
// follow-up/dispatch resumes instead of starting cold.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLifecycle, drainAndPersist, restoreSessions, shutdownFailsafeMs, stopFrontends, wrapUpFollowUp, STOP_FRONTENDS_TIMEOUT_MS } from "../src/engine/reload";
import { createRegistry } from "../src/engine/registry";
import { SUB_CHAT } from "../src/engine/chats";
import { startOrder } from "../src/engine/session-runner";
import { openLedger, type OpenSessionRow } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { handleMessage, type PipelineDeps } from "../src/engine/pipeline";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { handleCommand } from "../src/engine/commands";
import { loadConfig } from "../src/config";
import { FACTS_LINE } from "../src/engine/context-policy";
import type { Order, SessionControl } from "../src/types";

test("the shutdown failsafe is derived from the drain window, never a hand-picked literal", () => {
  // The sequence is stopFrontends (≤ its own timeout) THEN drainAndPersist (≤ drainMs), with a
  // bounded interrupt+persist tail — so the failsafe must always exceed drainMs and scale WITH it.
  const drainMs = 90_000;
  const failsafe = shutdownFailsafeMs(drainMs);
  expect(failsafe).toBeGreaterThan(drainMs); // never fire before the drain could legitimately finish
  expect(failsafe).toBe(drainMs + STOP_FRONTENDS_TIMEOUT_MS * 2);
  // Raising the drain window raises the failsafe by the same amount — they can't drift apart.
  expect(shutdownFailsafeMs(drainMs + 30_000) - failsafe).toBe(30_000);
});

test("the shutdown failsafe is capped at the largest timer delay (a larger one fires at once)", () => {
  expect(shutdownFailsafeMs(2_000_000_000, 5_000_000_000)).toBe(2_147_483_647);
});

function order(folder: string, chatId = 7): Order {
  return { id: crypto.randomUUID(), source: "neo", folder, task: "work", chatId, createdAt: 1000 };
}

// --- ledger: open-session snapshot -------------------------------------------------------------

test("ledger saves and takes the open-session snapshot (take clears it)", () => {
  const ledger = openLedger(":memory:");
  const rows: OpenSessionRow[] = [
    { id: "a", name: "gold", folder: "/home/gold", chatId: 7, sdkSessionId: "sdk-1", task: "t", source: "neo", createdAt: 5 },
  ];
  ledger.saveOpenSessions(rows);
  expect(ledger.takeOpenSessions()).toEqual(rows);
  expect(ledger.takeOpenSessions()).toEqual([]); // consumed — a second boot restores nothing
});

test("saveOpenSessions replaces the previous snapshot wholesale", () => {
  const ledger = openLedger(":memory:");
  ledger.saveOpenSessions([{ id: "a", name: "a", folder: "/home/a", chatId: 1, sdkSessionId: "s1", task: "t", source: "neo", createdAt: 1 }]);
  ledger.saveOpenSessions([{ id: "b", name: "b", folder: "/home/b", chatId: 1, sdkSessionId: "s2", task: "t", source: "neo", createdAt: 2 }]);
  const rows = ledger.takeOpenSessions();
  expect(rows.length).toBe(1);
  expect(rows[0].id).toBe("b");
});

// --- lifecycle gate -----------------------------------------------------------------------------

test("lifecycle starts open and flips to draining once", () => {
  const l = createLifecycle();
  expect(l.draining()).toBe(false);
  l.beginDrain();
  expect(l.draining()).toBe(true);
});

test("pipeline refuses new messages while draining", async () => {
  const replies: string[] = [];
  const lifecycle = createLifecycle();
  lifecycle.beginDrain();
  const deps = {
    cfg: loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))),
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c: number, t: string) => void replies.push(t),
    askApproval: async () => "deny" as const,
    lifecycle,
  } satisfies PipelineDeps;
  const run = await handleMessage("do something", 7, deps);
  expect(run).toBeNull();
  expect(replies.join(" ")).toContain("reload");
});

test("dispatch refuses new sub-runs while draining", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-reload-"));
  mkdirSync(join(root, "gold"));
  const lifecycle = createLifecycle();
  lifecycle.beginDrain();
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    lifecycle,
  };
  const out = await dispatchToProject("gold", "task", d, 1, { root });
  expect(out).toContain("reload");
  expect(d.registry.list().length).toBe(0); // nothing registered/started
});

// --- drain --------------------------------------------------------------------------------------

test("the Claude input stream ends after a parked turn without a second prompt", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order(mkdtempSync(join(tmpdir(), "neo-parked-"))));
  const parked = Promise.withResolvers<void>();
  const seen: string[] = [];
  const query = ({ prompt }: { prompt: AsyncIterable<unknown> }) => (async function* () {
    for await (const _ of prompt) {
      seen.push("input");
      yield { type: "system", subtype: "session_state_changed", state: "running" };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    seen.push("end");
  })();
  const run = startOrder(s.order, {
    onMessage: () => {}, onEscalation: async () => "deny", onSettled: () => parked.resolve(),
  }, { query: query as never });
  registry.attachControl(s.id, run);
  const done = run.done.then(() => registry.setStatus(s.id, "idle"));
  await parked.promise;
  expect(run.active?.()).toBe(false);
  const result = await drainAndPersist({ registry, ledger, drainMs: 2000, pollMs: 5 });
  expect(seen).toEqual(["input", "end"]);
  expect(result.interrupted).toEqual([]);
  await done;
});

test("a broken control cannot prevent other sessions from draining or saving their targets", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  for (const kind of ["close", "wrap", "healthy"]) {
    const s = registry.add(order("/home/" + kind));
    registry.setSdkSessionId(s.id, kind);
    registry.attachControl(s.id, {
      active: () => kind === "wrap",
      followUp: () => { throw new Error("wrap failed"); },
      close: () => {
        if (kind === "close") throw new Error("close failed");
        registry.setStatus(s.id, "idle");
      },
      interrupt: async () => { throw new Error("interrupt failed"); },
    });
  }
  const result = await drainAndPersist({ registry, ledger, drainMs: 0 });
  expect(result.drained.length).toBe(1);
  expect(result.interrupted.length).toBe(2);
  expect(ledger.takeOpenSessions().map(row => row.sdkSessionId).sort()).toEqual(["close", "healthy", "wrap"]);
});

test("reload closes a parked SDK input without waking the model or waiting out the drain", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order("/home/parked"));
  registry.setSdkSessionId(s.id, "parked-id");
  const calls: string[] = [];
  registry.attachControl(s.id, {
    active: () => false, queued: () => 0,
    followUp: () => { calls.push("woke"); },
    close: () => { calls.push("closed"); registry.setStatus(s.id, "idle"); },
    interrupt: async () => { calls.push("interrupted"); },
  });
  let t = 0;
  const result = await drainAndPersist({ registry, ledger, drainMs: 90_000, now: () => t, sleep: async ms => { t += ms; } });
  expect(calls).toEqual(["closed"]);
  expect(t).toBe(0);
  expect(result.interrupted).toEqual([]);
  expect(ledger.takeOpenSessions()[0]?.sdkSessionId).toBe("parked-id");
});

for (const state of ["turn", "queued", "tool", "background", "task"] as const) {
  test(`reload waits for ${state} then closes the idle channel once and saves its new resume target`, async () => {
    const registry = createRegistry();
    const ledger = openLedger(":memory:");
    const s = registry.add(order("/home/active"));
    let t = 0;
    const calls: string[] = [];
    registry.attachControl(s.id, {
      active: () => t === 0 && state === "turn",
      queued: () => t === 0 && state === "queued" ? 1 : 0,
      tools: {
        provider: "claude",
        running: () => t === 0 && state === "tool" ? [{ toolUseId: "a", tool: "Bash", summary: "working", since: 0 }] : [],
        liveBackground: () => t === 0 && state === "background" ? [{ toolUseId: "a", taskId: "b" }] : [],
        liveTasks: () => t === 0 && state === "task" ? 1 : 0,
        stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
      },
      followUp: () => { calls.push("wrap:" + t); },
      close: () => { calls.push("close:" + t); },
      interrupt: async () => { calls.push("interrupt"); },
    });
    const result = await drainAndPersist({
      registry, ledger, drainMs: 100, pollMs: 10, now: () => t,
      sleep: async ms => {
        t += ms;
        if (t === 30) {
          registry.setSdkSessionId(s.id, "new-target");
          registry.setStatus(s.id, "idle");
        }
      },
    });
    expect(calls).toEqual(["wrap:0", "close:10"]);
    expect(t).toBe(30);
    expect(result.interrupted).toEqual([]);
    expect(ledger.takeOpenSessions()[0]?.sdkSessionId).toBe("new-target");
  });
}

test("reload avoids writing into an already closed input while its completion settles", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order("/home/settling"));
  const calls: string[] = [];
  registry.attachControl(s.id, {
    closed: () => true, active: () => false, queued: () => 0,
    followUp: () => { calls.push("woke"); },
    close: () => { calls.push("closed"); },
    interrupt: async () => { calls.push("interrupted"); },
  });
  await drainAndPersist({ registry, ledger, drainMs: 1000, pollMs: 5, sleep: async () => { registry.setStatus(s.id, "idle"); } });
  expect(calls).toEqual([]);
});

test("drainAndPersist pushes a wrap-up follow-up and waits for running turns to finish", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order("/home/gold"));
  registry.setSdkSessionId(s.id, "sdk-gold");
  const followUps: string[] = [];
  let interrupted = false;
  const control: SessionControl = {
    followUp: (t) => {
      followUps.push(t);
      // the worker wraps up: turn ends, pipeline marks it idle
      registry.setStatus(s.id, "idle");
    },
    interrupt: async () => void (interrupted = true),
  };
  registry.attachControl(s.id, control);

  const lifecycle = createLifecycle();
  const res = await drainAndPersist({
    registry,
    ledger,
    lifecycle,
    drainMs: 90_000,
    pollMs: 1,
    sleep: async () => {},
  });
  expect(lifecycle.draining()).toBe(true);
  expect(followUps.length).toBe(1);
  expect(followUps[0].toLowerCase()).toContain("commit");
  expect(interrupted).toBe(false); // wrapped up inside the window — never hard-aborted
  expect(res.interrupted).toEqual([]);
  const rows = ledger.takeOpenSessions();
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({ folder: "/home/gold", sdkSessionId: "sdk-gold" });
});

test("drainAndPersist interrupts a session that outlives the drain window", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order("/home/slow"));
  registry.setSdkSessionId(s.id, "sdk-slow");
  let interrupted = false;
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => void (interrupted = true) });

  let t = 0;
  const res = await drainAndPersist({
    registry,
    ledger,
    drainMs: 90_000,
    pollMs: 10_000,
    now: () => t,
    sleep: async (ms) => void (t += ms),
  });
  expect(interrupted).toBe(true);
  expect(res.interrupted).toEqual([s.id]);
  // still persisted — the resume target survives the hard abort
  expect(ledger.takeOpenSessions()[0]).toMatchObject({ folder: "/home/slow", sdkSessionId: "sdk-slow" });
});

// --- where durable facts go: the wrap-up carries the facts line (ADR-0100) ---------------------------------

test("wrapUpFollowUp carries the facts line in front of the wrap-up text", () => {
  const text = wrapUpFollowUp(90_000);
  expect(text.startsWith(FACTS_LINE)).toBe(true);
  expect(text).toContain("Neo is restarting for an engine reload");
  expect(text).toContain("~90s");
});

test("drainAndPersist's wrap-up follow-up carries the facts line for every running session", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const a = registry.add(order("/home/gold"));
  registry.setSdkSessionId(a.id, "sdk-gold");
  const b = registry.add(order("/home/silver"));
  registry.setSdkSessionId(b.id, "sdk-silver");
  const followUps: Record<string, string> = {};
  for (const s of [a, b]) {
    registry.attachControl(s.id, {
      followUp: (t) => {
        followUps[s.order.folder] = t;
        registry.setStatus(s.id, "idle");
      },
      interrupt: async () => {},
    });
  }

  await drainAndPersist({ registry, ledger, drainMs: 90_000, pollMs: 1, sleep: async () => {} });

  expect(followUps["/home/gold"]!.startsWith(FACTS_LINE)).toBe(true);
  expect(followUps["/home/silver"]!.startsWith(FACTS_LINE)).toBe(true);
});

test("drainAndPersist backfills a missing sdk id from the ledger's last session", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const o = order("/home/gold", 7);
  ledger.recordOrder(o);
  ledger.recordSession(o.id, "sdk-from-ledger");
  const s = registry.add(o);
  registry.setStatus(s.id, "idle"); // idle, no live sdk id on the entry
  await drainAndPersist({ registry, ledger, drainMs: 0, pollMs: 1, sleep: async () => {} });
  expect(ledger.takeOpenSessions()[0].sdkSessionId).toBe("sdk-from-ledger");
});

test("wrapUpFollowUp names the deadline", () => {
  expect(wrapUpFollowUp(90_000)).toContain("90s");
});

// --- boot-time restore --------------------------------------------------------------------------

test("restoreSessions re-registers persisted sessions as idle + resumable", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  ledger.saveOpenSessions([
    { id: "a", name: "gold", folder: "/home/gold", chatId: 7, sdkSessionId: "sdk-1", task: "t", source: "neo", createdAt: 5 },
  ]);
  const restored = restoreSessions(registry, ledger, () => 999);
  expect(restored.length).toBe(1);
  const s = registry.findByFolder("/home/gold");
  expect(s).toBeDefined();
  expect(s!.status).toBe("idle");
  expect(s!.sdkSessionId).toBe("sdk-1");
  expect(s!.order.chatId).toBe(7);
  // consumed: a second restore is a no-op
  expect(restoreSessions(registry, ledger).length).toBe(0);
});

test("restoreSessions attaches the sdk id to an already-registered folder instead of duplicating", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const company = registry.add(order("/home/neo/agent", -1));
  registry.setStatus(company.id, "idle");
  ledger.saveOpenSessions([
    { id: "x", name: "agent", folder: "/home/neo/agent", chatId: -1, sdkSessionId: "sdk-co", task: "t", source: "neo", createdAt: 5 },
  ]);
  const restored = restoreSessions(registry, ledger);
  expect(restored.length).toBe(0); // nothing new registered
  expect(registry.list().length).toBe(1);
  expect(registry.get(company.id)!.sdkSessionId).toBe("sdk-co");
});

test("a snapshot from a build with duplicated projects restores only the newest conversation", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const old: OpenSessionRow = {
    id: "first", name: "gold", folder: "/home/gold", chatId: SUB_CHAT, source: "neo", task: "prior task",
    createdAt: 1, sdkSessionId: "old-sdk", sdkProvider: "subscription", cause: { msgId: 1, threadId: 3 },
  };
  const latest = { ...old, id: "last", name: "gold-2", task: "latest task", createdAt: 2,
    sdkSessionId: "latest-sdk", sdkProvider: "codex" as const, cause: { msgId: 2, threadId: 4 } };
  ledger.saveOpenSessions([latest, old]);
  const restored = restoreSessions(registry, ledger);
  expect(restored).toHaveLength(1);
  expect(registry.findByName("gold")).toMatchObject({
    id: latest.id, status: "idle", sdkSessionId: latest.sdkSessionId, sdkProvider: latest.sdkProvider,
    order: { task: latest.task },
  });
  expect(registry.lastCauseOf(latest.id)).toEqual(latest.cause);
  expect(registry.get(old.id)).toBeUndefined();
});

test("restoreSessions falls back to lastSessionFor when the snapshot has no sdk id", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const o = order("/home/gold", 7);
  ledger.recordOrder(o);
  ledger.recordSession(o.id, "sdk-prior");
  ledger.saveOpenSessions([
    { id: o.id, name: "gold", folder: "/home/gold", chatId: 7, sdkSessionId: "", task: "t", source: "neo", createdAt: 5 },
  ]);
  restoreSessions(registry, ledger);
  expect(registry.findByFolder("/home/gold")!.sdkSessionId).toBe("sdk-prior");
});

// --- /reload command ----------------------------------------------------------------------------

test("/reload triggers the injected reload and reports the drain", () => {
  let requested = false;
  const res = handleCommand("/reload", 7, {
    registry: createRegistry(),
    ledger: openLedger(":memory:"),
    trust: openTrustStore(":memory:"),
    requestReload: () => void (requested = true),
  });
  expect(res).not.toBeNull();
  expect(requested).toBe(true);
  expect(res!.text).toContain("reload");
});

test("/reload without a wired reloader says it is unavailable", () => {
  const res = handleCommand("/reload", 7, {
    registry: createRegistry(),
    ledger: openLedger(":memory:"),
    trust: openTrustStore(":memory:"),
  });
  expect(res!.text).toContain("unavailable");
});

// --- frontend stop: confirm the Telegram update offset before exiting ---------------------------

test("stopFrontends awaits every hook (grammy bot.stop() confirms the update offset)", async () => {
  const stopped: string[] = [];
  await stopFrontends([
    async () => void stopped.push("telegram"),
    async () => void stopped.push("web"),
  ]);
  expect(stopped).toEqual(["telegram", "web"]);
});

test("stopFrontends gives up on a hung hook instead of blocking the exit", async () => {
  let resolved = false;
  const hung = () => new Promise<void>(() => {}); // a Bot API call that never returns
  await stopFrontends([hung], { timeoutMs: 5 });
  resolved = true;
  expect(resolved).toBe(true); // reached only if stopFrontends resolved despite the hung hook
});

test("stopFrontends is best-effort: a throwing hook does not stop the others", async () => {
  const stopped: string[] = [];
  await stopFrontends([
    async () => {
      throw new Error("409 Conflict");
    },
    async () => void stopped.push("web"),
  ]);
  expect(stopped).toEqual(["web"]);
});

// --- config -------------------------------------------------------------------------------------

test("config exposes drainWindowMs with a 90s default", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-cfg-"));
  expect(loadConfig(dir).drainWindowMs).toBe(90_000);
});

// ADR-0057: a side lane is single-brief; it is never restored as a session (its todo re-runs from the queue).
test("drainAndPersist never snapshots a side-lane session", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const main = registry.add(order("/home/gold"));
  registry.setSdkSessionId(main.id, "sdk-gold");
  registry.setStatus(main.id, "idle");
  const side = registry.add({ ...order("/home/gold"), id: "side-1" }, Date.now(), { lane: { kind: "ops", projectFolder: "/home/gold", todoId: 3 } });
  registry.setSdkSessionId(side.id, "sdk-side");
  registry.setStatus(side.id, "idle");
  await drainAndPersist({ registry, ledger, lifecycle: createLifecycle(), drainMs: 10, pollMs: 1, sleep: async () => {} });
  expect(ledger.takeOpenSessions().map((r) => r.sdkSessionId)).toEqual(["sdk-gold"]);
});

test("wrap-up texts never let a worker overwrite an existing WIP note", () => {
  const { wrapUpBrief } = require("../src/engine/dispatch");
  for (const text of [wrapUpFollowUp(90_000), wrapUpBrief("hit the stall limit", 75_000)]) {
    expect(text).toContain("read it first");
    expect(text).toContain("append");
    expect(text).toContain("never replace");
  }
});

test("drainAndPersist records its hard interrupt as an engine reload stop (ADR-0167)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order("/home/slow"));
  let seen: unknown;
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async (stop) => void (seen = stop) });

  let t = 0;
  await drainAndPersist({ registry, ledger, drainMs: 1_000, pollMs: 500, now: () => t, sleep: async (ms) => void (t += ms) });

  expect(seen).toMatchObject({ by: { kind: "engine", reason: "engine reload" }, code: "engine_reload" });
  expect(ledger.listEvents({ kind: "run_stop_requested", orderId: s.order.id })[0]?.data).toMatchObject({ by: "engine", code: "engine_reload" });
});
