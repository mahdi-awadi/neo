// The engine's self-health check (ADR-0010): event-loop lag (timer drift), resident memory, and a
// `SELECT 1` on the ledger, sampled on an interval. Each metric reports ONCE when it crosses its
// threshold and once when it recovers — a degraded engine is announced, never repeated every minute.
//
// Event-loop lag is noisy on a busy shared host (swap, load): a lone late timer is not an outage. So lag
// alone has damping: it alerts only after `lagSustainSamples` bad samples in a row, recovers only after
// `lagRecoverSamples` good ones, sends at most one degraded alert per `lagAlertCooldownMs`, and counts the
// spikes it did not send so the next message says "lag spiked 37× in 30m, max 27s". When isolated spikes
// pile up without ever being sustained, one digest goes out per cooldown window (`lagDigestSpikes`).
export interface HealthCfg {
  /** How often the daemon samples. 0 turns the check off. */
  everyMs: number;
  /** Event-loop lag (how late the sample timer fired) above which the engine is degraded. */
  lagWarnMs: number;
  /** Resident memory (MB) above which the engine is degraded. */
  rssWarnMb: number;
  /** Lag samples over the limit IN A ROW before the first degraded alert. */
  lagSustainSamples: number;
  /** Lag samples back under the limit IN A ROW before the "recovered" message. */
  lagRecoverSamples: number;
  /** At most one degraded alert (or digest) per this many ms; the spikes it holds back are counted and folded into the next message. 0 = no cooldown. */
  lagAlertCooldownMs: number;
  /** This many unsent spikes inside one cooldown window send one digest, even if none was sustained. 0 = no digest. */
  lagDigestSpikes: number;
}

export interface HealthMonitor {
  /** One sample. `lagMs` = how late the timer that called this fired. Never throws. */
  sample(s: { lagMs: number }): void;
}

type Metric = "memory" | "ledger";

/** "12m" under two hours, else "3h". */
function span(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 120 ? `${m}m` : `${Math.round(m / 60)}h`;
}

export function createHealthMonitor(d: {
  cfg: () => HealthCfg;
  rssBytes: () => number;
  /** Throws when the ledger cannot be read. */
  dbPing: () => void;
  report: (text: string) => void;
  /** The clock (ms); tests inject it. */
  now?: () => number;
  /** A short note on the host (load, CPU steal, swap), read at every sample and added to lag alerts, so the operator can tell a starved host from a blocked engine. Never throws. */
  context?: () => string;
}): HealthMonitor & { constrained(): boolean } {
  const now = d.now ?? Date.now;
  const send = (text: string) => {
    try {
      d.report(text);
    } catch {
      // reporting is best-effort
    }
  };
  const degraded = new Set<Metric>();
  let recoverySamples = 0;
  // Lag damping state (see the header).
  const lag = { over: 0, ok: 0, announced: false, lastSentAt: undefined as number | undefined, windowStart: now(), spikes: 0, max: 0 };
  const foldText = (t: number) => ` — lag spiked ${lag.spikes}× in ${span(t - lag.windowStart)}, max ${(lag.max / 1000).toFixed(lag.max < 10_000 ? 1 : 0).replace(/\.0$/, "")}s`;
  const sent = (t: number) => {
    lag.lastSentAt = t;
    lag.windowStart = t;
    lag.spikes = 0;
    lag.max = 0;
  };
  const lagSample = (lagMs: number, cfg: HealthCfg) => {
    const t = now();
    let ctx = "";
    try {
      ctx = d.context?.() ?? "";
    } catch {
      ctx = "";
    }
    const note = ctx ? `\n${ctx}` : "";
    const cooled = lag.lastSentAt === undefined || t - lag.lastSentAt >= cfg.lagAlertCooldownMs;
    if (lagMs > cfg.lagWarnMs) {
      lag.over++;
      lag.ok = 0;
      lag.spikes++;
      lag.max = Math.max(lag.max, lagMs);
      if (lag.announced) return;
      if (lag.over >= cfg.lagSustainSamples && cooled) {
        send(`🩺 engine degraded — event-loop lag ${Math.round(lagMs)}ms (limit ${cfg.lagWarnMs}ms)${lag.spikes > lag.over ? foldText(t) : ""}${note}`);
        lag.announced = true;
        sent(t);
        return;
      }
    } else {
      lag.ok++;
      lag.over = 0;
      if (lag.announced && lag.ok >= cfg.lagRecoverSamples) {
        send(`🩺 engine event-loop lag recovered${lag.spikes > 0 ? foldText(t) : ""}`);
        lag.announced = false;
        sent(t);
        return;
      }
    }
    // Isolated spikes that never lasted: one digest per cooldown window, never one message each.
    if (!lag.announced && cfg.lagDigestSpikes > 0 && lag.spikes >= cfg.lagDigestSpikes && cooled) {
      send(`🩺 engine degraded — event-loop lag is spiking (limit ${cfg.lagWarnMs}ms)${foldText(t)}${note}`);
      sent(t);
    }
  };
  const note = (m: Metric, bad: string | undefined, label: string) => {
    if (bad && !degraded.has(m)) {
      degraded.add(m);
      try {
        d.report(`🩺 engine degraded — ${bad}`);
      } catch {
        // reporting is best-effort
      }
    } else if (!bad && degraded.has(m)) {
      degraded.delete(m);
      try {
        d.report(`🩺 engine ${label} recovered`);
      } catch {
        // reporting is best-effort
      }
    }
  };
  return {
    // Slow down optional work on the first spike. Alert hysteresis stays independent.
    constrained: () => recoverySamples > 0 || degraded.size > 0,
    sample({ lagMs }) {
      const cfg = d.cfg();
      recoverySamples = lagMs > cfg.lagWarnMs ? cfg.lagRecoverSamples : Math.max(0, recoverySamples - 1);
      lagSample(lagMs, cfg);
      let mb: number | undefined;
      try {
        mb = Math.round(d.rssBytes() / (1024 * 1024));
      } catch {
        mb = undefined;
      }
      if (mb !== undefined) note("memory", mb > cfg.rssWarnMb ? `memory ${mb} MB resident (limit ${cfg.rssWarnMb} MB)` : undefined, "memory");
      let dbErr: string | undefined;
      try {
        d.dbPing();
      } catch (e) {
        dbErr = `ledger unreachable: ${e instanceof Error ? e.message : String(e)}`;
      }
      note("ledger", dbErr, "ledger");
    },
  };
}

/** Sample `monitor` every `everyMs` (0 = off). Lag = how late the timer fired versus when it was due,
 *  which is the event loop's delay. The timer is unref'd so it never holds the process open. Returns
 *  a stop function. */
export function startHealthTimer(
  monitor: HealthMonitor,
  everyMs: number,
  t: { now?: () => number; setInterval?: (fn: () => void, ms: number) => unknown; clearInterval?: (h: unknown) => void } = {},
): () => void {
  if (everyMs <= 0) return () => {};
  const now = t.now ?? Date.now;
  const every = t.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = t.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  let due = now() + everyMs;
  const h = every(() => {
    const at = now();
    const lagMs = Math.max(0, at - due);
    due = at + everyMs;
    monitor.sample({ lagMs });
  }, everyMs);
  (h as { unref?: () => void })?.unref?.();
  return () => clear(h);
}
