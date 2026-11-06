import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { runGate, configureLoopBuiltins } from "../src/engine/loop-gate";
import { incidentSweepGate, incidentActionsGate } from "../src/engine/incident-sweep";
import { incidentBrief } from "../src/engine/incidents";
import { DEFAULT_INCIDENTS_CFG } from "../src/engine/diagnose-cfg";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import type { NeoConfig } from "../src/config";
import type { LoopDef } from "../src/engine/loops";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 6, 12, 0, 0);
const FOLDER = "/work/shop";
const loop = (name: string): LoopDef => ({ name, folder: FOLDER, gate: { kind: "builtin", name } }) as unknown as LoopDef;

function cfgOf(o: { incidents?: Record<string, unknown>; mode?: "off" | "observe" | "enforce"; bug?: boolean } = {}): NeoConfig {
  return {
    incidents: { ...DEFAULT_INCIDENTS_CFG, enabled: true, ...o.incidents },
    verify: { ...DEFAULT_VERIFY_CFG, mode: o.mode ?? "enforce", bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: o.bug ?? true } },
  } as unknown as NeoConfig;
}

function seed(led: Ledger, fp: string, over: { events?: number; lastSeen?: number; project?: string } = {}) {
  return led.upsertIncidentFromSource(
    { fingerprint: fp, title: `Boom ${fp}`, count: over.events ?? 5, firstSeen: T0 - DAY, lastSeen: over.lastSeen ?? T0 - 1000,
      project: over.project ?? "shop", folder: FOLDER, source: "command", env: "dev" } as never, T0,
  ).row;
}

function fake(led: Ledger, opts: { launcher?: boolean; trace?: boolean } = {}) {
  const submits: Array<Record<string, unknown>> = [];
  const roots: Array<Record<string, unknown>> = [];
  const todo = {
    launcher: () => (opts.launcher === false ? undefined : { deps: { tag: "deps" }, replyChat: 7 }),
    submit: async (p: Record<string, unknown>) => {
      submits.push(p);
      const t = led.addTodo({ project: "shop", folder: FOLDER, brief: String(p.brief), workClass: "background", createdBy: "company", ...(p.incidentId !== undefined ? { incidentId: p.incidentId as number } : {}) }, T0);
      return `queued as #${t.id} for shop\nmore text`;
    },
  };
  const trace = { root: (p: Record<string, unknown>) => (roots.push(p), { threadId: roots.length }) };
  return { submits, roots, todo: todo as never, trace: opts.trace === false ? undefined : (trace as never) };
}

const run = (live: boolean, led: Ledger, cfg: NeoConfig, f: ReturnType<typeof fake>, name = "incident-sweep") =>
  incidentSweepGate(loop(name), { observe: !live, how: "scheduled" }, { cfg, ledger: led as never, now: () => T0, todo: f.todo, ...(f.trace ? { trace: f.trace } : {}) });

