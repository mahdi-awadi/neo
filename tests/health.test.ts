import { test, expect } from "bun:test";
import { createHealthMonitor, type HealthCfg } from "../src/engine/health";

// The old "report on every change" behaviour: one sample is enough, no cooldown, no digest.
const CFG: HealthCfg = { everyMs: 60_000, lagWarnMs: 2_000, rssWarnMb: 1_024, lagSustainSamples: 1, lagRecoverSamples: 1, lagAlertCooldownMs: 0, lagDigestSpikes: 0 };

function rig(cfg: HealthCfg = CFG) {
  const out: string[] = [];
  let rss = 100 * 1024 * 1024;
  let dbOk = true;
  let clock = 0;
  const m = createHealthMonitor({
    cfg: () => cfg,
    now: () => clock,
    rssBytes: () => rss,
    dbPing: () => {
      if (!dbOk) throw new Error("database is locked");
    },
    report: (t) => void out.push(t),
  });
  return { m, out, tick: (ms: number) => void (clock += ms), setRss: (mb: number) => void (rss = mb * 1024 * 1024), setDb: (ok: boolean) => void (dbOk = ok) };
}

test("healthy samples say nothing", () => {
  const x = rig();
  x.m.sample({ lagMs: 10 });
  x.m.sample({ lagMs: 10 });
  expect(x.out).toEqual([]);
});

test("each metric reports once when it degrades and once when it recovers", () => {
  const x = rig();
  x.m.sample({ lagMs: 5_000 });
  x.m.sample({ lagMs: 6_000 }); // still degraded: no repeat
  expect(x.out).toHaveLength(1);
  expect(x.out[0]).toContain("event-loop lag 5000ms");
  x.m.sample({ lagMs: 5 });
  expect(x.out[1]).toContain("recovered");

  x.setRss(2_048);
  x.setDb(false);
  x.m.sample({ lagMs: 5 });
  expect(x.out.slice(2).join("\n")).toContain("memory 2048 MB");
  expect(x.out.slice(2).join("\n")).toContain("ledger unreachable: database is locked");
});

test("a sample never throws", () => {
  const m = createHealthMonitor({
    cfg: () => CFG,
    rssBytes: () => {
      throw new Error("no rss");
    },
    dbPing: () => {},
    report: () => {
      throw new Error("channel down");
    },
  });
  expect(() => m.sample({ lagMs: 99_999 })).not.toThrow();
});

// ── event-loop lag hysteresis, cooldown and fold (the 200-message flap) ─────────────────────────

const MIN = 60_000;
const QUIET: HealthCfg = { ...CFG, lagSustainSamples: 3, lagRecoverSamples: 3, lagAlertCooldownMs: 30 * MIN, lagDigestSpikes: 10 };

/** Feed one lag sample a minute apart. */
function feed(x: ReturnType<typeof rig>, lags: number[]) {
  for (const l of lags) {
    x.m.sample({ lagMs: l });
    x.tick(MIN);
  }
}

test("isolated spikes never reach the operator one by one", () => {
  const x = rig(QUIET);
  feed(x, [27_081, 5, 22_304, 5, 9_388, 5, 10_702, 5]); // the flap: one bad sample, then fine
  expect(x.out).toEqual([]);
});

test("lag over the limit for N samples in a row alerts once; recovery needs M healthy samples in a row", () => {
  const x = rig(QUIET);
  feed(x, [5_000, 6_000]);
  expect(x.out).toEqual([]); // 2 of 3
  feed(x, [7_000]);
  expect(x.out).toHaveLength(1);
  expect(x.out[0]).toContain("degraded");
  expect(x.out[0]).toContain("event-loop lag 7000ms");
  feed(x, [8_000, 5, 5]); // 2 healthy: not yet recovered
  expect(x.out).toHaveLength(1);
  feed(x, [8_000, 5, 5, 5]); // a bad sample resets the healthy run; then 3 healthy
  expect(x.out).toHaveLength(2);
  expect(x.out[1]).toContain("recovered");
});

