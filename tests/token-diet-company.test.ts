// Plan P2 2.11: a lighter company session. The model knob is the existing `workers.company.model`; the new knob
// `workers.company.alwaysLoadNeoTools` keeps Neo's own tools in the prompt (no ToolSearch round-trips). Off by default.
import { expect, test } from "bun:test";
import { neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { profileDeps } from "../src/engine/worker-profile";
import { neoToolsAlwaysLoad } from "../src/engine/pipeline";
import { DEFAULT_MODELS } from "../src/engine/model-resolver";

const deps = (): DispatchDeps => ({
  ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
  reply: () => {}, askApproval: async () => "deny" as const, todo: { submit: async () => "queued" } as never,
}) as DispatchDeps;
type Reg = Record<string, { _meta?: Record<string, unknown> }>;
const regOf = (servers: Record<string, unknown>) => (servers.neo as { instance: { _registeredTools: Reg } }).instance._registeredTools;

test("alwaysLoad: every Neo tool carries the SDK alwaysLoad mark only when asked", () => {
  const on = regOf(neoMcpServers(deps(), 1, { dispatch: false, folder: "/tmp", orderId: "o1", projectName: "proj", alwaysLoad: true }));
  expect(Object.keys(on).length).toBeGreaterThan(0);
  for (const t of Object.values(on)) expect(t._meta?.["anthropic/alwaysLoad"]).toBe(true);
  const off = regOf(neoMcpServers(deps(), 1, { dispatch: false, folder: "/tmp", orderId: "o1", projectName: "proj" }));
  for (const t of Object.values(off)) expect(t._meta?.["anthropic/alwaysLoad"]).toBeUndefined();
});

test("the knob: company only, exactly true", () => {
  expect(neoToolsAlwaysLoad({ company: { alwaysLoadNeoTools: true } }, true)).toBe(true);
  expect(neoToolsAlwaysLoad({ company: { alwaysLoadNeoTools: true } }, false)).toBe(false);
  expect(neoToolsAlwaysLoad({ company: { alwaysLoadNeoTools: "yes" as never } }, true)).toBe(false);
  expect(neoToolsAlwaysLoad({ company: {} }, true)).toBe(false);
  expect(neoToolsAlwaysLoad(undefined, true)).toBe(false);
});

test("the model: workers.company.model already routes the company session (sonnet expands to the pinned id), effort stays low", () => {
  const base = {
    providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
    workers: { company: { model: "sonnet" }, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerEnv: {}, models: DEFAULT_MODELS,
  };
  const d = profileDeps(base, "company");
  expect(d.model).toBe(DEFAULT_MODELS.aliases!.sonnet);
  expect(d.effort).toBe("low");
});
