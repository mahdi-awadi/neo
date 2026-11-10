import { afterEach, expect, test } from "bun:test";
import { configureWorkerNetwork, DEFAULT_WORKER_NETWORK_CFG, effectiveWorkerNetwork, readWorkerNetworkCfg } from "../src/engine/worker-network";

afterEach(() => configureWorkerNetwork(DEFAULT_WORKER_NETWORK_CFG));

test("all own-work paths and direct callers inherit the installed public policy", () => {
  expect(effectiveWorkerNetwork({ source: "neo" }, {})).toBe("public");
  for (const workerPath of ["company", "project", "dispatch", "loop", "judge", "handoff", "secretary", "consult", "review"]) {
    expect(effectiveWorkerNetwork({ source: "neo" }, { workerPath })).toBe("public");
  }
});

test("installed disabled policy reaches direct callers and cannot be mutated after installation", () => {
  const cfg = { ownWork: "disabled" as "public" | "disabled" };
  configureWorkerNetwork(cfg);
  cfg.ownWork = "public";
  expect(effectiveWorkerNetwork({ source: "neo" }, {})).toBe("disabled");
  expect(effectiveWorkerNetwork({ source: "neo" }, { workerPath: "company" })).toBe("disabled");
});

test("customer, ingress and explicit restrictions win over the public own-work policy", () => {
  expect(effectiveWorkerNetwork({ source: "customer" }, {})).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "neo" }, { lane: { customer: true } })).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "neo" }, { workerPath: "ingress" })).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "neo" }, { restrictedWorkerNetwork: true })).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "neo" }, { restrictedWorkerNetwork: false })).toBe("public");
  configureWorkerNetwork({ ownWork: "disabled" });
  expect(effectiveWorkerNetwork({ source: "customer" }, {})).toBe("restricted");
});

test("a missing or unknown order source cannot acquire the own-work network grant", () => {
  expect(effectiveWorkerNetwork({}, {})).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "unknown" }, {})).toBe("restricted");
  expect(effectiveWorkerNetwork({ source: "NEO" }, {})).toBe("restricted");
});

test("missing configuration uses the operator's public default; malformed supplied values disable networking", () => {
  expect(readWorkerNetworkCfg(undefined)).toEqual({ ownWork: "public" });
  expect(readWorkerNetworkCfg({ ownWork: "disabled" })).toEqual({ ownWork: "disabled" });
  for (const raw of [null, {}, [], "public", { ownWork: true }, { ownWork: "arbitrary-value" }]) {
    const warnings: string[] = [];
    expect(readWorkerNetworkCfg(raw, (warning) => warnings.push(warning))).toEqual({ ownWork: "disabled" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("arbitrary-value");
  }
});

test("public read-only Codex capability selects the governed provider, preserving other routes", async () => {
  const { effectiveWorkerProvider, requiresReadOnlyWorker } = await import("../src/engine/worker-network");
  const requests = [{ lane: { kind: "read-only" } }, { codexSandboxMode: "read-only" }, { disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"] }];
  for (const readonly of requests) {
    expect(requiresReadOnlyWorker(readonly)).toBe(true);
    expect(effectiveWorkerProvider({ source: "neo" }, { provider: "codex", ...readonly })).toBe("subscription");
    expect(effectiveWorkerProvider({ source: "customer" }, { provider: "codex", ...readonly })).toBe("codex");
  }
  expect(effectiveWorkerProvider({ source: "neo" }, { provider: "codex" })).toBe("codex");
  configureWorkerNetwork({ ownWork: "disabled" });
  expect(effectiveWorkerProvider({ source: "neo" }, { provider: "codex", lane: { kind: "read-only" } })).toBe("codex");
});

test("serialized restrictive sandbox network intent wins over public configuration", () => {
  for (const network of [{ strictAllowlist: true, allowedDomains: [] }, { strictAllowlist: true, allowedDomains: ["example.com"] }, { deniedDomains: ["*"] }]) {
    const sandbox = JSON.parse(JSON.stringify({ enabled: true, network }));
    expect(effectiveWorkerNetwork({ source: "neo" }, { sandbox })).toBe("restricted");
  }
  expect(effectiveWorkerNetwork({ source: "neo" }, { sandbox: { network: { allowedDomains: ["example.com"] } } })).toBe("public");
});

test("disabled own-work policy wins over a supplied narrow sandbox while customer lineage stays restricted", () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  const sandbox = { enabled: true, network: { strictAllowlist: true, allowedDomains: ["example.com"] } };
  expect(effectiveWorkerNetwork({ source: "neo" }, { sandbox })).toBe("disabled");
  expect(effectiveWorkerNetwork({ source: "customer" }, { sandbox })).toBe("restricted");
});
