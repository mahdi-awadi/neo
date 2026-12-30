export function fixtureMode(mode = "git") {
  if (mode !== "folder" && mode !== "git") throw Error("Expected git or folder");
  return mode;
}

// A burst in the main queue. One project submits the most work, and its first task is parked
// until the operator answers halfway through the run. Seeded ranks order simultaneous completions.
export function fixture(projects: number, seed: number, count = 100) {
  if (projects < 1 || projects > 10 || count < 2 * projects + 1) throw Error("invalid portfolio size");
  let n = seed;
  const next = () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0);
  return Array.from({ length: count }, (_, i) => {
    const p = i <= projects ? i % projects : next() % 10 < 5 ? 0 : next() % projects;
    return { project: "P" + String(1 + p).padStart(2, "0"), approval: i === 0, rank: next() };
  });
}

/** Monotonic milliseconds from the initial pump. Zero release means eligible without approval. */
export type Event = { id: number; project: string; released: number; starts: number[]; done?: number };

export function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
  return { p50: at(0.5), p90: at(0.9), p99: at(0.99) };
}

/** Reconstruct the instant a writer slot is available independently of either engine's metrics.
 *  All regular jobs were preloaded at t=0, so the first worker in each project should start
 *  before any worker finishes. Deferring an entire project beyond that first wave is starvation. */
export function score(rows: Event[]) {
  const ready: number[] = [], backlog: number[] = [];
  const firstDone = Math.min(...rows.map(r => r.done ?? Infinity));
  const firstStart = new Map<string, number>();
  const free = new Map<string, number>();
  let missing = 0, unstarted = 0, duplicates = 0, violations = 0, approvalMs = 0;
  for (const r of [...rows].sort((a, b) => (a.starts[0] ?? Infinity) - (b.starts[0] ?? Infinity))) {
    const start = r.starts[0];
    if (r.done === undefined || start === undefined) missing++;
    if (start === undefined) unstarted++;
    duplicates += Math.max(0, r.starts.length - 1);
    if (r.released === 0 && !firstStart.has(r.project)) firstStart.set(r.project, start ?? Infinity);
    if (start === undefined) continue;
    const eligible = Math.max(r.released, free.get(r.project) ?? 0);
    if (start < eligible || (r.done !== undefined && r.done < start)) violations++;
    free.set(r.project, r.done ?? Infinity);
    if (start >= eligible) ready.push(start - eligible);
    backlog.push(start - r.released);
    approvalMs += r.released;
  }
  const starved = [...firstStart].filter(([, at]) => at >= firstDone).map(([p]) => p).sort();
  return { jobs: rows.length, missing, unstarted, duplicates, violations, starved, approvalMs,
    readyMs: percentiles(ready), backlogMs: percentiles(backlog), samples: { ready, backlog } };
}

export type Facts = Omit<ReturnType<typeof score>, "samples">;
export function compare(base: Facts, candidate: Facts) {
  const a = base.readyMs.p90, b = candidate.readyMs.p90;
  const ratio = a !== null && b !== null && a > 0 && b > 0 ? a / b : null;
  const clean = (s: Facts) => !(s.missing || s.duplicates || s.violations || s.starved.length);
  return { ratio, pass: base.jobs === candidate.jobs && clean(base) && clean(candidate) && ratio !== null && ratio >= 1 };
}
