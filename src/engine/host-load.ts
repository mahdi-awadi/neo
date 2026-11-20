/** A one-line read of the host's load, for the event-loop-lag alert (ADR-0010). A late timer is either the
 *  engine blocking itself or the host starving the process (a busy shared VM: CPU steal, full swap); this line
 *  tells the operator which, at the moment of the alert. Reads /proc only; never throws. */
import { readFileSync } from "node:fs";

/** Total and steal jiffies from the aggregate `cpu` line of /proc/stat. */
export function parseCpuStat(text: string): { total: number; steal: number } | undefined {
  const m = /^cpu\s+(.+)$/m.exec(text);
  if (!m) return undefined;
  const f = m[1]!.trim().split(/\s+/).map(Number);
  if (f.length < 8 || f.some((n) => !Number.isFinite(n))) return undefined;
  // user nice system idle iowait irq softirq steal (guest columns are already inside user/nice)
  return { total: f.slice(0, 8).reduce((a, b) => a + b, 0), steal: f[7]! };
}

const kb = (text: string, key: string): number | undefined => {
  const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text);
  return m ? Number(m[1]) : undefined;
};

/** Returns a reader: each call gives "host: load 70.9 · CPU steal 77% · swap 100% used" (steal is measured since the previous call). */
export function describeHostLoad(read: (path: string) => string = (p) => readFileSync(p, "utf8")): () => string {
  let prev: { total: number; steal: number } | undefined;
  return () => {
    try {
      const parts: string[] = [];
      const load = Number(read("/proc/loadavg").split(/\s+/)[0]);
      if (Number.isFinite(load)) parts.push(`load ${load.toFixed(1)}`);
      const cpu = parseCpuStat(read("/proc/stat"));
      if (cpu && prev && cpu.total > prev.total) parts.push(`CPU steal ${Math.round(((cpu.steal - prev.steal) / (cpu.total - prev.total)) * 100)}%`);
      if (cpu) prev = cpu;
      const mem = read("/proc/meminfo");
      const total = kb(mem, "SwapTotal");
      const free = kb(mem, "SwapFree");
      if (total && free !== undefined) parts.push(`swap ${Math.round(((total - free) / total) * 100)}% used`);
      return parts.length ? `host: ${parts.join(" · ")}` : "";
    } catch {
      return "";
    }
  };
}