describe("incident-sweep", () => {
  test("live: one bug todo per selected incident, fields set, attempts bumped (2.9.2)", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a", { events: 50 });
    seed(led, "b", { events: 5 });
    const f = fake(led);
    const r = await run(true, led, cfgOf({ incidents: { sweep: { ...DEFAULT_INCIDENTS_CFG.sweep, topN: 1 } } }), f);
    expect(f.submits).toHaveLength(1);
    expect(f.submits[0]).toMatchObject({ project: FOLDER, brief: incidentBrief(a), workClass: "background", workKind: "bug", engineSize: "standard", incidentId: a.id, cause: { threadId: 1 } });
    expect(f.roots[0]).toMatchObject({ origin: "loop", title: `incident #${a.id}`, project: "shop", folder: FOLDER });
    expect(led.incidentById(a.id)!.sweepAttempts).toBe(1);
    expect(r).toEqual({ fire: true, context: `#${a.id} → queued as #1 for shop` });
  });

  test("a second fire queues none while those todos are open (2.9.3)", async () => {
    const led = openLedger(":memory:");
    seed(led, "a");
    const f = fake(led);
    await run(true, led, cfgOf(), f);
    const r2 = await run(true, led, cfgOf(), f);
    expect(f.submits).toHaveLength(1);
    expect(r2.fire).toBe(false);
  });

  test("a waiting todo counts as open", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const t = led.addTodo({ project: "shop", folder: FOLDER, brief: "b", workClass: "background", createdBy: "company", incidentId: a.id }, T0 - 5000);
    led.updateTodo(t.id, { status: "waiting" });
    const f = fake(led);
    const r = await run(true, led, cfgOf(), f);
    expect(f.submits).toHaveLength(0);
    expect(r.fire).toBe(false);
  });

  test("a failed todo within retryAfterDays holds the incident back; an old one does not", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const t = led.addTodo({ project: "shop", folder: FOLDER, brief: "b", workClass: "background", createdBy: "company", incidentId: a.id }, T0 - 30 * DAY);
    led.updateTodo(t.id, { status: "failed", endedAt: T0 - DAY });
    const f = fake(led);
    expect((await run(true, led, cfgOf(), f)).fire).toBe(false);
    led.updateTodo(t.id, { endedAt: T0 - 30 * DAY });
    expect((await run(true, led, cfgOf(), f)).fire).toBe(true);
  });

  test("the daily cap: todos made today shrink the room; none left pauses (2.9.4)", async () => {
    const led = openLedger(":memory:");
    for (const fp of ["a", "b", "c", "d"]) seed(led, fp);
    const f = fake(led);
    const cfg = cfgOf({ incidents: { sweep: { ...DEFAULT_INCIDENTS_CFG.sweep, topN: 5, maxTodosPerDay: 3 } } });
    const r1 = await run(true, led, cfg, f);
    expect(f.submits).toHaveLength(3);
    expect(r1.fire).toBe(true);
    const r2 = await run(true, led, cfg, f);
    expect(r2).toEqual({ fire: false, detail: "paused at the daily cap" });
    expect(f.submits).toHaveLength(3);
  });

  test("a submit that makes no todo (held or refused) does not count as an attempt", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const f = fake(led);
    const held = { ...(f.todo as any), submit: async () => "held: the project is paused" };
    const r = await run(true, led, cfgOf(), { ...f, todo: held as never });
    expect(r).toMatchObject({ fire: true });
    expect(led.incidentById(a.id)!.sweepAttempts).toBe(0);
  });

  test("observe lists the incidents and queues and writes nothing (2.9.5)", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const f = fake(led);
    const r = await run(false, led, cfgOf(), f);
    expect(r.fire).toBe(true);
    expect((r as { context: string }).context).toContain("🔎 observe · would queue bug todos for:");
    expect((r as { context: string }).context).toContain(`#${a.id}`);
    expect(f.submits).toHaveLength(0);
    expect(f.roots).toHaveLength(0);
    expect(led.incidentById(a.id)!.sweepAttempts).toBe(0);
  });

  test("verification off and the bug flow off each refuse with the reason (2.9.7)", async () => {
    const led = openLedger(":memory:");
    seed(led, "a");
    const f = fake(led);
    for (const c of [cfgOf({ mode: "off" }), cfgOf({ bug: false })]) {
      const r = await run(true, led, c, f);
      expect(r).toMatchObject({ fire: false, error: true });
      expect((r as { detail: string }).detail).toBe("the sweep needs verify mode observe or enforce and the bug flow for shop");
    }
    expect(f.submits).toHaveLength(0);
  });

  test("incidents off: a quiet skip; no launcher: a gate error; no todo queue: a gate error", async () => {
    const led = openLedger(":memory:");
    seed(led, "a");
    const off = await run(true, led, cfgOf({ incidents: { enabled: false } }), fake(led));
    expect(off.fire).toBe(false);
    expect((off as { error?: true }).error).toBeUndefined();
    const nl = await run(true, led, cfgOf(), fake(led, { launcher: false }));
    expect(nl).toEqual({ fire: false, error: true, detail: "the todo queue is not ready" });
    const none = await incidentSweepGate(loop("incident-sweep"), { observe: false, how: "scheduled" }, { cfg: cfgOf(), ledger: led as never });
    expect(none).toMatchObject({ fire: false, error: true });
  });

  test("without a trace the todo is submitted with no cause", async () => {
    const led = openLedger(":memory:");
    seed(led, "a");
    const f = fake(led, { trace: false });
    await run(true, led, cfgOf(), f);
    expect(f.submits[0]).not.toHaveProperty("cause");
  });

  test("it is registered in the gate runner and never touches git or publication", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const f = fake(led);
    configureLoopBuiltins({ cfg: () => cfgOf(), ledger: led, now: () => T0, todo: f.todo, ...(f.trace ? { trace: f.trace } : {}) });
    const r = await runGate(loop("incident-sweep"), { observe: false, how: "scheduled" }, { loops: DEFAULT_LOOPS_CFG });
    configureLoopBuiltins(undefined);
    expect(r).toMatchObject({ fire: true });
    expect(f.submits[0]!.incidentId).toBe(a.id);
    const src = readFileSync(new URL("../src/engine/incident-sweep.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/Bun\.spawn|spawnSync|child_process|git-read|["'`]git["'`]|git push|["'`]push["'`]|publish/i);
  });
});

