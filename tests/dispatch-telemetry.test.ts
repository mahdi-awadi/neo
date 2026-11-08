// WCCA W2 T31 (ADR-0087): where the telemetry tools attach. Operator sessions with a project profile only; never on a customer
// chat, a replay, a consult (loops use the consult profile), or the ingress path. A call records a telemetry_query event.
import { test, expect, describe } from "bun:test";
import { CUSTOMER_CHAT, neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { REPLAY_CHAT } from "../src/engine/chats";
import { REPLAY_DEPS_CLASS } from "../src/engine/replay";
import { DEFAULT_OBSERVABILITY_CFG, type ObservabilityCfg } from "../src/engine/diagnose-cfg";
import type { TelemetryAdapter } from "../src/engine/telemetry";

interface Tool { handler: (a: unknown, e: unknown) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }> }
const regOf = (servers: Record<string, unknown> | undefined) =>
  ((servers?.neo as { instance?: { _registeredTools?: Record<string, Tool> } } | undefined)?.instance?._registeredTools ?? {});

const cfg: ObservabilityCfg = { ...DEFAULT_OBSERVABILITY_CFG, enabled: true, projects: { proj: { env: "dev", matchers: { app: "proj" } } } };
const adapter: TelemetryAdapter = {
  async count() { return { ok: true, value: 1 }; },
  async logs() { return { ok: true, value: [{ atMs: 1, labels: {}, line: "hello" }] }; },
  async trace() { return { ok: false, error: "HTTP 503" }; },
};

function makeDeps(over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny", ...over,
  };
}
const base = { dispatch: false, folder: "/work/proj", projectName: "proj", orderId: "o1", sessionId: "s1" };
const names = (d: DispatchDeps, chat = 1, o: Record<string, unknown> = {}) =>
  Object.keys(regOf(neoMcpServers(d, chat, { ...base, ...o } as never))).filter((k) => k.startsWith("telemetry_")).sort();
const ALL = ["telemetry_count", "telemetry_logs", "telemetry_trace"];

describe("telemetry tools: presence matrix", () => {
  test("on an operator session with a profile", () => {
    expect(names(makeDeps({ telemetry: { cfg: () => cfg, adapter: () => adapter } }))).toEqual(ALL);
  });
  test("off: no deps, observability disabled, or a project without a profile", () => {
    expect(names(makeDeps())).toEqual([]);
    expect(names(makeDeps({ telemetry: { cfg: () => ({ ...cfg, enabled: false }), adapter: () => adapter } }))).toEqual([]);
    expect(names(makeDeps({ telemetry: { cfg: () => cfg, adapter: () => adapter } }), 1, { projectName: "other" })).toEqual([]);
  });
  test("never on a customer chat, a replay chat, a consult (loops) or the ingress path", () => {
    const d = makeDeps({ telemetry: { cfg: () => cfg, adapter: () => adapter } });
    expect(names(d, CUSTOMER_CHAT)).toEqual([]);
    expect(names(d, REPLAY_CHAT)).toEqual([]);
    expect(names(d, 1, { profile: "consult" })).toEqual([]);
    const ing = ingressToolDeps({ ...d, cfg: { workRoot: "/home" } } as unknown as IngressDeps);
    expect(names(ing)).toEqual([]);
    expect(REPLAY_DEPS_CLASS.telemetry).toBe("stripped");
  });
});

describe("telemetry tools: a call", () => {
  test("serves a counted read, refuses an uncounted one, answers unavailable on a dead backend, and records events", async () => {
    const d = makeDeps({ telemetry: { cfg: () => cfg, adapter: () => adapter } });
    const t = regOf(neoMcpServers(d, 1, base as never));
    const q = { since: "2026-11-08T10:00:00Z", until: "2026-11-08T11:00:00Z" };
    const early = await t.telemetry_logs!.handler(q, {});
    expect(early.isError).toBe(true);
    const c = await t.telemetry_count!.handler(q, {});
    expect(c.isError).toBeUndefined();
    const ok = await t.telemetry_logs!.handler(q, {});
    expect(ok.content[0]!.text).toContain("hello");
    const dead = await t.telemetry_trace!.handler({ traceId: "ab".repeat(8) }, {});
    expect(dead.content[0]!.text).toBe("observability unavailable: HTTP 503");
    const ev = d.ledger.listEvents({ kind: "telemetry_query" });
    expect(ev).toHaveLength(4);
    expect(JSON.stringify(ev)).not.toContain("hello");
  });
});