test("a degraded alert inside the cooldown waits; it is sent once the cooldown is over and the lag is still there", () => {
  const x = rig(QUIET);
  feed(x, [5_000, 5_000, 5_000]); // alert at t=2m
  feed(x, [5, 5, 5]); // recovered
  expect(x.out).toHaveLength(2);
  feed(x, [5_000, 5_000, 5_000, 5_000, 5_000, 5_000]); // sustained again, 10 min later: inside the cooldown
  expect(x.out).toHaveLength(2);
  x.tick(30 * MIN);
  feed(x, [5_000]); // cooldown over, still bad
  expect(x.out).toHaveLength(3);
  expect(x.out[2]).toContain("degraded");
});

test("spikes seen inside the cooldown are counted and folded into the next message", () => {
  const x = rig(QUIET);
  feed(x, [5_000, 5_000, 5_000]);
  feed(x, [5, 5, 5]);
  for (let i = 0; i < 5; i++) feed(x, [27_081, 5]); // 5 more spikes, one by one
  expect(x.out).toHaveLength(2);
  x.tick(30 * MIN);
  feed(x, [3_000, 3_000, 3_000]);
  expect(x.out).toHaveLength(3);
  expect(x.out[2]).toMatch(/spiked 8× in \d+m, max 27s/);
});

test("a recovery always follows an alert, even inside the cooldown, and says how many spikes there were", () => {
  const x = rig(QUIET);
  feed(x, [5_000, 5_000, 5_000, 12_000, 5, 5, 5]);
  expect(x.out).toHaveLength(2);
  expect(x.out[1]).toContain("recovered");
  expect(x.out[1]).toMatch(/spiked/);
});

test("many isolated spikes in one cooldown window are sent as ONE digest, then the window restarts", () => {
  const x = rig(QUIET);
  for (let i = 0; i < 40; i++) feed(x, [27_081, 5]); // 80 minutes of flapping
  // a digest every cooldown window at most: 80 min / 30 min = at most 2, never 40
  expect(x.out.length).toBeGreaterThanOrEqual(1);
  expect(x.out.length).toBeLessThanOrEqual(3);
  expect(x.out[0]).toMatch(/spiked \d+× in \d+m, max 27s/);
});

test("a lag run that has reached the limit never alerts twice without a recovery in between", () => {
  const x = rig(QUIET);
  feed(x, Array(200).fill(9_000));
  expect(x.out.filter((t) => t.includes("degraded"))).toHaveLength(1);
});

test("lag alerts carry the host note; a throwing note changes nothing", () => {
  const out: string[] = [];
  const m = createHealthMonitor({ cfg: () => CFG, rssBytes: () => 1, dbPing: () => {}, report: (t) => void out.push(t), context: () => "host: load 70.9 · CPU steal 70%" });
  m.sample({ lagMs: 9_000 });
  expect(out[0]).toContain("host: load 70.9 · CPU steal 70%");
  const m2 = createHealthMonitor({ cfg: () => CFG, rssBytes: () => 1, dbPing: () => {}, report: (t) => void out.push(t), context: () => { throw new Error("x"); } });
  m2.sample({ lagMs: 9_000 });
  expect(out[1]).toContain("event-loop lag 9000ms");
});

test("maintenance yields on a late sample and resumes after healthy samples independently of alert cooldown", () => {
  const { m, out, setDb } = rig({ ...CFG, lagSustainSamples: 3, lagRecoverSamples: 2 });
  expect(m.constrained()).toBe(false);
  m.sample({ lagMs: CFG.lagWarnMs + 1 });
  expect(m.constrained()).toBe(true);
  expect(out).toEqual([]);
  m.sample({ lagMs: 0 });
  expect(m.constrained()).toBe(true);
  m.sample({ lagMs: 0 });
  expect(m.constrained()).toBe(false);
  setDb(false);
  m.sample({ lagMs: 0 });
  expect(m.constrained()).toBe(true);
  setDb(true);
  m.sample({ lagMs: 0 });
  expect(m.constrained()).toBe(false);
});