const openItems = (led: Ledger, source: "incident" | "verify") => led.attentionRows("shop", source).filter((r) => r.resolvedAt === undefined);

describe("incident-actions", () => {
  const act = (led: Ledger, now: number, cfg = cfgOf()) =>
    incidentActionsGate(loop("incident-actions"), { observe: false, how: "scheduled" }, { cfg, ledger: led as never, now: () => now });

  test("opens and resolves items as the rows change, stays silent (2.10.1, 2.10.2)", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    const later = T0 + 4 * DAY;
    const r = await act(led, later);
    expect(r).toEqual({ fire: false, detail: "reconciled" });
    const items = openItems(led, "incident");
    expect(items.map((i) => i.kind)).toEqual(["incident_no_todo"]);
    led.addTodo({ project: "shop", folder: FOLDER, brief: "b", workClass: "background", createdBy: "company", incidentId: a.id }, later);
    expect(await act(led, later + 1000)).toEqual({ fire: false, detail: "reconciled" });
    expect(openItems(led, "incident")).toEqual([]);
  });

  test("observe mode writes no action item", async () => {
    const led = openLedger(":memory:");
    seed(led, "a");
    const r = await incidentActionsGate(loop("incident-actions"), { observe: true, how: "scheduled" }, { cfg: cfgOf(), ledger: led as never, now: () => T0 + 4 * DAY });
    expect(r).toMatchObject({ fire: false });
    expect(openItems(led, "incident")).toEqual([]);
  });

  test("another source's items are not resolved by it", async () => {
    const led = openLedger(":memory:");
    const verify = { project: "shop", folder: FOLDER, source: "verify" as const, kind: "verify_failed", key: "k", title: "t", severity: "normal" as const };
    const { raise } = await import("../src/engine/attention");
    raise(led, verify as never, T0);
    await act(led, T0 + DAY);
    expect(openItems(led, "verify")).toHaveLength(1);
  });

  test("a failing ledger read changes nothing (error)", async () => {
    const led = openLedger(":memory:");
    const a = seed(led, "a");
    await act(led, T0 + 4 * DAY);
    expect(openItems(led, "incident")).toHaveLength(1);
    const broken = new Proxy(led, { get: (t, k) => (k === "todosForIncident" ? () => { throw new Error("db"); } : (t as never)[k]) });
    const r = await incidentActionsGate(loop("incident-actions"), { observe: false, how: "scheduled" }, { cfg: cfgOf(), ledger: broken as never, now: () => T0 + 5 * DAY });
    expect(r).toEqual({ fire: false, detail: "reconciled" });
    expect(openItems(led, "incident")).toHaveLength(1);
    expect(a.id).toBeGreaterThan(0);
  });

  test("registered in the gate runner", async () => {
    const led = openLedger(":memory:");
    configureLoopBuiltins({ cfg: () => cfgOf(), ledger: led, now: () => T0 });
    const r = await runGate(loop("incident-actions"), { observe: false, how: "scheduled" }, { loops: DEFAULT_LOOPS_CFG });
    configureLoopBuiltins(undefined);
    expect(r).toEqual({ fire: false, detail: "reconciled" });
  });
});
