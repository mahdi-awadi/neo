// The wait-loop guard (ADR-0166): a shell that only polls (`until grep ...; do sleep 3; done`) is stopped
// when the task log it waits on has ended, or after a maximum time. Real work is never bounded.
// `judgeWaitLoop` is pure; `createWaitLoopGuard().sweep()` acts through `controlTool` (the SDK stop plus
// the marker sweep), once per loop. The ledger keeps no command text.
import { basename } from "node:path";
import type { Registry } from "./registry";
import type { WaitLoopFacts } from "./tool-calls";
import { controlTool, type ToolControlCfg, type ToolControlDeps } from "./tool-control";

export type WaitLoopVerdict = "ended-task" | "too-long";

const MAX_ATTEMPTS = 3;

export function judgeWaitLoop(
  loop: WaitLoopFacts,
  logs: ReadonlyMap<string, { endedAt?: number }>,
  now: number,
  cfg: Pick<ToolControlCfg, "waitLoopEndedGraceMs" | "waitLoopMaxMs">,
): WaitLoopVerdict | undefined {
  if (cfg.waitLoopEndedGraceMs > 0) {
    const known = loop.names.filter((n) => logs.has(n)).map((n) => logs.get(n)!);
    if (known.length > 0 && known.every((l) => l.endedAt !== undefined)) {
      const since = Math.max(loop.since, ...known.map((l) => l.endedAt!));
      if (now >= since + cfg.waitLoopEndedGraceMs) return "ended-task";
    }
  }
  if (cfg.waitLoopMaxMs > 0 && now - loop.since >= cfg.waitLoopMaxMs) return "too-long";
  return undefined;
}

export function createWaitLoopGuard(deps: ToolControlDeps & { registry: Pick<Registry, "list" | "get" | "getControl">; now?: () => number }) {
  const done = new Set<string>(); // `${sessionId} ${toolUseId}` stopped, or given up on
  const attempts = new Map<string, number>();
  let inFlight: Promise<number> | undefined;

  return {
    /** One pass over every open session; returns how many loops were stopped. */
    sweep(): Promise<number> {
      inFlight ??= runSweep().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };

  async function runSweep(): Promise<number> {
      const now = (deps.now ?? Date.now)();
      let stopped = 0;
      for (const s of deps.registry.list()) {
        if (s.status !== "running" && s.status !== "idle") continue;
        try {
          const tools = deps.registry.getControl(s.id)?.tools;
          if (!tools) continue;
          const loops = new Map<string, WaitLoopFacts>();
          for (const c of tools.running()) if (c.tool === "Bash" && c.waitLoop) loops.set(c.toolUseId, c.waitLoop);
          for (const b of tools.liveBackground?.() ?? []) if (b.toolUseId && b.waitLoop && !loops.has(b.toolUseId)) loops.set(b.toolUseId, b.waitLoop);
          const logs = tools.taskLogs?.() ?? new Map<string, { endedAt?: number }>();
          for (const [toolUseId, loop] of loops) {
            const key = `${s.id} ${toolUseId}`;
            if (done.has(key)) continue;
            const verdict = judgeWaitLoop(loop, logs, now, deps.cfg);
            if (!verdict) continue;
            try {
              const r = await controlTool(deps, {
                sessionId: s.id,
                toolUseId,
                action: "stop",
                by: { kind: "engine", reason: verdict === "ended-task" ? "the task it waits on already ended" : "it polled longer than the limit" },
                ...(verdict === "ended-task" ? { note: "The task's output file is already complete: read it once with Read or tail." } : {}),
              });
              const folder = s.lane?.projectFolder ?? s.order.folder;
              const data = { project: basename(folder), session: s.name, toolUseId, verdict, ageMs: now - loop.since };
              if (r.ok) {
                done.add(key);
                attempts.delete(key);
                stopped++;
                deps.ledger.recordEvent("wait_loop_stopped", { folder, sessionId: s.id, data });
                continue;
              }
              const n = (attempts.get(key) ?? 0) + 1;
              attempts.set(key, n);
              if (n >= MAX_ATTEMPTS) {
                done.add(key);
                deps.ledger.recordEvent("wait_loop_stop_failed", { folder, sessionId: s.id, data: { ...data, outcome: r.outcome, attempts: n } });
              }
            } catch {
              const n = (attempts.get(key) ?? 0) + 1;
              attempts.set(key, n);
              if (n >= MAX_ATTEMPTS) {
                done.add(key);
                const folder = s.lane?.projectFolder ?? s.order.folder;
                deps.ledger.recordEvent("wait_loop_stop_failed", { folder, sessionId: s.id, data: { project: basename(folder), session: s.name, toolUseId, verdict, outcome: "error", attempts: n } });
              }
            }
          }
        } catch {
          // one failing session never stops the sweep
        }
      }
      return stopped;
  }
}
